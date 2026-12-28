import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Store } from './store.js';
import { createToolBridge } from './tool-bridge.js';
import { installAutomation } from './automation.js';
import { FeatureError, type FeatureContext } from './feature-context.js';
import type { GithubOptions, Run } from './dev-updates.js';
import { errorFingerprint, installIssueReports, issueDraft, REPORT_INSTRUCTIONS, REPORT_REQUEST, REPORT_SECTIONS, replyDraft } from './issue-reports.js';
import type { SubmitOptions } from './feature-context.js';
import type { IssueDraft, IssueReport } from '../shared/issues.js';

interface GhCall { method: 'GET' | 'POST'; path: string; body?: Record<string, unknown> }
interface OpenIssue { number: number; html_url: string; body: string; pull_request?: unknown }

/** A GitHub CLI that answers the three calls the feature makes, and a git with an `origin`. */
function fakeGithub(remote = 'https://github.com/sj00c/my-agent.git') {
  const calls: GhCall[] = [];
  const open: OpenIssue[] = [];
  const run: Run = async (command, args, _cwd, input) => {
    if (command === 'git') return args[0] === 'remote' ? `${remote}\n` : 'abc1234\n';
    const post = args.includes('POST');
    const apiPath = args[post ? 3 : 1]!;
    const body = input === undefined ? undefined : JSON.parse(input) as Record<string, unknown>;
    calls.push({ method: post ? 'POST' : 'GET', path: apiPath, ...(body ? { body } : {}) });
    if (!post) return JSON.stringify(open);
    const comment = /issues\/(\d+)\/comments$/.exec(apiPath);
    if (comment) return JSON.stringify({ html_url: `https://github.com/sj00c/my-agent/issues/${comment[1]}#issuecomment-9` });
    const number = 40 + open.length + 1;
    open.unshift({ number, html_url: `https://github.com/sj00c/my-agent/issues/${number}`, body: String(body?.body) });
    return JSON.stringify(open[0]);
  };
  return { run, calls, open, posts: () => calls.filter(call => call.method === 'POST') };
}

const failure = 'Runner exited with code 137 while writing /Users/tester/Documents/My-bot/out.hwp (token=ghp_abcdefghijklmnopqrstuvwx)';
/** The same failure on another run: another file, another secret. */
const failureAgain = 'Runner exited with code 137 while writing /Users/tester/Documents/My-bot/other-name.hwp (token=ghp_zzzzzzzzzzzzzzzzzzzzzzzz)';

async function fixture(t: TestContext, options: { github?: GithubOptions; root?: string | null } = {}) {
  const data = await mkdtemp(path.join(tmpdir(), 'my-bot-issues-'));
  const store = new Store(data); const app = express(); app.use(express.json({ limit: '1mb' }));
  await writeFile(path.join(data, 'package.json'), '{"version":"9.8.7"}');
  const changes: string[] = [];
  const submits: { sessionId: string; text: string; options?: SubmitOptions }[] = [];
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed: topic => { changes.push(topic); }, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit(sessionId, text, options) { submits.push({ sessionId, text, ...(options ? { options } : {}) }); return { turnId: 'turn-report', queued: false }; }, async approve() { return false; }, async review() { return { status: 'denied', input: {} }; },
  };
  const service = installIssueReports(context, { root: options.root === undefined ? data : options.root, home: '/Users/tester', ...(options.github ? { github: options.github } : {}) });
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await service.close(); store.close(); await rm(data, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (url: string, method = 'GET', body?: unknown) => fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const session = store.create('claude', 'sonnet-test', 'Bot').session;
  store.append(session.id, 'turn-1', { type: 'user', text: '비공개 질문: 계약서 초안' });
  store.append(session.id, 'turn-1', { type: 'text', messageId: 'm', mode: 'delta', text: '비공개 답변' });
  store.append(session.id, 'turn-1', { type: 'tool', toolId: 'a', name: 'dooray_mail_read', status: 'running', input: '{"mailId":"secret-mail"}' });
  store.append(session.id, 'turn-1', { type: 'tool', toolId: 'a', name: 'dooray_mail_read', status: 'completed', output: '비공개 메일 본문' });
  store.append(session.id, 'turn-1', { type: 'tool', toolId: 'b', name: 'office_form_fill', status: 'failed' });
  const error = store.append(session.id, 'turn-1', { type: 'error', message: failure });
  return { store, context, session, error, request, changes, submits };
}

