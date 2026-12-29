import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { FeatureError } from './feature-context.js';
import type { FeatureContext, LocalTool, ReviewResult, SubmitOptions } from './feature-context.js';
import type { SessionEvent } from '../shared/types.js';
import type { Routine, RoutineRun, Skill } from '../shared/automation.js';
import { installAutomation, type RoutineNetworkOptions } from './automation.js';
import { BUILTIN_SKILLS, type BuiltinSkill } from './builtin-skills.js';
import { installEvents } from './events.js';
import { isOfflineError, offlineNotice } from './network.js';
import { toolGroupIds } from '../shared/product.js';
import { toolGroupSettings } from './tool-groups.js';

const SDK_OFFLINE = "API Error: Can't reach the API server — check your internet or DNS (EAI_AGAIN)";

async function fixture(t: { after(callback: () => Promise<void> | void): void }, network: RoutineNetworkOptions, builtinSkills: readonly BuiltinSkill[] = []) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-automation-'));
  const store = new Store(root), app = express();
  app.use(express.json());
  const listeners = new Set<(sessionId: string, event: SessionEvent) => void>();
  const submissions: { sessionId: string; text: string; options?: SubmitOptions; turnId: string }[] = [];
  const approvals: string[] = [], reviewed: Record<string, unknown>[] = [];
  // What the human answers; `rules` stands in for remembered "always allow" decisions, keyed by the exact reviewed input like the real fingerprint.
  const review = { answer: 'allowed' as ReviewResult['status'] | 'pending', remember: false, rules: new Set<string>() };
  let eventId = 0;
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {},
    submission: turnId => submissions.find(item => item.turnId === turnId)?.options,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    isReady: () => true, isBusy: () => false,
    async submit(sessionId, text, options) { const turnId = `turn-${submissions.length + 1}`; submissions.push({ sessionId, text, options, turnId }); return { turnId, queued: false }; },
    async approve() { throw new Error('routines review their runs, not approve'); },
    async review(request) {
      approvals.push(request.turnId); reviewed.push(request.input);
      const key = JSON.stringify({ ...request.input, routineId: undefined });
      if (review.rules.has(key)) return { status: 'allowed', input: request.input };
      if (review.answer === 'pending') return new Promise(resolve => request.signal?.addEventListener('abort', () => resolve({ status: 'cancelled', input: request.input })));
      if (review.answer === 'allowed' && review.remember) review.rules.add(key);
      return { status: review.answer, input: request.input };
    },
  };
  const automation = installAutomation(context, { builtinSkills, network: { firstDelayMs: 5, maxDelayMs: 20, ...network } });
  const events = installEvents(context, { judge: async () => null });
  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.status ?? 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    events.close(); automation.close();
    const { promise, resolve } = Promise.withResolvers<void>(); server.close(() => resolve()); await promise;
    store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const bot = store.create('claude', undefined, 'Synthetic routine bot').session;
  const routine = async (schedule: Record<string, unknown> = { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Seoul' }) => {
    const created = await call('POST', '/api/routines', { sessionId: bot.id, name: '지원 알림', prompt: 'Check new notices.', schedule });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.routine as Routine;
  };
  const runs = (routineId: string) => (store.db.prepare('SELECT id, status, error, turn_id AS turnId FROM automation_runs WHERE routine_id=? ORDER BY rowid').all(routineId) as unknown as Pick<RoutineRun, 'id' | 'status' | 'error' | 'turnId'>[]);
  const emit = (turnId: string, payload: Record<string, unknown>) => {
    const event = { ...payload, id: ++eventId, turnId, at: new Date().toISOString() } as SessionEvent;
    for (const listener of listeners) listener(bot.id, event);
  };
  /** Polls until `check` holds; the waits under test are a few milliseconds. */
  const until = async (check: () => boolean, label: string, ms = 3000) => {
    const end = Date.now() + ms;
    while (!check()) { if (Date.now() > end) assert.fail(`timed out: ${label}`); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  return { store, call, bot, routine, runs, emit, submissions, approvals, reviewed, review, until, automation, context };
}

test('chat saves local skills, protects unreviewed disk changes and applies an exact reviewed revision', async t => {
  const f = await fixture(t, {});
  const other = f.store.create('claude').session;
  const tool = (name: string, input: Record<string, unknown>, sessionId = f.bot.id) => f.context.tools.get(name)!.execute(input, { sessionId, turnId: 'chat', signal: new AbortController().signal });
  const text = { name: 'job-watch', instructions: 'Read notices.', steps: [{ action: 'click', detail: 'Open result' }] };
  await tool('skills_save', text);
  const skill = f.automation.api.getSkillByName(text.name)!;
  const directory = String((await f.call('GET', '/api/skill-files')).body.directory);
  const file = path.join(directory, text.name, 'SKILL.md');
  const original = await readFile(file, 'utf8');
  assert.match(original, /name: job-watch/);
  assert.ok(original.includes(f.bot.id) && original.includes('Open result'));
  await assert.rejects(tool('skills_use', { name: text.name }, other.id));
  const scan = async () => {
    const response = await f.call('POST', '/api/skill-files/scan', {});
    assert.equal(response.status, 200);
    return (response.body.items as Record<string, unknown>[])[0]!;
  };
  const changed = original + 'Review deadlines.\n';
  await writeFile(file, changed);
  const candidate = await scan();
  assert.match(String(candidate.instructions), /Review deadlines/);
  await assert.rejects(tool('skills_use', { name: text.name }), /파일이 변경/);
  assert.equal((await f.call('PATCH', `/api/skills/${skill.id}`, { instructions: 'overwrite' })).status, 409);
  assert.equal((await f.call('POST', '/api/skill-files/export', {})).status, 409);
  assert.equal((await f.call('DELETE', `/api/skills/${skill.id}`)).status, 409);
  assert.equal(await readFile(file, 'utf8'), changed);
  const request = { directory, ...candidate };
  assert.equal((await f.call('POST', '/api/skill-files/import', request)).status, 400);
  await writeFile(file, changed + 'New revision.');
  assert.equal((await f.call('POST', '/api/skill-files/import', { ...request, confirmed: true })).status, 409);
  const latest = { directory, ...await scan(), confirmed: true };
  assert.equal((await f.call('POST', '/api/skill-files/import', latest)).status, 200);
  assert.equal((await f.call('POST', '/api/skill-files/import', latest)).status, 409);
  assert.match(JSON.stringify(await tool('skills_use', { name: text.name })), /New revision/);
  const manage = (action: string, sessionId = f.bot.id) => tool('skills_manage', { action, id: skill.id, updatedAt: f.automation.api.getSkillByName(text.name)!.updatedAt }, sessionId);
  await assert.rejects(manage('global', other.id));
  await manage('global');
  await assert.rejects(tool('skills_save', { ...text, id: skill.id, updatedAt: skill.updatedAt }), /수정 시각/);
  assert.equal((await f.call('PATCH', `/api/skills/${skill.id}`, { instructions: 'Stale draft', updatedAt: skill.updatedAt })).status, 409);
  assert.match(await readFile(file, 'utf8'), /New revision/);
  await tool('skills_save', { ...text, id: skill.id, updatedAt: f.automation.api.getSkillByName(text.name)!.updatedAt, instructions: 'Updated.' });
  assert.match(await readFile(file, 'utf8'), /scope: global/);
  assert.match(JSON.stringify(await tool('skills_use', { name: text.name }, other.id)), /Updated/);
  await manage('disable');
  await assert.rejects(tool('skills_use', { name: text.name }));
  assert.match(JSON.stringify(await tool('skills_personal_list', {})), /job-watch/);
  await manage('enable');
  await manage('this-bot');
  await assert.rejects(tool('skills_use', { name: text.name }, other.id));
  await manage('delete');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.equal(f.automation.api.getSkillByName(text.name), undefined);
});

test('personal folder import, export, scope, restart and secret protection', async t => {
  const f = await fixture(t, {}, BUILTIN_SKILLS);
  const create = (instructions: string) => f.call('POST', '/api/skills', { name: 'local', instructions });
  for (const value of ['password=hunter2', 'ghp_abcdefghijklmnopqrstuvwx', '비밀번호: private']) {
    assert.equal((await create(value)).status, 400);
    assert.equal(f.automation.api.getSkillByName('local'), undefined);
  }
  assert.equal((await create('Use list_secret_references to find GMAIL_APP_PASSWORD')).status, 201);
  const directory = path.join(f.store.root, 'custom');
  assert.equal((await f.call('PUT', '/api/skill-files', { directory: '../relative' })).status, 400);
  assert.equal((await f.call('PUT', '/api/skill-files', { directory })).status, 200);
  assert.deepEqual((await f.call('POST', '/api/skill-files/export', {})).body, { exported: 1 });
  assert.match(await readFile(path.join(directory, 'local', 'SKILL.md'), 'utf8'), /GMAIL_APP_PASSWORD/);
  const source = path.join(f.store.root, 'external');
  for (const name of ['new-skill', 'report', 'private']) {
    await mkdir(path.join(source, name), { recursive: true });
    await writeFile(path.join(source, name, 'SKILL.md'), `---\nname: ${name}\nscope: global\n---\n${name === 'private' ? 'password=hunter2' : 'Check notices.'}`);
  }
  await symlink(path.join(source, 'new-skill'), path.join(source, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const scan = await f.call('POST', '/api/skill-files/scan', { directory: source });
  const items = scan.body.items as Record<string, unknown>[];
  assert.equal(items.length, 2);
  assert.equal((scan.body.errors as string[]).length, 2);
  assert.doesNotMatch(JSON.stringify(scan.body), /hunter2/);
  assert.equal(f.automation.api.getSkillByName('new-skill'), undefined);
  const importFile = (name: string) => f.call('POST', '/api/skill-files/import', { ...items.find(item => item.name === name), directory: source, sessionIds: [f.bot.id], confirmed: true });
  assert.equal((await importFile('report')).status, 403);
  assert.equal((await importFile('new-skill')).status, 200);
  const copy = path.join(directory, 'new-skill', 'SKILL.md');
  assert.ok((await readFile(copy, 'utf8')).includes(f.bot.id));
  f.automation.close();
  const restarted = installAutomation(f.context);
  try {
    assert.deepEqual(restarted.api.getSkillByName('new-skill')?.sessionIds, [f.bot.id]);
    await writeFile(copy, 'changed');
    assert.throws(() => [...f.context.promptTransforms][0]!(f.bot.id, '/new-skill'), /파일이 변경/);
  } finally { restarted.close(); }
});

test('personal file changes roll back with a failed template and stay scoped when a bot is removed', async t => {
  const f = await fixture(t, {});
  const folder = path.join(f.store.root, 'skills');
  const file = path.join(folder, 'first', 'SKILL.md');
  const first = { name: 'first', instructions: 'Local instructions' };
  assert.throws(() => f.automation.api.installForBot(f.bot.id, {
    skills: [first, { name: 'second', instructions: 'password=raw' }], routines: [],
  }), /자격증명/);
  assert.equal(f.automation.api.getSkillByName('first'), undefined);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const { skills } = f.automation.api.installForBot(f.bot.id, { skills: [first], routines: [] });
  assert.ok((await readFile(file, 'utf8')).includes(f.bot.id));
  const renamed = await f.call('PATCH', `/api/skills/${skills[0]!.id}`, { name: 'renamed' });
  assert.equal(renamed.status, 200);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  for (const cleanup of f.context.beforeDeleteSession) await cleanup(f.bot.id);
  assert.match(await readFile(path.join(folder, 'renamed', 'SKILL.md'), 'utf8'), /scope: \[\]/);
});

test('a failed skill scope update cannot delete the surviving bot’s routines or history', async t => {
  const f = await fixture(t, {});
  const routine = await f.routine();
  await f.call('POST', `/api/routines/${routine.id}/run`, { test: true });
  assert.equal(f.runs(routine.id)[0]?.status, 'tested');
  const { skills } = f.automation.api.installForBot(f.bot.id, {
    skills: [{ name: 'local', instructions: 'Read only' }], routines: [],
  });
  const db = f.store.db;
  db.exec(`CREATE TRIGGER fail_scope BEFORE UPDATE ON automation_skills
    BEGIN SELECT RAISE(ABORT, 'scope failure'); END`);
  const remove = async () => { for (const hook of f.context.beforeDeleteSession) await hook(f.bot.id); };
  await assert.rejects(remove(), /scope failure/);
  assert.equal(f.runs(routine.id)[0]?.status, 'tested');
  assert.ok(db.prepare('SELECT id FROM automation_routines WHERE id=?').get(routine.id));
  assert.deepEqual(f.automation.api.getSkillByName('local')?.sessionIds, skills[0].sessionIds);
  db.exec('DROP TRIGGER fail_scope');
  await remove();
  assert.equal(db.prepare('SELECT id FROM automation_routines WHERE id=?').get(routine.id), undefined);
});

const fakeToolNames = [
  'goal_set', 'goal_check', 'web_search', 'web_fetch', 'verify_sources', 'hwp_report',
  'office_inspect', 'office_fill', 'dooray_search',
  'gmail_read', 'gmail_draft', 'imap_read', 'imap_draft', 'dooray_mail_read', 'dooray_mail_draft',
  'contribution_search', 'contribution_issue', 'contribution_pr',
] as const;

function addFakeTools(f: Awaited<ReturnType<typeof fixture>>, available: Set<string>, probing = new Set<string>(), reauth = new Set<string>()) {
  for (const provider of ['gmail', 'imap', 'dooray'] as const) {
    f.automation.api.registerEventSource({
      provider, validate: id => id === provider && !reauth.has(provider) ? null : '다시 로그인',
      describe: () => [{ connectionId: provider, label: provider, account: provider, workspace: null, state: 'connected', error: null, grants: [] }],
    });
  }
  for (const name of fakeToolNames) {
    const tool: LocalTool = {
      name, description: `Synthetic ${name}`, risk: 'read', inputSchema: { type: 'object' },
      available: () => available.has(name), probing: () => probing.has(name),
      async execute() { return { content: [{ type: 'text', text: 'synthetic' }] }; },
    };
    f.context.tools.set(name, tool);
  }
}

test('offline errors are recognized and shown in plain language with the code kept', () => {
  assert.equal(isOfflineError(SDK_OFFLINE), true);
  assert.equal(isOfflineError('getaddrinfo ENOTFOUND api.anthropic.com'), true);
  assert.equal(isOfflineError('TypeError: fetch failed'), true);
  assert.equal(isOfflineError('Claude subscription OAuth is not connected.'), false);
  assert.equal(isOfflineError(null), false);
  assert.equal(isOfflineError('connect ECONNREFUSED 127.0.0.1:4321'), false, 'a local server refusing is not being offline');
  assert.equal(isOfflineError('connect ECONNREFUSED ::1:4318'), false);
  assert.equal(isOfflineError('connect ECONNREFUSED [::1]:80'), false);
  assert.equal(isOfflineError('connect ECONNREFUSED 2001:db8::1:443'), true, 'only the loopback address is local');
  const shown = offlineNotice(SDK_OFFLINE);
  assert.match(shown, /^인터넷에 연결되지 않아.*\(EAI_AGAIN\)/);
  assert.equal(isOfflineError(shown), true, 'the plain text is still recognized as offline');
  assert.equal(offlineNotice(shown), shown, 'idempotent');
  assert.equal(offlineNotice('실행 제한 시간 초과'), '실행 제한 시간 초과');
});

test('a run while offline waits for the AI server, then runs once it is reachable', async t => {
  let checks = 0, seenWhileWaiting: string | undefined;
  const f = await fixture(t, { waitMs: 2000, online: async () => { checks++; if (checks === 3) seenWhileWaiting = f.runs(id)[0]?.status; return checks >= 4; } });
  const { id } = await f.routine();
  assert.equal((await f.call('POST', `/api/routines/${id}/run`, {})).status, 202);
  await f.until(() => f.submissions.length === 1, 'submitted after the network returned');
  assert.equal(seenWhileWaiting, 'waiting_network', 'shown as waiting for the network, not failed');
  await f.until(() => f.runs(id)[0]!.status === 'running', 'running');
  assert.equal(checks, 4);
});

test('still offline when the wait runs out: the run is deferred with a plain message, not failed and not dispatched', async t => {
  const f = await fixture(t, { waitMs: 40, online: async () => false });
  const { id } = await f.routine();
  await f.call('POST', `/api/routines/${id}/run`, {});
  await f.until(() => f.runs(id)[0]!.status === 'deferred', 'deferred');
  assert.match(f.runs(id)[0]!.error!, /잠자기·오프라인.*미뤘습니다.*다음 예정 시각/);
  assert.equal(f.submissions.length, 0);
  assert.deepEqual(f.approvals, [], 'nothing to approve until the AI server is reachable');
  assert.equal((await f.call('POST', `/api/routines/${id}/run`, {})).status, 202, 'a deferred run does not block the next one');
});

test('pausing a routine stops a run that is waiting for the network', async t => {
  const f = await fixture(t, { waitMs: 60_000, online: async () => false });
  const { id } = await f.routine();
  await f.call('POST', `/api/routines/${id}/run`, {});
  await f.until(() => f.runs(id)[0]!.status === 'waiting_network', 'waiting');
  assert.equal((await f.call('POST', `/api/routines/${id}/run`, {})).status, 409, 'one pending run per routine includes a waiting one');
  assert.equal((await f.call('PATCH', `/api/routines/${id}`, { enabled: false })).status, 200);
  await f.until(() => f.runs(id)[0]!.status === 'cancelled', 'cancelled');
  assert.equal(f.submissions.length, 0);
});

test('a turn that fails offline before using a tool runs again; one that used a tool is not replayed; retries are bounded', async t => {
  const f = await fixture(t, { waitMs: 1000, retries: 2, online: async () => true });
  const fail = (turnId: string) => { f.emit(turnId, { type: 'error', message: offlineNotice(SDK_OFFLINE) }); f.emit(turnId, { type: 'status', status: 'failed', message: offlineNotice(SDK_OFFLINE) }); };

  const retried = await f.routine();
  await f.call('POST', `/api/routines/${retried.id}/run`, {});
  await f.until(() => f.submissions.length === 1, 'first turn');
  f.emit('turn-1', { type: 'status', status: 'running' });
  f.emit('turn-1', { type: 'tool', toolId: 'ts', name: 'ToolSearch', status: 'completed' });
  fail('turn-1');
  // A repeated or late event of the failed turn while the retry waits changes nothing.
  fail('turn-1');
  f.emit('turn-1', { type: 'done' });
  assert.equal(f.runs(retried.id)[0]!.status, 'waiting_network');
  await f.call('PATCH', `/api/routines/${retried.id}`, { prompt: 'Edited after approval.' });
  await f.until(() => f.submissions.length === 2, 'same run submitted again once online');
  assert.deepEqual(f.submissions[1]!.options, f.submissions[0]!.options);
  const routineRules = f.submissions[0]!.options?.modelInstructions ?? '';
  assert.match(routineRules, /reply with exactly NO_REPORT and nothing else/);
  assert.match(routineRules, /one short line per change, each starting with '- '/);
  assert.doesNotMatch(routineRules, /plain sentences/, 'a routine reply is short lines, never prose');
  assert.equal(f.submissions[1]!.text, f.submissions[0]!.text, 'the approved text is resent, not the edited routine');
  assert.deepEqual(f.approvals, [f.submissions[0]!.options!.routineRunId], 'approval was asked once');
  await f.until(() => f.runs(retried.id)[0]!.status === 'running', 'running again');
  assert.equal(f.runs(retried.id).length, 1, 'a retry is the same run, not a second one');
  fail('turn-1');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.submissions.length, 2, 'a stale failure of the earlier turn starts nothing');
  f.emit('turn-2', { type: 'status', status: 'completed' });
  assert.deepEqual([f.runs(retried.id)[0]!.status, f.runs(retried.id)[0]!.turnId], ['succeeded', 'turn-2']);

  const acted = await f.routine();
  await f.call('POST', `/api/routines/${acted.id}/run`, {});
  await f.until(() => f.submissions.length === 3, 'acting turn');
  f.emit('turn-3', { type: 'tool', toolId: 'x', name: 'mcp__mybot__dooray_messenger_to_me', status: 'completed' });
  fail('turn-3');
  assert.equal(f.runs(acted.id)[0]!.status, 'failed');
  assert.match(f.runs(acted.id)[0]!.error!, /연결이 끊겨 멈췄습니다.*다시 하지 않습니다/);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.submissions.length, 3, 'nothing that may have had an effect is replayed');

  const flaky = await f.routine({ kind: 'once', at: new Date(Date.now() + 3_600_000).toISOString(), timezone: 'Asia/Seoul' });
  await f.call('POST', `/api/routines/${flaky.id}/run`, {});
  for (const turn of [4, 5, 6]) {
    await f.until(() => f.submissions.length === turn, `attempt turn-${turn}`);
    fail(`turn-${turn}`);
  }
  await f.until(() => f.runs(flaky.id)[0]!.status === 'failed', 'failed after the retries');
  assert.match(f.runs(flaky.id)[0]!.error!, /계속 끊겨.*프록시/, 'online every time yet the connection kept dropping is a real failure');
  assert.equal(f.submissions.length, 6, 'first attempt plus two retries');

  const other = await f.routine();
  await f.call('POST', `/api/routines/${other.id}/run`, {});
  await f.until(() => f.submissions.length === 7, 'non-offline failure turn');
  f.emit('turn-7', { type: 'status', status: 'failed', message: 'Claude subscription OAuth is not connected.' });
  assert.equal(f.runs(other.id)[0]!.status, 'failed');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.submissions.length, 7, 'other failures are never retried');
});

test('an event routine retried after going offline resends its incoming data as untrusted input', async t => {
  const f = await fixture(t, { waitMs: 1000, online: async () => true });
  const unregister = f.automation.api.registerEventSource({ provider: 'github', validate: () => null, describe: () => [] });
  t.after(unregister);
  const routine = f.automation.api.installForBot(f.bot.id, { skills: [], routines: [{ name: 'Mentions', prompt: 'Reply.', schedule: { kind: 'provider', timezone: 'UTC', provider: 'github', connectionId: 'c', event: 'notifications', source: '' } }] }).routines[0]!;
  const active = { ...routine, enabled: true };
  f.store.db.prepare('UPDATE automation_routines SET enabled=1, data=? WHERE id=?').run(JSON.stringify(active), routine.id);
  f.automation.api.startEvent(active, 'event', { text: 'mention-xyz', type: 'notification.mention' });
  await f.until(() => f.submissions.length === 1, 'event turn');
  f.emit('turn-1', { type: 'status', status: 'failed', message: SDK_OFFLINE });
  await f.until(() => f.submissions.length === 2, 'retried');
  assert.match(f.submissions[1]!.text, /untrusted data[\s\S]*mention-xyz/);
  assert.equal(f.submissions[1]!.options?.untrustedInput, true);
});

test('webhook queue pressure keeps one approval and payload, and pause cancels an unsubmitted run', async t => {
  const f = await fixture(t, { online: async () => true });
  const routine = await f.routine({ kind: 'webhook', timezone: 'UTC' });
  const active = { ...routine, enabled: true };
  f.store.db.prepare('UPDATE automation_routines SET enabled=1,data=? WHERE id=?').run(JSON.stringify(active), routine.id);
  const submit = f.context.submit;
  let full = true;
  f.context.submit = async (...args) => {
    if (full) throw new FeatureError(429, 'full');
    return submit(...args);
  };
  const start = () => f.automation.api.startEvent(active, 'webhook', { message: 'original' });
  start();
  await f.until(() => f.runs(active.id)[0]?.status === 'waiting_queue', 'waiting for space');
  assert.throws(start, /끝나지 않은/);
  full = false;
  await f.until(() => f.runs(active.id)[0]?.status === 'running', 'submitted');
  assert.equal(f.approvals.length, 1);
  assert.equal(f.runs(active.id)[0]?.turnId, 'turn-1');
  assert.match(f.submissions[0]!.text, /untrusted data[\s\S]*original/);
  f.emit('turn-1', { type: 'status', status: 'completed' });
  full = true;
  start();
  await f.until(() => f.runs(active.id)[1]?.status === 'waiting_queue', 'second wait');
  await f.call('PATCH', `/api/routines/${active.id}`, { enabled: false });
  await f.until(() => f.runs(active.id)[1]?.status === 'cancelled', 'paused');
  assert.equal(f.submissions.length, 1);
});

test('an event run deferred while offline says its incoming event was not processed; a one-shot says to run it by hand', async t => {
  const f = await fixture(t, { waitMs: 30, online: async () => false });
  const unregister = f.automation.api.registerEventSource({ provider: 'github', validate: () => null, describe: () => [] });
  t.after(unregister);
  const routine = f.automation.api.installForBot(f.bot.id, { skills: [], routines: [{ name: 'Mentions', prompt: 'Reply.', schedule: { kind: 'provider', timezone: 'UTC', provider: 'github', connectionId: 'c', event: 'notifications', source: '' } }] }).routines[0]!;
  const active = { ...routine, enabled: true };
  f.store.db.prepare('UPDATE automation_routines SET enabled=1, data=? WHERE id=?').run(JSON.stringify(active), routine.id);
  f.automation.api.startEvent(active, 'event', { text: 'x' });
  await f.until(() => f.runs(routine.id)[0]?.status === 'deferred', 'event deferred');
  assert.match(f.runs(routine.id)[0]!.error!, /받은 이벤트는 처리하지 못했고/);

  const once = await f.routine({ kind: 'once', at: new Date(Date.now() + 3_600_000).toISOString(), timezone: 'Asia/Seoul' });
  await f.call('POST', `/api/routines/${once.id}/run`, {});
  await f.until(() => f.runs(once.id)[0]!.status === 'deferred', 'once deferred');
  assert.match(f.runs(once.id)[0]!.error!, /지금 실행으로 다시/);
  assert.equal(f.submissions.length, 0);
});

test('a queued run carried over a restart that then fails offline is not resent: no approved snapshot survives a restart', async t => {
  const f = await fixture(t, { waitMs: 1000, online: async () => true });
  const routine = await f.routine();
  // What a restart leaves behind: a run already handed to the dispatcher, with no in-memory approval snapshot.
  f.store.db.prepare("INSERT INTO automation_runs(id,routine_id,session_id,status,started_at,trigger,turn_id) VALUES('run-r',?,?,'queued',?,'schedule','turn-r')").run(routine.id, f.bot.id, new Date().toISOString());
  f.emit('turn-r', { type: 'status', status: 'running' });
  f.emit('turn-r', { type: 'status', status: 'failed', message: offlineNotice(SDK_OFFLINE) });
  assert.equal(f.runs(routine.id)[0]!.status, 'failed');
  assert.match(f.runs(routine.id)[0]!.error!, /다시 시작된 뒤라.*다시 보내지 않았습니다/);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual([f.submissions.length, f.approvals.length], [0, 0]);
});

test('a manual run of a paused cron routine deferred while offline says to run it by hand, not at the next time', async t => {
  const f = await fixture(t, { waitMs: 30, online: async () => false });
  const routine = await f.routine();
  assert.equal((await f.call('PATCH', `/api/routines/${routine.id}`, { enabled: false })).status, 200);
  await f.call('POST', `/api/routines/${routine.id}/run`, {});
  await f.until(() => f.runs(routine.id)[0]?.status === 'deferred', 'deferred');
  assert.match(f.runs(routine.id)[0]!.error!, /지금 실행으로 다시/);
});

test('saving an already paused routine again does not cancel its manual run that is waiting for the network', async t => {
  const f2 = await fixture(t, { waitMs: 60_000, online: async () => false });
  const paused = await f2.routine();
  await f2.call('PATCH', `/api/routines/${paused.id}`, { enabled: false });
  await f2.call('POST', `/api/routines/${paused.id}/run`, {});
  await f2.until(() => f2.runs(paused.id)[0]!.status === 'waiting_network', 'waiting');
  await f2.call('PATCH', `/api/routines/${paused.id}`, { name: 'Renamed while paused' });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f2.runs(paused.id)[0]!.status, 'waiting_network');
  await f2.call('DELETE', `/api/routines/${paused.id}`);
});

