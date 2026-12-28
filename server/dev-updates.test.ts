import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ciState, devChannel, gitCredentialToken, githubApi, githubSlug, pullChannel, run, type Run } from './dev-updates.js';

test('run hands its input to the command on stdin, and a command that cannot start still rejects', async () => {
  assert.equal(await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], process.cwd(), '{"title":"한글 제목"}'), '{"title":"한글 제목"}');
  await assert.rejects(run('my-bot-no-such-command', [], process.cwd(), 'unused'), /ENOENT/);
});

test('the CI check reads the GitHub login of the account named in the origin URL, as git fetch does', { skip: process.platform === 'win32' && 'uses a shell-script credential helper' }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'my-bot-credential-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await run('git', ['init', '--quiet'], dir);
  // A credential helper that answers with the account it was asked for (the PC keeps several GitHub logins).
  const helper = path.join(dir, 'helper.sh');
  await writeFile(helper, '#!/bin/sh\nuser=$(grep \'^username=\' | cut -d= -f2)\necho "username=${user:-default}"\necho "password=token-of-${user:-default}"\n', { mode: 0o755 });
  await run('git', ['config', 'credential.helper', ''], dir);
  await run('git', ['config', '--add', 'credential.helper', helper], dir);
  await run('git', ['remote', 'add', 'origin', 'https://invitee@github.com/sj00c/my-agent.git'], dir);
  assert.equal(await gitCredentialToken(dir), 'token-of-invitee');
  await run('git', ['remote', 'set-url', 'origin', 'git@github.com:sj00c/my-agent.git'], dir);
  assert.equal(await gitCredentialToken(dir), 'token-of-default');
  // A look-alike host is not github.com: its URL (and the account in it) is never offered to the credential helper.
  await run('git', ['remote', 'set-url', 'origin', 'https://invitee@evilgithub.com/sj00c/my-agent.git'], dir);
  assert.equal(await gitCredentialToken(dir), 'token-of-default');
});

test('githubApi repeats a POST through git\'s credential only when the GitHub CLI certainly sent nothing', async () => {
  const sent: string[] = [];
  const http: typeof fetch = async (input, init) => { sent.push(`${init?.method} ${String(input)} ${String(init?.body)}`); return Response.json({ number: 3 }, { status: 201 }); };
  const failing = (message: string): Run => async () => { throw new Error(message); };
  const post = (message: string) => githubApi<{ number: number }>('.', 'repos/o/r/issues', { run: failing(message), githubToken: async () => 'synthetic-git-credential', http }, { title: 't' });
  for (const unsure of ['Command failed: gh api --method POST repos/o/r/issues --input -', 'gh: Server Error (HTTP 502)']) await assert.rejects(post(unsure), new RegExp(unsure.slice(0, 14).replace(/[()]/g, '.')));
  assert.deepEqual(sent, []);
  for (const refused of ['spawn gh ENOENT', 'To get started with GitHub CLI, please run:  gh auth login', 'gh: Not Found (HTTP 404)']) assert.deepEqual(await post(refused), { number: 3 });
  assert.deepEqual(sent, Array<string>(3).fill('POST https://api.github.com/repos/o/r/issues {"title":"t"}'));
});

const git = (cwd: string, ...args: string[]) => run('git', args, cwd).then(out => out.trim());

/** origin (bare) ← developer pushes; app = the checkout the running app builds from. */
async function repos(t: test.TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), 'dev-updates-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const origin = path.join(base, 'origin.git'), developer = path.join(base, 'developer'), app = path.join(base, 'app');
  await run('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin], base);
  await run('git', ['clone', '--quiet', origin, developer], base);
  for (const dir of [developer]) { await git(dir, 'config', 'user.email', 't@example.com'); await git(dir, 'config', 'user.name', 'T'); }
  await writeFile(path.join(developer, 'a.txt'), '1\n');
  await git(developer, 'add', '.'); await git(developer, 'commit', '--quiet', '-m', 'first');
  await git(developer, 'push', '--quiet', 'origin', 'HEAD:main');
  await run('git', ['clone', '--quiet', '--branch', 'main', origin, app], base);
  await git(app, 'config', 'user.email', 't@example.com'); await git(app, 'config', 'user.name', 'T');
  const push = async (file: string, content: string, message: string) => {
    await writeFile(path.join(developer, file), content);
    await git(developer, 'add', '.'); await git(developer, 'commit', '--quiet', '-m', message);
    await git(developer, 'push', '--quiet', 'origin', 'HEAD:main');
    return git(developer, 'rev-parse', 'HEAD');
  };
  return { app, developer, push };
}