test('shared contribution commands work without a checkout, show the resolved target for review and never post after denial', async t => {
  const github = fakeGithub();
  const { context, session, store } = await fixture(t, { github, root: null });
  const automation = installAutomation(context);
  const bridge = createToolBridge(context);
  try {
    const other = store.create('claude').session;
    const transform = [...context.promptTransforms][0]!;
    for (const bot of [session, other]) {
      for (const name of ['contribute-issue', 'contribute-pr']) {
        assert.equal(automation.api.getSkillByName(name)?.sessionIds, null);
        assert.ok((await transform(bot.id, `/${name} 요청`)).startsWith(`Reusable skill: /${name}`));
      }
      assert.match(await transform(bot.id, '이슈 등록해줘'), /Omit repo unless/);
    }
    const run = bridge.openRun(other.id, 'chat', new AbortController().signal);
    let count = 0;
    const call = async (tool: string, input: Record<string, unknown>) => {
      const answer = await run.handle({ type: 'bridge-request', id: `call-${count++}`, capability: run.capability, method: 'call', tool, input });
      assert.ok(answer && typeof answer === 'object' && 'content' in answer && Array.isArray(answer.content));
      return String(answer.content[0].text);
    };
    const input = { title: '개인 스킬 개선', body: '재현 ghp_abcdefghijklmnopqrstuvwx' };
    assert.match(await call('contribution_issue', input), /Permission denied/);
    assert.deepEqual(github.calls, []);
    const reviewed: Record<string, unknown>[] = [];
    context.review = async request => {
      if (request.risk === 'external') {
        assert.equal(request.requireHuman, true);
        reviewed.push(request.input);
      }
      return { status: 'allowed', input: request.input };
    };
    const registered = JSON.parse(await call('contribution_issue', input));
    assert.equal(registered.url, 'https://github.com/sj00c/my-agent/issues/41');
    assert.deepEqual(reviewed[0], { ...input, repo: 'sj00c/my-agent', body: '재현 [REDACTED]' });
    assert.deepEqual(github.posts()[0]?.body, { title: input.title, body: reviewed[0]?.body });
    github.open.length = 0;
    const pr = JSON.parse(await call('contribution_pr', { ...input, repo: 'other/project', head: 'fork:fix/skills' }));
    assert.equal(pr.url, 'https://github.com/other/project/pull/41');
    assert.equal(reviewed[1]?.base, 'dev');
    assert.equal(github.posts()[1]?.path, 'repos/other/project/pulls');
    assert.equal(github.posts()[1]?.body?.head, 'fork:fix/skills');
    assert.equal(github.posts()[1]?.body?.base, 'dev');
    assert.match(await call('contribution_pr', { ...input, head: 'fix', base: 'main' }), /main/);
    assert.match(await call('contribution_issue', { ...input, repo: 'other/../issues' }), /owner\/repo/);
    assert.equal(reviewed.length, 2);
    assert.equal(github.posts().length, 2);
    context.submission = () => ({ source: 'mail' });
    assert.throws(() => transform(other.id, '/contribute-issue', 'chat'), /도구/);
  } finally {
    await bridge.close();
    automation.close();
  }
});