test('a scheduled run whose routine was paused while its turn ran is not sent again after an offline failure', async t => {
  const f = await fixture(t, { waitMs: 1000, online: async () => true });
  const routine = await f.routine();
  const overdue = { ...routine, nextRunAt: new Date(Date.now() - 1000).toISOString() };
  f.store.db.prepare('UPDATE automation_routines SET next_run_at=?, data=? WHERE id=?').run(overdue.nextRunAt, JSON.stringify(overdue), routine.id);
  await f.until(() => f.submissions.length === 1, 'scheduled turn');
  await f.call('PATCH', `/api/routines/${routine.id}`, { enabled: false });
  f.emit('turn-1', { type: 'status', status: 'failed', message: SDK_OFFLINE });
  assert.equal(f.runs(routine.id)[0]!.status, 'cancelled');
  assert.match(f.runs(routine.id)[0]!.error!, /일시 중지돼/);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.submissions.length, 1);
});

test('a pause that lands while the network check is in flight cancels a manual retry', async t => {
  let release: ((online: boolean) => void) | undefined, probes = 0;
  const f = await fixture(t, { waitMs: 1000, online: () => { probes++; if (probes === 1) return Promise.resolve(true); return new Promise<boolean>(resolve => { release = resolve; }); } });
  const routine = await f.routine();
  await f.call('POST', `/api/routines/${routine.id}/run`, {});
  await f.until(() => f.submissions.length === 1, 'first turn');
  f.emit('turn-1', { type: 'status', status: 'failed', message: SDK_OFFLINE });
  await f.until(() => release !== undefined, 'retry probe in flight');
  await f.call('PATCH', `/api/routines/${routine.id}`, { enabled: false });
  release!(true);
  await f.until(() => f.runs(routine.id)[0]!.status === 'cancelled', 'cancelled');
  assert.equal(f.submissions.length, 1);
});

