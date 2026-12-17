import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AuthError, AuthManager, authorizationUrl, bundledAgentCli, completedClaudeToken, credentialRedactor, findAgentCli, parseCodexCredential } from './auth.js';
import type { CredentialStore } from './windows-credentials.js';

const access = 'test-only-access-credential-not-valid';
const refresh = 'test-only-refresh-credential-not-valid';
const document = JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: access, refresh_token: refresh, id_token: 'test-only-id-token' } });

test('Codex accepts OAuth files, never API-key or malformed auth files', () => {
  assert.deepEqual(parseCodexCredential(document)?.secrets, [access, refresh, 'test-only-id-token']);
  for (const raw of ['null', '[]', '{}', '{', JSON.stringify({ OPENAI_API_KEY: 'not-a-real-key' }), JSON.stringify({ auth_mode: 'apikey', tokens: { access_token: access } }), JSON.stringify({ tokens: { access_token: 'short' } }), JSON.stringify({ tokens: { access_token: 'invalid credential with whitespace' } })]) {
    assert.equal(parseCodexCredential(raw), undefined);
  }
});

test('authorization metadata exposes only complete official OAuth URLs', () => {
  const query = '?client_id=public-client&response_type=code&state=public-state&code_challenge=public-challenge';
  const claude = `https://claude.com/cai/oauth/authorize${query}`;
  const codex = `https://auth.openai.com/oauth/authorize${query}`;
  assert.equal(authorizationUrl('claude', `Open \u001b[32m${claude}\u001b[0m\r\nPaste code here:`), claude);
  assert.equal(authorizationUrl('claude', `Open ${claude}&code=true\n`), `${claude}&code=true`);
  assert.equal(authorizationUrl('codex', `Open ${codex}\n`), codex);
  assert.equal(authorizationUrl('claude', claude), undefined, 'wait for the complete URL delimiter');
  assert.equal(authorizationUrl('claude', `${codex}\n`), undefined);
  assert.equal(authorizationUrl('codex', `${codex}&code=true\n`), undefined);
  for (const url of [`http://claude.com/cai/oauth/authorize${query}`, `https://claude.com.evil.invalid/cai/oauth/authorize${query}`, `https://user@claude.com/cai/oauth/authorize${query}`, `https://claude.com:444/cai/oauth/authorize${query}`, `https://claude.com/login${query}`, `${claude}&access_token=not-a-real-token`, `${claude}&code=not-a-real-code`, `${claude}&code=true&code=true`, `${claude}#not-authorization-metadata`]) {
    assert.equal(authorizationUrl('claude', `${url}\n`), undefined);
  }
});

function claudeSuccess(token: string): string {
  return `Your OAuth token (valid for 1 year):\r\n\r\n ${token}\r\n\r\nStore this token securely. You won't be able to see it again.\r\n`;
}

test('Claude completion decodes cursor-addressed rows instead of concatenating them', async () => {
  const token = `sk-ant-oat01-${'a'.repeat(96)}`;
  const output = `Paste code here:\x1b[2J\x1b[HYour OAuth token (valid for 1 year):\x1b[3;2H${token}\x1b[5;1HStore this token securely. You won't be able to see it again.`;
  assert.equal(await completedClaudeToken(output), token);
});

test('Claude completion retains wrapped bytes and ignores an erased earlier screen', async () => {
  const token = `sk-ant-oat01-${'b'.repeat(96)}`;
  const earlier = claudeSuccess(`sk-ant-oat01-${'a'.repeat(96)}`);
  const wrapped = `${token.slice(0, 60)}\r\n \x1b[33m${token.slice(60)}\x1b[0m`;
  assert.equal(await completedClaudeToken(`${earlier}\x1b[2J\x1b[H${claudeSuccess(wrapped)}`), token);
});

test('Claude completion rejects truncated, malformed and ambiguous credentials', async () => {
  const token = `sk-ant-oat01-${'a'.repeat(96)}`;
  assert.equal(await completedClaudeToken(`Your OAuth token (valid for 1 year):\r\n${token}\r\n`), undefined);
  assert.equal(await completedClaudeToken(claudeSuccess('sk-ant-oat01-short')), undefined);
  assert.equal(await completedClaudeToken(claudeSuccess(token) + claudeSuccess(`sk-ant-oat01-${'b'.repeat(96)}`)), undefined);
});

test('host output redaction follows SDK credential rotation without forgetting previous tokens', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-redaction-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'auth.json');
  await writeFile(file, document, { mode: 0o600 });
  const redact = credentialRedactor(['initial-credential'], file);
  assert.equal(redact(`initial-credential ${access} ${refresh}`), '[REDACTED] [REDACTED] [REDACTED]');
  const rotated = 'rotated-test-only-access-credential-not-valid';
  await writeFile(file, document.replace(access, rotated), { mode: 0o600 });
  assert.equal(redact(`${access} ${rotated} ${refresh}`), '[REDACTED] [REDACTED] [REDACTED]');
});