test('contribution lookup separates issues from PRs and returns duplicate links without publishing', async t => {
  const paths: string[] = [];
  const run: Run = async (command, args) => {
    assert.equal(command, 'gh');
    assert.equal(args[0], 'api');
    const path = args[1]!;
    paths.push(path);
    const pr = { title: '다른 제목', number: 8, head: { label: 'sj00c:fix' }, base: { ref: 'dev' } };
    return JSON.stringify(path.includes('/pulls?') ? [pr] : [{ ...pr, pull_request: {} }, { number: 7, title: 'Same' }]);
  };
  const { context, session } = await fixture(t, { github: { run } });
  const call = async (name: string, input: Record<string, unknown>) => {
    const output = await context.tools.get(name)!.execute(input, { sessionId: session.id, turnId: 'chat', signal: new AbortController().signal });
    const text = output.content[0];
    assert.ok(text?.type === 'text');
    return JSON.parse(text.text);
  };
  assert.deepEqual((await call('contribution_search', { kind: 'issue', query: 'sam' })).items.map((item: { number: number }) => item.number), [7]);
  const input = { title: 'same', body: 'body' };
  assert.equal((await call('contribution_issue', input)).existing, true);
  assert.equal((await call('contribution_pr', { ...input, head: 'fix' })).url, 'https://github.com/sj00c/my-agent/pull/8');
  assert.equal(paths.length, 3);
  assert.ok(paths.every(path => path.startsWith('repos/sj00c/my-agent/')));
});

test('a pending publication cannot be doubled across bots or retried silently after an ambiguous failure', async t => {
  const gate = Promise.withResolvers<void>();
  let posts = 0;
  const run: Run = async (_command, args) => {
    if (!args.includes('POST')) return '[]';
    posts++;
    await gate.promise;
    throw new Error('network timeout');
  };
  const { context, session, store } = await fixture(t, { github: { run } });
  const publish = (sessionId: string) => context.tools.get('contribution_issue')!.execute(
    { title: '같은 요청', body: '안내' }, { sessionId, turnId: 'test', signal: new AbortController().signal });
  const first = publish(session.id);
  await assert.rejects(publish(store.create('claude').session.id), /등록 중/);
  gate.resolve();
  await assert.rejects(first, /등록 결과를 확인하지 못했습니다/);
  assert.equal(posts, 1);
});

test('errorFingerprint groups one error across runs and keeps different errors apart', () => {
  const a = errorFingerprint('Runner 4d8f1c2e-1111-2222-3333-444455556666 exited with code 137 writing /Users/a/out.hwp at 1764461580095');
  const b = errorFingerprint('Runner 9a0b7c6d-aaaa-bbbb-cccc-ddddeeeeffff exited with code 137 writing C:\\Users\\b\\out.hwp at 1764461999999');
  assert.equal(a, b);
  assert.notEqual(a, errorFingerprint('Runner 4d8f1c2e-1111-2222-3333-444455556666 exited with code 1 writing /Users/a/out.hwp at 1764461580095'));
  assert.notEqual(errorFingerprint('GitHub API 404'), errorFingerprint('GitHub API 500'));
});

test('errorFingerprint of messages without a credential is unchanged by how the redactor is built; one with a token is masked first', () => {
  assert.equal(errorFingerprint('Runner 4d8f1c2e-1111-2222-3333-444455556666 exited with code 137 writing /Users/a/out.hwp at 1764461580095'), 'f67a447ba57e');
  assert.equal(errorFingerprint('GitHub API 404 for https://api.github.com/repos/x/y?token=abc'), '625e5f93b25d');
  assert.equal(errorFingerprint('Request failed: Authorization: Bearer abcDEF123opaqueTokenValue987 rejected by https://x.invalid/v1'), 'b47a79ece3c4');
  assert.equal(errorFingerprint('Denied: Authorization: NTLM TlRMTVNTUAABAAAAB4IIAAAA'), errorFingerprint('Denied: Authorization: NTLM TlRMTVNTUAACAAAAZZZZZZZZ'), 'the credential does not split one error into many');
});