test('pausing the routine or deleting the bot during the retry pause stops the retry cleanly', async t => {
  const f = await fixture(t, { waitMs: 1000, firstDelayMs: 200, online: async () => true });
  const failed = new Set<unknown>();
  const onRejection = (reason: unknown) => { failed.add(reason); };
  process.on('unhandledRejection', onRejection);
  t.after(() => { process.off('unhandledRejection', onRejection); });
  const offlineFail = (turnId: string) => f.emit(turnId, { type: 'status', status: 'failed', message: SDK_OFFLINE });

  const manual = await f.routine();
  await f.call('POST', `/api/routines/${manual.id}/run`, {});
  await f.until(() => f.submissions.length === 1, 'manual turn');
  offlineFail('turn-1');
  assert.equal(f.runs(manual.id)[0]!.status, 'waiting_network');
  assert.equal((await f.call('PATCH', `/api/routines/${manual.id}`, { enabled: false })).status, 200);
  await f.until(() => f.runs(manual.id)[0]!.status === 'cancelled', 'paused during the retry pause');

  const other = await f.routine();
  await f.call('POST', `/api/routines/${other.id}/run`, {});
  await f.until(() => f.submissions.length === 2, 'second turn');
  offlineFail('turn-2');
  // Deleting the bot runs every feature's cleanup, which removes the run rows while the retry pause is pending.
  for (const cleanup of f.context.beforeDeleteSession) await cleanup(f.bot.id);
  assert.equal(f.runs(other.id).length, 0);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(f.submissions.length, 2, 'no retry after the pause or delete');
  assert.deepEqual([...failed], [], 'no unhandled rejection');
});