/** Real git, a GitHub remote name, and CI results per commit. */
function fakeRun(ci: Map<string, { status: string; conclusion?: string }[]>, calls: string[] = []): Run {
  return async (command, args, cwd) => {
    if (command === 'git' && args[0] === 'remote' && args[1] === 'get-url') return 'https://github.com/sj00c/my-agent.git\n';
    if (command === 'gh') {
      calls.push(args.join(' '));
      const sha = /commits\/(\w+)\/check-runs/.exec(args[1] ?? '')?.[1] ?? '';
      return JSON.stringify({ check_runs: (ci.get(sha) ?? []).flatMap(item => ['check', 'check-windows'].map(name => ({ ...job(name), ...item, html_url: `https://github.com/sj00c/my-agent/actions/runs/${sha.slice(0, 7)}` }))) });
    }
    return run(command, args, cwd);
  };
}

const job = (name: string, conclusion = 'success', id = 1) => ({
  name, status: 'completed', conclusion, app: { slug: 'github-actions' }, check_suite: { id },
});

test('github slug and CI state', () => {
  assert.equal(githubSlug('https://github.com/sj00c/my-agent.git'), 'sj00c/my-agent');
  assert.equal(githubSlug('git@github.com:sj00c/my-agent.git'), 'sj00c/my-agent');
  assert.equal(githubSlug('/tmp/origin.git'), null);
  assert.equal(ciState([]).ci, 'none');
  const pair = [job('check'), job('check-windows')];
  assert.equal(ciState([...pair, job('review', 'skipped')]).ci, 'success');
  for (const missing of ['check', 'check-windows']) {
    const partial = pair.filter(item => item.name !== missing);
    assert.equal(ciState(partial).ci, 'none');
    for (const result of ['skipped', 'neutral', 'cancelled']) {
      assert.equal(ciState([...partial, job(missing, result)]).ci, 'none');
    }
    assert.equal(ciState([...partial, { ...job(missing), app: { slug: 'other' } }]).ci, 'none');
  }
  assert.equal(ciState([job('check', 'success', 2), ...pair]).ci, 'none');
  assert.equal(ciState([...pair, job('check-windows', 'cancelled', 2)]).ci, 'none');
  assert.equal(ciState([{ status: 'completed', conclusion: 'success' }, { status: 'in_progress', conclusion: null }]).ci, 'pending');
  assert.equal(ciState([{ status: 'in_progress' }, { status: 'completed', conclusion: 'failure', html_url: 'u' }]).ci, 'failure');
  // A dev run cancelled by a newer push does not fail the same commit's passing main run.
  assert.equal(ciState([job('check', 'cancelled', 1), job('check', 'success', 2), job('check-windows', 'success', 2)]).ci, 'success');
  assert.equal(ciState([{ status: 'completed', conclusion: 'cancelled' }]).ci, 'none');
});

test('a commit pushed to main is offered only after its CI passes, then fast-forwarded', async t => {
  const { app, push } = await repos(t);
  const ci = new Map<string, { status: string; conclusion?: string }[]>();
  const exec = fakeRun(ci);
  const head = await git(app, 'rev-parse', 'HEAD');
  ci.set(head, [{ status: 'completed', conclusion: 'success' }]);

  let channel = (await devChannel(app, { run: exec }))!;
  assert.equal(channel.following, true);
  assert.equal(channel.behind, 0);
  assert.equal(channel.ci, 'success');
  assert.equal(channel.blocked, undefined);

  const pushed = await push('a.txt', '2\n', '딥 서치 추가');
  ci.set(pushed, [{ status: 'in_progress' }]);
  channel = (await devChannel(app, { run: exec }))!;
  assert.equal(channel.behind, 1);
  assert.deepEqual(channel.incoming.map(item => item.subject), ['딥 서치 추가']);
  assert.equal(channel.target?.sha, pushed);
  assert.equal(channel.ci, 'pending');
  assert.match(channel.blocked ?? '', /CI가 아직/);

  ci.set(pushed, [{ status: 'completed', conclusion: 'failure' }]);
  channel = (await devChannel(app, { run: exec, fetch: false }))!;
  assert.equal(channel.ci, 'failure');
  assert.match(channel.blocked ?? '', /CI가 실패/);
  assert.match(channel.ciUrl ?? '', /actions\/runs/);

  ci.set(pushed, [{ status: 'completed', conclusion: 'success' }]);
  channel = (await devChannel(app, { run: exec, fetch: false }))!;
  assert.equal(channel.ci, 'success');
  assert.equal(channel.blocked, undefined);

  await pullChannel(app, channel.remote!, exec);
  assert.equal(await git(app, 'rev-parse', 'HEAD'), pushed);
  channel = (await devChannel(app, { run: exec }))!;
  assert.equal(channel.behind, 0);
});