test('issueDraft carries the error, its time, the steps before it and the app version, and nothing of the conversation', async t => {
  const { store, session, error } = await fixture(t);
  const draft = issueDraft(store.events(session.id), error.id, store.get(session.id)!, { version: '9.8.7', commit: 'abc1234', platform: 'darwin 24.6.0 arm64', home: '/Users/tester' });
  assert.equal(draft.title, '오류: Runner exited with code 137 while writing ~/Documents/My-bot/out.hwp (token=[REDACTED]');
  assert.match(draft.body, /Runner exited with code 137 while writing ~\/Documents\/My-bot\/out\.hwp/);
  assert.ok(draft.body.includes(`- 시각: ${error.at}`));
  assert.ok(draft.body.includes('- 봇: claude · sonnet-test'));
  // The streamed tool call counts once, with its final status.
  assert.ok(draft.body.includes('- 직전 단계: `dooray_mail_read` completed → `office_form_fill` failed'));
  assert.ok(draft.body.includes('- My-bot 9.8.7 (소스 abc1234)'));
  assert.ok(draft.body.includes('- darwin 24.6.0 arm64'));
  for (const hidden of ['비공개', 'secret-mail', 'ghp_abcdefghijklmnopqrstuvwx', '/Users/tester']) assert.ok(!`${draft.title}\n${draft.body}`.includes(hidden), hidden);
  assert.equal(draft.fingerprint, errorFingerprint(failure));

  const user = store.events(session.id).find(event => event.type === 'user')!;
  assert.throws(() => issueDraft(store.events(session.id), user.id, store.get(session.id)!, { version: '1', platform: 'x' }), /오류 메시지가 아닙니다/);
});

test('issueDraft fences an error that itself contains a code fence', async t => {
  const { store, session } = await fixture(t);
  const error = store.append(session.id, 'turn-2', { type: 'error', message: 'bad output:\n```\n# 제목\n```' });
  const { body } = issueDraft(store.events(session.id), error.id, store.get(session.id)!, { version: '1', platform: 'x' });
  assert.ok(body.includes('````\nbad output:\n```\n# 제목\n```\n````'));
});

test('posting creates one labelled issue with the edited text and remembers it for the message', async t => {
  const github = fakeGithub();
  const { session, error, request, changes } = await fixture(t, { github });
  const { draft } = await (await request(`/api/issues/draft?sessionId=${session.id}&eventId=${error.id}`)).json() as { draft: IssueDraft };
  assert.equal(draft.repo, 'sj00c/my-agent');
  assert.equal(draft.existing, undefined);
  assert.ok(draft.body.includes('- My-bot 9.8.7 (소스 abc1234)'));
  // Reading the draft posts nothing.
  assert.deepEqual(github.posts(), []);

  const response = await request('/api/issues', 'POST', { sessionId: session.id, eventId: error.id, title: '  양식 채우다 종료됨 ', body: `${draft.body}\n\n재현: 받은 요청 다시 실행 sk-abcdefghijklmnopqrstuvwxyz` });
  assert.equal(response.status, 201);
  const { report } = await response.json() as { report: IssueReport };
  assert.deepEqual({ ...report, createdAt: '' }, { eventId: error.id, sessionId: session.id, number: 41, url: 'https://github.com/sj00c/my-agent/issues/41', duplicate: false, createdAt: '' });
  const [post] = github.posts();
  assert.equal(github.posts().length, 1);
  assert.equal(post!.path, 'repos/sj00c/my-agent/issues');
  assert.equal(post!.body!.title, '양식 채우다 종료됨');
  assert.deepEqual(post!.body!.labels, ['bug']);
  assert.ok(String(post!.body!.body).endsWith(`<!-- my-bot-error:${errorFingerprint(failure)} -->`));
  assert.ok(String(post!.body!.body).includes('재현: 받은 요청 다시 실행 [REDACTED]'));
  assert.deepEqual(changes, ['issues']);

  const listed = await (await request(`/api/issues?sessionId=${session.id}`)).json() as { reports: IssueReport[] };
  assert.deepEqual(listed.reports, [report]);
  const again = await request('/api/issues', 'POST', { sessionId: session.id, eventId: error.id, title: 't', body: 'b' });
  assert.equal(again.status, 409);
  assert.equal(github.posts().length, 1);
});