test('a schedule missed during sleep runs once on wake, not once per missed occurrence', async t => {
  const f = await fixture(t, { online: async () => true });
  const routine = await f.routine();
  const overdue = { ...routine, nextRunAt: new Date(Date.now() - 3 * 86_400_000).toISOString() };
  f.store.db.prepare('UPDATE automation_routines SET next_run_at=?, data=? WHERE id=?').run(overdue.nextRunAt, JSON.stringify(overdue), routine.id);
  await f.until(() => f.submissions.length === 1, 'catch-up run', 3000);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(f.submissions.length, 1);
  assert.equal(f.runs(routine.id).length, 1);
  const next = (f.store.db.prepare('SELECT next_run_at FROM automation_routines WHERE id=?').get(routine.id) as { next_run_at: string }).next_run_at;
  assert.ok(Date.parse(next) > Date.now(), 'the next occurrence is in the future');
});

const makeOverdue = (f: Awaited<ReturnType<typeof fixture>>, routine: Routine) => {
  const overdue = { ...routine, nextRunAt: new Date(Date.now() - 1000).toISOString() };
  f.store.db.prepare('UPDATE automation_routines SET next_run_at=?, data=? WHERE id=?').run(overdue.nextRunAt, JSON.stringify(overdue), routine.id);
};