test('uncommitted edits, diverged history and other branches block or narrow the update', async t => {
  const { app, push } = await repos(t);
  const ci = new Map<string, { status: string; conclusion?: string }[]>();
  const exec = fakeRun(ci);

  // Uncommitted edits with nothing incoming: the build is of the working tree, so a failed CI on HEAD does not block it.
  ci.set(await git(app, 'rev-parse', 'HEAD'), [{ status: 'completed', conclusion: 'failure' }]);
  await writeFile(path.join(app, 'a.txt'), 'edited\n');
  let channel = (await devChannel(app, { run: exec }))!;
  assert.equal(channel.dirty, true);
  assert.equal(channel.blocked, undefined);

  // Something incoming while edits are uncommitted.
  const pushed = await push('b.txt', 'b\n', 'remote change');
  ci.set(pushed, [{ status: 'completed', conclusion: 'success' }]);
  channel = (await devChannel(app, { run: exec }))!;
  assert.match(channel.blocked ?? '', /커밋하지 않은 변경/);

  // A local commit plus a remote one: diverged, never merged automatically.
  await git(app, 'commit', '--quiet', '-am', 'local only');
  channel = (await devChannel(app, { run: exec }))!;
  assert.equal(channel.ahead, 1);
  assert.match(channel.blocked ?? '', /갈라졌습니다/);
  await assert.rejects(pullChannel(app, channel.remote!, exec));

  // On a feature branch the app follows nothing; an unpushed commit has no CI.
  await git(app, 'switch', '--quiet', '-c', 'feature');
  channel = (await devChannel(app, { run: exec }))!;
  assert.equal(channel.following, false);
  assert.equal(channel.behind, 0);
  assert.equal(channel.target?.subject, 'local only');
  assert.equal(channel.ci, 'none');
  assert.equal(channel.blocked, undefined);
});

test('only main is released: a dev checkout follows nothing, so dev pushes are never offered as updates', async t => {
  const { app, developer } = await repos(t);
  const ci = new Map<string, { status: string; conclusion?: string }[]>();
  const exec = fakeRun(ci);
  await git(developer, 'push', '--quiet', 'origin', 'HEAD:dev');
  await git(app, 'fetch', '--quiet', 'origin', 'dev:dev');
  await git(app, 'switch', '--quiet', 'dev');
  await writeFile(path.join(developer, 'a.txt'), '2\n');
  await git(developer, 'commit', '--quiet', '-am', 'dev only');
  await git(developer, 'push', '--quiet', 'origin', 'HEAD:dev');
  ci.set(await git(developer, 'rev-parse', 'HEAD'), [{ status: 'completed', conclusion: 'success' }]);
  const channel = (await devChannel(app, { run: exec }))!;
  assert.deepEqual([channel.following, channel.branch, channel.behind], [false, 'dev', 0]);
});

test('a folder that is not a git checkout has no dev channel', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'not-git-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await devChannel(dir, { run: fakeRun(new Map()) }), null);
});