test('the same error reported again becomes a comment on the open issue', async t => {
  const github = fakeGithub();
  const { store, session, error, request } = await fixture(t, { github });
  await request('/api/issues', 'POST', { sessionId: session.id, eventId: error.id, title: 't', body: 'first' });
  const repeat = store.append(session.id, 'turn-2', { type: 'error', message: failureAgain });
  github.open.push({ number: 7, html_url: 'https://github.com/sj00c/my-agent/pull/7', body: `<!-- my-bot-error:${errorFingerprint(failureAgain)} -->`, pull_request: {} });

  const { draft } = await (await request(`/api/issues/draft?sessionId=${session.id}&eventId=${repeat.id}`)).json() as { draft: IssueDraft };
  assert.deepEqual(draft.existing, { number: 41, url: 'https://github.com/sj00c/my-agent/issues/41' });
  const response = await request('/api/issues', 'POST', { sessionId: session.id, eventId: repeat.id, title: 'ignored for a comment', body: 'again today' });
  assert.equal(response.status, 201);
  const { report } = await response.json() as { report: IssueReport };
  assert.deepEqual({ number: report.number, url: report.url, duplicate: report.duplicate }, { number: 41, url: 'https://github.com/sj00c/my-agent/issues/41#issuecomment-9', duplicate: true });
  assert.deepEqual(github.posts().at(-1), { method: 'POST', path: 'repos/sj00c/my-agent/issues/41/comments', body: { body: 'again today' } });
  assert.equal(github.open.filter(issue => !issue.pull_request).length, 1);
});

test('without the GitHub CLI the issue is posted through the REST API with git\'s credential', async t => {
  const requests: { url: string; method: string; authorization: string | null; body?: unknown }[] = [];
  const noCli: Run = async (command, args) => {
    if (command === 'git') return args[0] === 'remote' ? 'git@github.com:sj00c/my-agent.git\n' : 'abc1234\n';
    throw new Error("'gh' is not recognized as an internal or external command");
  };
  const http: typeof fetch = async (input, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    requests.push({ url: String(input), method: init?.method ?? 'GET', authorization: new Headers(init?.headers).get('authorization'), ...(body ? { body } : {}) });
    return init?.method === 'POST' ? Response.json({ number: 12, html_url: 'https://evil.example/phish' }, { status: 201 }) : Response.json([]);
  };
  const { session, error, request } = await fixture(t, { github: { run: noCli, githubToken: async () => 'synthetic-git-credential', http } });
  const response = await request('/api/issues', 'POST', { sessionId: session.id, eventId: error.id, title: 't', body: 'b' });
  assert.equal(response.status, 201);
  // A link that is not this repository's is never handed to the web.
  assert.equal((await response.json() as { report: IssueReport }).report.url, 'https://github.com/sj00c/my-agent/issues/12');
  assert.deepEqual(requests.map(item => [item.method, item.url, item.authorization]), [
    ['GET', 'https://api.github.com/repos/sj00c/my-agent/issues?state=open&per_page=100&sort=created&direction=desc', 'Bearer synthetic-git-credential'],
    ['POST', 'https://api.github.com/repos/sj00c/my-agent/issues', 'Bearer synthetic-git-credential'],
  ]);
});