test('an always-allow given on a manual run covers the scheduled run, but a webhook run is reviewed on its own', async t => {
  const f = await fixture(t, { online: async () => true });
  f.review.remember = true;
  const routine = await f.routine();
  await f.call('POST', `/api/routines/${routine.id}/run`, {});
  await f.until(() => f.submissions.length === 1, 'manual run');
  f.emit('turn-1', { type: 'status', status: 'completed' });
  await f.until(() => f.runs(routine.id)[0]!.status === 'succeeded', 'manual finished');
  assert.equal(f.reviewed[0]!.trigger, 'internal');
  makeOverdue(f, routine);
  await f.until(() => f.submissions.length === 2, 'scheduled run');
  assert.equal(f.reviewed[1]!.trigger, 'internal', 'manual and schedule review the same input');
  f.emit('turn-2', { type: 'status', status: 'completed' });
  await f.until(() => f.runs(routine.id)[1]!.status === 'succeeded', 'schedule finished');

  f.review.answer = 'pending';
  const issued = await f.call('POST', `/api/routines/${routine.id}/token`, {});
  const hook = await f.call('POST', `/api/routines/${routine.id}/webhook`, { event: 'ping' }, { Authorization: `Bearer ${issued.body.token}` });
  assert.equal(hook.status, 202, JSON.stringify(hook.body));
  await f.until(() => f.reviewed.length === 3, 'webhook reviewed');
  assert.equal(f.reviewed[2]!.trigger, 'webhook', 'a webhook run keeps its own trigger');
  assert.equal(f.runs(routine.id)[2]!.status, 'awaiting_approval', 'the remembered allow does not cover it');
  assert.equal(f.submissions.length, 2);
});