test('Codex ignores an existing CLI login, snapshots private, disconnect durable and provider-running guarded', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-auth-'));
  const originalHome = process.env.HOME;
  process.env.HOME = path.join(root, 'home');
  t.after(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(root, { recursive: true, force: true });
  });
  // A Codex CLI login already on the computer must not connect the app by itself.
  const host = path.join(root, 'home', '.codex', 'auth.json');
  await mkdir(path.dirname(host), { recursive: true });
  await writeFile(host, document, { mode: 0o600 });
  const data = path.join(root, 'app');
  const state = path.join(data, 'state');
  await mkdir(state, { recursive: true });
  const fresh = new AuthManager(data, () => false, () => [], { instanceKey: data });
  assert.equal((await fresh.status('codex')).configured, false);
  assert.equal((await fresh.readiness()).find(item => item.id === 'codex')?.auth, 'missing');
  await assert.rejects(fresh.resolve('codex'), AuthError);
  assert.equal(fresh.codexAccess(), undefined);
  await fresh.close();
  // The login made through the app's own sign-in.
  const owned = path.join(data, 'auth', 'codex', 'auth.json');
  await mkdir(path.dirname(owned), { recursive: true, mode: 0o700 });
  await writeFile(owned, document, { mode: 0o600 });
  // A container-created intermediate symlink must never turn disconnect into a
  // deletion outside that session's state directory.
  const external = path.join(root, 'external');
  await mkdir(external);
  await writeFile(path.join(external, 'auth.json'), document);
  await symlink(external, path.join(state, 'codex'));
  let running = false;
  const manager = new AuthManager(data, () => running, () => [state], { instanceKey: data });
  t.after(() => manager.close());
  const status = await manager.status('codex');
  assert.equal(status.configured, true);
  assert.equal(status.state, 'connected');
  assert.equal(JSON.stringify(status).includes(access), false);
  const credential = await manager.resolve('codex');
  assert.equal(credential.provider, 'codex');
  if (credential.provider !== 'codex') throw new Error('Expected Codex snapshot.');
  assert.notEqual(credential.authFile, owned);
  assert.equal(await readFile(credential.authFile, 'utf8'), document);
  if (process.platform !== 'win32') { // Windows has no POSIX permission bits (files report 0o666).
    assert.equal((await stat(credential.authFile)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(credential.authFile))).mode & 0o777, 0o700);
  }
  await credential.dispose();
  const orphaned = path.join(data, 'auth', 'snapshots', 'interrupted-run.json');
  await writeFile(orphaned, document, { mode: 0o600 });
  running = true;
  await assert.rejects(manager.disconnect('codex'), (error: unknown) => error instanceof AuthError && error.status === 409);
  running = false;
  assert.equal((await manager.disconnect('codex')).configured, false);
  assert.equal(await readFile(host, 'utf8'), document, 'the CLI login is never touched');
  await assert.rejects(readFile(owned), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(external, 'auth.json'), 'utf8'), document);
  await assert.rejects(readFile(orphaned), { code: 'ENOENT' });
  const reopened = new AuthManager(data, () => false, () => [], { instanceKey: data });
  assert.equal((await reopened.status('codex')).configured, false);
  await assert.rejects(reopened.resolve('codex'), AuthError);
  await assert.rejects(reopened.cancel('codex', '00000000-0000-4000-8000-000000000000'), (error: unknown) => error instanceof AuthError && error.status === 409);
  await reopened.close();
});

test('Windows keeps the Claude token in Credential Manager scoped to the data root and sweeps it on disconnect', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-auth-win-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const items = new Map<string, Buffer>();
  let failing = false;
  const credentials: CredentialStore = {
    read(target) { if (failing) throw new Error('unavailable'); return items.get(target); },
    write(target, blob) { items.set(target, blob); },
    remove(target) { return items.delete(target); },
    list(prefix) { return [...items.keys()].filter(key => key.startsWith(prefix)); },
  };
  const service = `agent-desk.claude-oauth.${createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 24)}`;
  const manager = new AuthManager(root, () => false, () => [], { platform: 'win32', credentials: () => credentials, instanceKey: path.resolve(root) });
  t.after(() => manager.close());
  const initial = await manager.status('claude');
  assert.equal(initial.configured, false);
  assert.doesNotMatch(initial.message, /macOS 또는 Windows/, 'Claude login is supported on Windows');
  await assert.rejects(manager.resolve('claude'), (error: unknown) => error instanceof AuthError && error.status === 503 && !/Keychain/.test(error.message));

  const account = 'oauth-00000000-0000-4000-8000-000000000001';
  const token = `sk-ant-oat01-${'a'.repeat(60)}`;
  await mkdir(path.join(root, 'auth'), { recursive: true });
  await writeFile(path.join(root, 'auth', 'claude-account'), account);
  items.set(`${service}/${account}`, Buffer.from(token));
  items.set(`${service}/oauth-00000000-0000-4000-8000-000000000002`, Buffer.from('staged by an interrupted login'));
  items.set('agent-desk.claude-oauth.otherroot0000000000000/oauth-x', Buffer.from('another data root'));
  assert.equal((await manager.status('claude')).configured, true);
  const credential = await manager.resolve('claude');
  assert.equal(credential.provider === 'claude' && credential.token, token);
  failing = true;
  assert.equal((await manager.status('claude')).configured, false, 'an unreadable store reads as not connected');
  failing = false;

  assert.equal((await manager.disconnect('claude')).configured, false);
  assert.deepEqual([...items.keys()], ['agent-desk.claude-oauth.otherroot0000000000000/oauth-x']);
  await assert.rejects(readFile(path.join(root, 'auth', 'claude-account')), { code: 'ENOENT' });

  const linux = new AuthManager(root, () => false, () => [], { platform: 'linux', instanceKey: root });
  assert.match((await linux.status('claude')).message, /macOS 또는 Windows/);
  await linux.close();
});