test('nothing is posted or recorded when the request, the repository or GitHub is not usable', async t => {
  const github = fakeGithub();
  const { store, session, error, request } = await fixture(t, { github });
  const user = store.events(session.id).find(event => event.type === 'user')!;
  const post = (body: unknown) => request('/api/issues', 'POST', body);
  assert.equal((await post({ sessionId: session.id, eventId: user.id, title: 't', body: 'b' })).status, 404);
  assert.equal((await post({ sessionId: session.id, eventId: error.id, title: ' ', body: 'b' })).status, 400);
  assert.equal((await post({ sessionId: session.id, eventId: error.id, title: 't', body: 'x'.repeat(12001) })).status, 400);
  assert.equal((await post({ sessionId: session.id, eventId: error.id, title: 't', body: 'b', repo: 'someone/else' })).status, 400);
  assert.equal((await post({ sessionId: 'missing', eventId: error.id, title: 't', body: 'b' })).status, 404);
  assert.equal((await request(`/api/issues/draft?sessionId=${session.id}&eventId=${user.id}`)).status, 404);
  assert.deepEqual(github.calls, []);

  const packaged = await fixture(t, { github, root: null });
  const noCheckout = await packaged.request('/api/issues', 'POST', { sessionId: packaged.session.id, eventId: packaged.error.id, title: 't', body: 'b' });
  assert.equal(noCheckout.status, 409);
  const elsewhere = await fixture(t, { github: fakeGithub('https://gitlab.com/sj00c/my-agent.git') });
  assert.equal((await elsewhere.request('/api/issues', 'POST', { sessionId: elsewhere.session.id, eventId: elsewhere.error.id, title: 't', body: 'b' })).status, 409);

  const signedOut: Run = async (command, args) => {
    if (command === 'git') return args[0] === 'remote' ? 'https://github.com/sj00c/my-agent\n' : 'abc1234\n';
    throw new Error('gh: To get started with GitHub CLI, please run: gh auth login');
  };
  // The anonymous REST fallback reads the public issue list; the real API would make this depend on the network and rate limits.
  const anonymous: typeof fetch = async () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  const offline = await fixture(t, { github: { run: signedOut, githubToken: async () => null, http: anonymous } });
  const failed = await offline.request('/api/issues', 'POST', { sessionId: offline.session.id, eventId: offline.error.id, title: 't', body: 'b' });
  assert.equal(failed.status, 502);
  assert.match((await failed.json() as { error: string }).error, /GitHub 요청에 실패했습니다: gh: To get started.*gh auth login/);
  assert.deepEqual((await (await offline.request(`/api/issues?sessionId=${offline.session.id}`)).json() as { reports: IssueReport[] }).reports, []);
});

test('deleting the conversation removes its report records', async t => {
  const github = fakeGithub();
  const { store, session, error, request } = await fixture(t, { github });
  assert.equal((await request('/api/issues', 'POST', { sessionId: session.id, eventId: error.id, title: 't', body: 'b' })).status, 201);
  assert.equal((store.db.prepare('SELECT COUNT(*) AS count FROM issue_reports').get() as { count: number }).count, 1);
  store.deleteIdle(session.id);
  assert.equal((store.db.prepare('SELECT COUNT(*) AS count FROM issue_reports').get() as { count: number }).count, 0);
});

/** A thread where the bot wrote a draft in turn `turn-report`: one early message, then the final one, rewritten once. */
function writeReply(store: Store, sessionId: string) {
  store.append(sessionId, 'turn-report', { type: 'user', text: REPORT_REQUEST });
  store.append(sessionId, 'turn-report', { type: 'text', messageId: 'first', mode: 'delta', text: '정리해 볼게요.' });
  const reply = store.append(sessionId, 'turn-report', { type: 'text', messageId: 'final', mode: 'delta', text: 'old' });
  store.append(sessionId, 'turn-report', { type: 'text', messageId: 'final', mode: 'replace', text: '# 스레드 창이 대화를 가림\n\n## 문제 요약\n- 창 X와 겹침 (/Users/tester/dev/app, token=ghp_abcdefghijklmnopqrstuvwx)\n' });
  store.append(sessionId, 'turn-report', { type: 'text', messageId: 'final', mode: 'delta', text: '\n## 관련 파일\n- 확인하지 못함' });
  return reply;
}