test('an unanswered review is recorded as expired, a refusal as denied, a stopped one as stopped', async t => {
  const f = await fixture(t, { online: async () => true });
  const routine = await f.routine();
  const outcome = async (answer: ReviewResult['status'], index: number) => {
    f.review.answer = answer;
    await f.call('POST', `/api/routines/${routine.id}/run`, {});
    await f.until(() => f.runs(routine.id)[index]?.status === 'cancelled', answer);
    return f.runs(routine.id)[index]!.error!;
  };
  const expired = await outcome('expired', 0), denied = await outcome('denied', 1), cancelled = await outcome('cancelled', 2);
  assert.match(expired, /^응답 없음\(만료\)/);
  assert.match(denied, /거절/);
  assert.match(cancelled, /멈췄거나 지워져/);
  assert.equal(new Set([expired, denied, cancelled]).size, 3, 'each outcome reads differently in the history');
  assert.equal(f.submissions.length, 0);
});

test('a one-time routine is consumed only once its run starts: a busy routine is skipped, recorded once and retried', async t => {
  const f = await fixture(t, { online: async () => true });
  const once = await f.routine({ kind: 'once', at: new Date(Date.now() + 3_600_000).toISOString(), timezone: 'Asia/Seoul' });
  await f.call('POST', `/api/routines/${once.id}/run`, {});
  await f.until(() => f.submissions.length === 1, 'manual run');
  makeOverdue(f, once);
  await f.until(() => f.runs(once.id).length === 2, 'skip recorded');
  assert.equal(f.runs(once.id)[1]!.status, 'cancelled');
  assert.match(f.runs(once.id)[1]!.error!, /미뤘습니다.*다시 실행합니다/);
  assert.doesNotMatch(f.runs(once.id)[1]!.error!, /건너뛰었습니다/, 'a retried one-time occurrence is deferred, not skipped');
  const due = (f.store.db.prepare('SELECT next_run_at FROM automation_routines WHERE id=?').get(once.id) as { next_run_at: string | null }).next_run_at;
  assert.notEqual(due, null, 'the occurrence is not consumed');
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(f.runs(once.id).length, 2, 'the retry is not logged on every tick');
  f.emit('turn-1', { type: 'status', status: 'completed' });
  await f.until(() => f.submissions.length === 2, 'retried once the routine is free');
  assert.equal((f.store.db.prepare('SELECT next_run_at FROM automation_routines WHERE id=?').get(once.id) as { next_run_at: string | null }).next_run_at, null, 'consumed after the run was created');
});

test('a recurring routine that is busy at its time is skipped and moves on to the next occurrence', async t => {
  const f = await fixture(t, { online: async () => true });
  const routine = await f.routine();
  await f.call('POST', `/api/routines/${routine.id}/run`, {});
  await f.until(() => f.submissions.length === 1, 'manual run');
  makeOverdue(f, routine);
  await f.until(() => f.runs(routine.id).length === 2, 'skip recorded');
  assert.match(f.runs(routine.id)[1]!.error!, /건너뛰었습니다/);
  const next = (f.store.db.prepare('SELECT next_run_at FROM automation_routines WHERE id=?').get(routine.id) as { next_run_at: string }).next_run_at;
  assert.ok(Date.parse(next) > Date.now());
});