test('a fresh PC logs in with the CLIs the agent SDKs ship when neither claude nor codex is installed', async t => {
  const previous = process.env.PATH;
  const empty = await mkdtemp(path.join(tmpdir(), 'my-bot-no-cli-'));
  t.after(async () => { process.env.PATH = previous; await rm(empty, { recursive: true, force: true }); });
  process.env.PATH = empty;
  for (const name of ['claude', 'codex']) {
    const found = await findAgentCli(name, process.platform);
    assert.ok(found, `${name} falls back to the SDK-shipped CLI`);
    assert.equal(found, bundledAgentCli(name, process.platform, process.arch));
    assert.ok((await stat(found!)).isFile());
  }
  assert.equal(bundledAgentCli('codex', 'aix' as NodeJS.Platform, 'ppc64'), undefined, 'an unsupported platform has none');
  assert.equal(bundledAgentCli('gemini', process.platform, process.arch), undefined);
});

test('a sign-in reports each visible step once and settles when it connects, fails or is disconnected', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-auth-events-'));
  const bin = path.join(root, 'bin');
  const gate = path.join(root, 'approved');
  const saved = process.env.PATH;
  const restore = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
  await mkdir(bin);
  // Stands in for the official CLI: prints the sign-in page, waits for the browser approval, then stores the login.
  await writeFile(path.join(bin, 'codex'), `#!/bin/sh
printf 'Starting local login server\\n'
printf 'Open https://auth.openai.com/oauth/authorize?client_id=public-client&response_type=code&state=public-state&code_challenge=public-challenge\\n'
while [ ! -e '${gate}' ]; do sleep 0.05; done
[ "$(cat '${gate}')" = ok ] || exit 1
printf '%s' '${document}' > "$CODEX_HOME/auth.json"
`);
  await chmod(path.join(bin, 'codex'), 0o755);
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  const events: string[] = [];
  const manager = new AuthManager(path.join(root, 'app'), () => false, () => [], { instanceKey: root, onChange: (provider, change) => { events.push(`${provider}:${change}`); } });
  t.after(async () => {
    await manager.close();
    restore('PATH', saved);
    await rm(root, { recursive: true, force: true });
  });
  const until = async (done: () => Promise<boolean> | boolean) => {
    for (let attempt = 0; attempt < 200; attempt++) { if (await done()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
    assert.fail(`timed out; events: ${events.join(', ')}`);
  };

  assert.equal((await manager.start('codex')).state, 'starting');
  assert.deepEqual(events, ['codex:progress'], 'the start is announced before the CLI says anything');
  await until(async () => (await manager.status('codex')).state === 'waiting');
  const waiting = await manager.status('codex');
  assert.match(waiting.authorizationUrl ?? '', /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/);
  assert.deepEqual(events, ['codex:progress', 'codex:progress'], 'the sign-in page is one change, however many chunks the CLI printed');

  await writeFile(gate, 'ok');
  await until(() => events.includes('codex:settled'));
  assert.deepEqual(events, ['codex:progress', 'codex:progress', 'codex:settled']);
  const connected = await manager.status('codex');
  assert.equal(connected.state, 'connected');
  assert.equal(connected.configured, true, 'settled is sent after the login is stored');
  assert.equal((await manager.readiness()).find(entry => entry.id === 'codex')?.configured, true);

  events.length = 0;
  assert.equal((await manager.disconnect('codex')).configured, false);
  assert.deepEqual(events, ['codex:settled']);

  events.length = 0;
  await rm(gate);
  const second = await manager.start('codex');
  await until(async () => (await manager.status('codex')).state === 'waiting');
  await manager.cancel('codex', second.attemptId!);
  assert.equal((await manager.status('codex')).state, 'cancelled');
  assert.deepEqual(events, ['codex:progress', 'codex:progress', 'codex:progress', 'codex:settled'], 'started, page ready, cancelled, then finished');

  events.length = 0;
  await writeFile(gate, 'denied');
  await manager.start('codex');
  await until(() => events.includes('codex:settled'));
  const failed = await manager.status('codex');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.configured, false);
});