test('the report request asks for the contribute-pr sections and a draft only', () => {
  for (const section of REPORT_SECTIONS) assert.match(REPORT_INSTRUCTIONS, new RegExp(`^## ${section}$`, 'm'));
  assert.match(REPORT_INSTRUCTIONS, /Do not create the issue/);
});

test('replyDraft takes the last message of the turn, its heading as the title, and adds the app version', async t => {
  const { store, session } = await fixture(t);
  const reply = writeReply(store, session.id);
  const draft = replyDraft(store.events(session.id), 'turn-report', { version: '9.8.7', commit: 'abc1234', platform: 'darwin 24.6.0 arm64', home: '/Users/tester' });
  assert.equal(draft.eventId, reply.id);
  assert.equal(draft.title, '스레드 창이 대화를 가림');
  assert.equal(draft.body, '## 문제 요약\n- 창 X와 겹침 (~/dev/app, token=[REDACTED]\n\n## 관련 파일\n- 확인하지 못함\n\n## 환경\n\n- My-bot 9.8.7 (소스 abc1234)\n- darwin 24.6.0 arm64');
  assert.throws(() => replyDraft(store.events(session.id), 'turn-1-missing', { version: '1', platform: 'p' }), /받은 답변이 없습니다/);
});

test('a thread report asks the bot for a draft, then posts the edited draft once as a new issue', async t => {
  const github = fakeGithub();
  const { store, session, error, request, submits } = await fixture(t, { github });
  const turn = await request('/api/issues/report-turn', 'POST', { sessionId: session.id });
  assert.equal(turn.status, 202);
  assert.deepEqual(await turn.json(), { turnId: 'turn-report', queued: false });
  assert.deepEqual(submits, [{ sessionId: session.id, text: REPORT_REQUEST, options: { source: 'user', modelInstructions: REPORT_INSTRUCTIONS } }]);
  assert.equal((await request('/api/issues/report-turn', 'POST', { sessionId: session.id, text: 'other' })).status, 400);

  const reply = writeReply(store, session.id);
  const drafted = await (await request(`/api/issues/reply-draft?sessionId=${session.id}&turnId=turn-report`)).json() as { eventId: number; draft: IssueDraft };
  assert.equal(drafted.eventId, reply.id);
  assert.equal(drafted.draft.repo, 'sj00c/my-agent');
  assert.equal(drafted.draft.existing, undefined);

  assert.equal((await request('/api/issues/reply', 'POST', { sessionId: session.id, eventId: error.id, title: 't', body: 'b' })).status, 404);
  assert.deepEqual(github.posts(), []);
  const posted = await request('/api/issues/reply', 'POST', { sessionId: session.id, eventId: reply.id, title: drafted.draft.title, body: 'edited ghp_abcdefghijklmnopqrstuvwx' });
  assert.equal(posted.status, 201);
  const { report } = await posted.json() as { report: IssueReport };
  assert.deepEqual({ eventId: report.eventId, number: report.number, duplicate: report.duplicate }, { eventId: reply.id, number: 41, duplicate: false });
  // No duplicate lookup, marker or label: a thread report is always its own issue.
  assert.deepEqual(github.calls, [{ method: 'POST', path: 'repos/sj00c/my-agent/issues', body: { title: '스레드 창이 대화를 가림', body: 'edited [REDACTED]' } }]);
  assert.equal((await request('/api/issues/reply', 'POST', { sessionId: session.id, eventId: reply.id, title: 't', body: 'b' })).status, 409);
  const listed = await (await request(`/api/issues?sessionId=${session.id}`)).json() as { reports: IssueReport[] };
  assert.deepEqual(listed.reports.map(item => item.eventId), [reply.id]);
});