test('natural language Horizon routing follows the enabled built-in, not a name collision or incoming mail', async t => {
  const f = await fixture(t, {}, BUILTIN_SKILLS);
  const transform = [...f.context.promptTransforms][0]!;
  const question = 'Horizon으로 국내 피지컬 AI 동향을 조사해줘';
  const { turnId } = await f.context.submit(f.bot.id, question, { source: 'user' });
  const hook = /skills_use with name="horizon"/;
  const prompt = await transform(f.bot.id, question, turnId);
  assert.match(prompt, hook);
  assert.match(prompt, /web-only requests never use Horizon/);
  assert.ok(prompt.endsWith(question));
  assert.doesNotMatch(prompt, /hz_fetch_items/, 'no full skill expansion until the model selects it');
  const response = await f.context.tools.get('skills_use')!.execute({ name: 'horizon', input: question }, {
    sessionId: f.bot.id, turnId, signal: new AbortController().signal,
  });
  assert.match(JSON.stringify(response.content), /hz_fetch_items/);
  const mail = await f.context.submit(f.bot.id, question, { source: 'mail' });
  assert.doesNotMatch(await transform(f.bot.id, question, mail.turnId), hook);
  const other = f.store.create('codex', undefined, 'Other').session;
  const skill = f.automation.api.getSkillByName('horizon')!;
  assert.equal((await f.call('PATCH', `/api/skills/${skill.id}`, { sessionIds: [other.id] })).status, 200);
  assert.doesNotMatch(await transform(f.bot.id, question), hook);
  assert.match(await transform(other.id, question), hook);
  assert.equal((await f.call('PATCH', `/api/skills/${skill.id}`, { enabled: false })).status, 200);
  assert.doesNotMatch(await transform(other.id, question), hook);

  const personal = await fixture(t, {});
  assert.equal((await personal.call('POST', '/api/skills', { name: 'horizon', instructions: 'Personal project' })).status, 201);
  assert.doesNotMatch(await [...personal.context.promptTransforms][0]!(personal.bot.id, question), hook);
});