test('without the GitHub CLI the CI result comes from the REST API with git\'s own GitHub credential (Windows PCs)', async t => {
  const { app } = await repos(t);
  const head = await git(app, 'rev-parse', 'HEAD');
  const noCli: Run = async (command, args, cwd) => {
    if (command === 'git' && args[0] === 'remote' && args[1] === 'get-url') return 'https://github.com/sj00c/my-agent.git\n';
    if (command === 'gh') throw new Error("'gh' is not recognized as an internal or external command");
    return run(command, args, cwd);
  };
  const requests: { url: string; authorization: string | null }[] = [];
  const http: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') });
    return Response.json({ check_runs: [job('check'), job('check-windows')] });
  };
  const channel = (await devChannel(app, { run: noCli, githubToken: async () => 'synthetic-git-credential', http }))!;
  assert.equal(channel.ci, 'success');
  assert.equal(channel.error, undefined);
  assert.deepEqual(requests, [{ url: `https://api.github.com/repos/sj00c/my-agent/commits/${head}/check-runs?per_page=100`, authorization: 'Bearer synthetic-git-credential' }]);

  // No login at all: a public repository's CI result is read anonymously.
  requests.length = 0;
  const signedOut = (await devChannel(app, { run: noCli, githubToken: async () => null, http }))!;
  assert.equal(signedOut.ci, 'success');
  assert.deepEqual(requests.map(item => item.authorization), [null]);

  // A private repository answers 404 without a login: the check fails visibly instead of passing.
  const hidden = (await devChannel(app, { run: noCli, githubToken: async () => null, http: async () => new Response('{}', { status: 404 }) }))!;
  assert.equal(hidden.ci, 'unknown');
  assert.match(hidden.error ?? '', /GitHub API 404/);
});

const hasSshKeygen = await run('ssh-keygen', ['-V'], process.cwd()).then(() => true, error => !/ENOENT/.test(String(error)));

test('an update is offered and applied only when its tip is signed by a key the installed commit trusts', { skip: !hasSshKeygen && 'ssh-keygen is not installed' }, async t => {
  const { app, developer } = await repos(t);
  const keys = await mkdtemp(path.join(tmpdir(), 'dev-updates-keys-'));
  t.after(() => rm(keys, { recursive: true, force: true }));
  const makeKey = async (name: string) => {
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(keys, name)], keys);
    return { file: `${path.join(keys, name)}.pub`, entry: `t@example.com namespaces="git" ${(await readFile(`${path.join(keys, name)}.pub`, 'utf8')).split(' ').slice(0, 2).join(' ')}\n` };
  };
  const trusted = await makeKey('trusted'), attacker = await makeKey('attacker');
  const commit = async (file: string, content: string, message: string, key?: { file: string }) => {
    await mkdir(path.dirname(path.join(developer, file)), { recursive: true });
    await writeFile(path.join(developer, file), content);
    await git(developer, 'add', '.');
    await git(developer, ...(key ? ['-c', 'gpg.format=ssh', '-c', `user.signingkey=${key.file}`, 'commit', '--quiet', '-S'] : ['commit', '--quiet']), '-m', message);
    await git(developer, 'push', '--quiet', 'origin', 'HEAD:main');
    return git(developer, 'rev-parse', 'HEAD');
  };
  const ci = new Map<string, { status: string; conclusion?: string }[]>();
  const exec = fakeRun(ci);
  const pass = (sha: string) => ci.set(sha, [{ status: 'completed', conclusion: 'success' }]);

  // The installed commit has no allowed_signers yet (an old build): the first update is not verified.
  const introduced = await commit('.github/allowed_signers', trusted.entry, 'trust one key');
  pass(introduced);
  let channel = (await devChannel(app, { run: exec }))!;
  assert.equal(channel.blocked, undefined);
  await pullChannel(app, channel.remote!, exec);

  // Unsigned tip: blocked when offered, and the apply path refuses on its own.
  const unsigned = await commit('a.txt', '2\n', 'unsigned');
  pass(unsigned);
  channel = (await devChannel(app, { run: exec }))!;
  assert.match(channel.blocked ?? '', /서명되지 않았거나 신뢰하지 않는 키/);
  await assert.rejects(pullChannel(app, channel.remote!, exec), /서명되지 않았거나 신뢰하지 않는 키/);
  assert.equal(await git(app, 'rev-parse', 'HEAD'), introduced);

  // A commit that adds its own signing key to allowed_signers and is signed with it is still untrusted: the list is HEAD's.
  const selfTrust = await commit('.github/allowed_signers', trusted.entry + attacker.entry, 'trust me', attacker);
  pass(selfTrust);
  channel = (await devChannel(app, { run: exec }))!;
  assert.match(channel.blocked ?? '', /서명되지 않았거나 신뢰하지 않는 키/);

  // Signed by the trusted key: offered and applied.
  const good = await commit('a.txt', '3\n', 'signed', trusted);
  pass(good);
  channel = (await devChannel(app, { run: exec }))!;
  assert.equal(channel.blocked, undefined);
  await pullChannel(app, channel.remote!, exec);
  assert.equal(await git(app, 'rev-parse', 'HEAD'), good);
});