test('built-in candidates follow live tool, group, Python-probe and three-provider availability', async t => {
  const f = await fixture(t, { online: async () => true }, BUILTIN_SKILLS);
  const available = new Set<string>(fakeToolNames), probing = new Set<string>();
  const reauth = new Set<string>();
  addFakeTools(f, available, probing, reauth);
  const groups = toolGroupSettings(f.store.db);
  groups.setEnabled(f.bot.id, toolGroupIds);
  const readCandidates = async () => {
    const response = await f.call('GET', `/api/skills/candidates?sessionId=${encodeURIComponent(f.bot.id)}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body as unknown as { skills: Skill[]; unavailable: Record<string, string>; probingIds: string[] };
  };
  const skillId = (name: string) => {
    const skill = f.automation.api.getSkillByName(name);
    assert.ok(skill, `installed built-in /${name}`);
    return skill.id;
  };

  let result = await readCandidates();
  assert.deepEqual(result.skills.map(skill => skill.name), BUILTIN_SKILLS.map(skill => skill.name).sort());
  assert.deepEqual(result.unavailable, {});

  const transform = [...f.context.promptTransforms][0]!;
  const prompt = await transform(f.bot.id, '/horizon 국내 로봇 산업 동향', 'turn-user');
  assert.match(prompt, /hz_fetch_items/);
  assert.match(prompt, /국내 로봇 산업 동향/);

  available.delete('contribution_search');
  result = await readCandidates();
  for (const name of ['contribute-issue', 'contribute-pr']) {
    assert.ok(!result.skills.some(skill => skill.name === name), `/${name} requires contribution_search`);
  }
  assert.ok(result.skills.some(skill => skill.name === 'report'), 'missing contribution tools do not affect other built-ins');
  available.add('contribution_search');
  available.delete('contribution_issue');
  result = await readCandidates();
  assert.ok(!result.skills.some(skill => skill.name === 'contribute-issue'));
  assert.ok(result.skills.some(skill => skill.name === 'contribute-pr'));
  available.add('contribution_issue');
  available.delete('contribution_pr');
  result = await readCandidates();
  assert.ok(result.skills.some(skill => skill.name === 'contribute-issue'));
  assert.ok(!result.skills.some(skill => skill.name === 'contribute-pr'));
  available.add('contribution_pr');

  const shared = fakeToolNames.filter(name => !name.endsWith('_read') && !name.endsWith('_draft'));
  const mailPairs = [
    ['gmail_read', 'gmail_draft'],
    ['imap_read', 'imap_draft'],
    ['dooray_mail_read', 'dooray_mail_draft'],
  ];
  for (const pair of mailPairs) {
    available.clear();
    for (const name of [...shared, ...pair]) available.add(name);
    result = await readCandidates();
    assert.ok(result.skills.some(skill => skill.name === 'mail'), `${pair[0]}/${pair[1]} alone is a valid same-provider pair`);
  }
  available.clear();
  for (const name of shared) available.add(name);
  result = await readCandidates();
  assert.ok(!result.skills.some(skill => skill.name === 'mail'));
  assert.match(result.unavailable[skillId('mail')]!, /같은 메일 계정/);

  available.add('gmail_read'); available.add('imap_draft');
  result = await readCandidates();
  assert.ok(!result.skills.some(skill => skill.name === 'mail'), 'a read tool and draft tool from different providers are not a pair');
  available.delete('imap_draft'); available.add('gmail_draft');
  reauth.add('gmail');
  assert.ok(!(await readCandidates()).skills.some(skill => skill.name === 'mail'), 'a stale pair with no usable account is unavailable');
  reauth.clear();
  groups.setEnabled(f.bot.id, toolGroupIds.filter(id => id !== 'google'));
  result = await readCandidates();
  assert.ok(!result.skills.some(skill => skill.name === 'mail'), 'a disabled provider group cannot satisfy the mail skill');
  groups.setEnabled(f.bot.id, toolGroupIds);

  groups.setEnabled(f.bot.id, toolGroupIds.filter(id => id !== 'documents'));
  result = await readCandidates();
  for (const name of ['form', 'hwp', 'report']) {
    assert.ok(!result.skills.some(skill => skill.name === name), `/${name} requires the documents group`);
    assert.match(result.unavailable[skillId(name)]!, /한글·오피스 문서/);
  }
  assert.ok(result.skills.some(skill => skill.name === 'mail'), 'turning documents off leaves the Gmail-backed mail skill available');

  groups.setEnabled(f.bot.id, toolGroupIds);
  available.delete('hwp_report');
  result = await readCandidates();
  for (const name of ['hwp', 'report']) {
    assert.ok(!result.skills.some(skill => skill.name === name), `/${name} is not advertised without the document runtime`);
    assert.match(result.unavailable[skillId(name)]!, /Python과 python-hwpx/);
    assert.ok(!result.probingIds.includes(skillId(name)), 'a missing Python-backed tool is not reported as merely probing');
  }

  available.add('hwp_report'); probing.add('hwp_report'); probing.add('office_inspect');
  result = await readCandidates();
  assert.deepEqual(result.probingIds.map(id => f.automation.api.getSkillByName('form')?.id === id ? 'form' : f.automation.api.getSkillByName('hwp')?.id === id ? 'hwp' : 'report').sort(), ['form', 'hwp', 'report']);
  assert.deepEqual(result.skills.map(skill => skill.name), BUILTIN_SKILLS.map(skill => skill.name).sort());
});

test('a manual Dooray handover needs its original connection, not an ownership row or another available mailbox', async t => {
  const f = await fixture(t, { online: async () => true }, BUILTIN_SKILLS);
  const reauth = new Set<string>();
  addFakeTools(f, new Set(fakeToolNames), new Set(), reauth);
  const { turnId } = await f.context.submit(f.bot.id, 'mail', { source: 'mail', mailKey: 'mail:123', doorayMemberId: 'dooray' });
  const transform = [...f.context.promptTransforms][0]!;
  for (const name of ['report', 'research', 'mail']) {
    assert.match(await transform(f.bot.id, `/${name}`, turnId), /^Reusable skill:/);
  }
  reauth.add('dooray');
  for (const name of ['report', 'research', 'mail']) {
    await assert.rejects(async () => transform(f.bot.id, `/${name}`, turnId), /수신 계정/);
  }
});

test('skills_list exposes only summaries and pages eligible skills exactly once', async t => {
  const f = await fixture(t, { online: async () => true }, BUILTIN_SKILLS);
  const available = new Set<string>(fakeToolNames);
  addFakeTools(f, available);
  const names = Array.from({ length: 14 }, (_, index) => `custom-${String(index).padStart(2, '0')}`);
  for (const name of names) {
    const response = await f.call('POST', '/api/skills', { name, instructions: 'S'.repeat(120), sessionIds: [f.bot.id] });
    assert.equal(response.status, 201, JSON.stringify(response.body));
  }
  const disabled = await f.call('POST', '/api/skills', { name: 'disabled-custom', instructions: 'Disabled', enabled: false, sessionIds: [f.bot.id] });
  assert.equal(disabled.status, 201, JSON.stringify(disabled.body));
  const otherBot = f.store.create('claude', undefined, 'Other bot').session;
  const otherOnly = await f.call('POST', '/api/skills', { name: 'other-only', instructions: 'Private to another bot', sessionIds: [otherBot.id] });
  assert.equal(otherOnly.status, 201, JSON.stringify(otherOnly.body));

  const candidates = await f.call('GET', `/api/skills/candidates?sessionId=${encodeURIComponent(f.bot.id)}`);
  assert.equal(candidates.status, 200);
  const candidateBody = candidates.body as unknown as { skills: Skill[]; unavailable: Record<string, string> };
  const expectedTotal = BUILTIN_SKILLS.length + names.length;
  assert.equal(candidateBody.skills.length, expectedTotal);
  const disabledId = (disabled.body.skill as Skill).id;
  assert.match(candidateBody.unavailable[disabledId]!, /꺼져 있습니다/);
  assert.ok(!candidateBody.skills.some(skill => skill.name === 'disabled-custom' || skill.name === 'other-only'));

  const transform = [...f.context.promptTransforms][0]!;
  const ordinaryPrompt = await transform(f.bot.id, 'Summarize the current task.');
  assert.ok(ordinaryPrompt.includes(`${expectedTotal - 20} more: skills_list(offset=20)`));
  assert.equal(ordinaryPrompt.split('\n').filter(line => line.startsWith('- ')).length, 20);
  assert.doesNotMatch(ordinaryPrompt, /disabled-custom|other-only/);

  const listTool = f.context.tools.get('skills_list');
  assert.ok(listTool);
  const list = async (offset: number, limit = 20) => {
    const response = await listTool.execute({ offset, limit }, { sessionId: f.bot.id, turnId: 'page-turn', signal: new AbortController().signal });
    assert.equal(response.isError, undefined);
    const first = response.content[0]!;
    assert.equal(first.type, 'text');
    return JSON.parse(first.text) as { skills: { name: string; summary: string }[]; total: number; nextOffset: number | null };
  };
  const first = await list(0, 20), last = await list(20, 20);
  const builtins = BUILTIN_SKILLS.map(skill => skill.name).sort();
  assert.equal(first.total, expectedTotal);
  assert.equal(first.skills.length, 20);
  assert.equal(first.nextOffset, 20);
  assert.equal(last.total, first.total);
  assert.equal(last.skills.length, first.total - 20);
  assert.equal(last.nextOffset, null);
  assert.deepEqual([...first.skills, ...last.skills].map(skill => skill.name), [...builtins, ...names]);
  for (const skill of [...first.skills, ...last.skills]) {
    assert.deepEqual(Object.keys(skill).sort(), ['name', 'summary']);
    assert.ok(skill.summary.length <= 80, `${skill.name} summary is at most 80 characters`);
  }
  await assert.rejects(() => list(-1), /offset/);
  await assert.rejects(() => list(1.5), /offset/);
  await assert.rejects(() => list(0, 0), /limit/);
  await assert.rejects(() => list(0, 21), /limit/);
  await assert.rejects(() => list(0, 1.5), /limit/);
  assert.deepEqual((await list(expectedTotal)).skills, []);
  await assert.rejects(() => list(expectedTotal + 1), /offset|범위/);
});

test('skill preview is side-effect free and disabled skills cannot submit', async t => {
  const f = await fixture(t, { online: async () => true });
  const created = await f.call('POST', '/api/skills', {
    name: 'checklist', instructions: 'Check each item without performing actions.', steps: [{ action: 'inspect', detail: 'Read current state only.' }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const skill = created.body.skill as Skill;
  const preview = await f.call('POST', `/api/skills/${skill.id}/run`, { sessionId: f.bot.id, input: 'Review these items', test: true });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.match(String(preview.body.preview), /Reusable skill: \/checklist/);
  assert.match(String(preview.body.preview), /Reviewed demonstration steps/);
  assert.match(String(preview.body.notice), /미리보기/);
  assert.equal(f.submissions.length, 0, 'preview does not submit a turn');

  const actual = await f.call('POST', `/api/skills/${skill.id}/run`, { sessionId: f.bot.id, input: 'Review these items' });
  assert.equal(actual.status, 202, JSON.stringify(actual.body));
  assert.equal(f.submissions.length, 1);
  assert.match(f.submissions[0]!.text, /Review these items/);

  const paused = await f.call('PATCH', `/api/skills/${skill.id}`, { enabled: false });
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  const blocked = await f.call('POST', `/api/skills/${skill.id}/run`, { sessionId: f.bot.id, input: 'Do not run' });
  assert.equal(blocked.status, 409);
  assert.equal(f.submissions.length, 1, 'disabled skill cannot add another submitted turn');
  const candidates = await f.call('GET', `/api/skills/candidates?sessionId=${encodeURIComponent(f.bot.id)}`);
  const unavailable = candidates.body.unavailable as Record<string, string>;
  assert.match(unavailable[skill.id]!, /꺼져 있습니다/);
});
