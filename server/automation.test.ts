import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import type { FeatureContext, ReviewResult, SubmitOptions } from './feature-context.js';
import type { SessionEvent } from '../shared/types.js';
import type { Routine, RoutineRun } from '../shared/automation.js';
import { installAutomation, type RoutineNetworkOptions } from './automation.js';
import { isOfflineError, offlineNotice } from './network.js';

const SDK_OFFLINE = "API Error: Can't reach the API server — check your internet or DNS (EAI_AGAIN)";

async function fixture(t: { after(callback: () => Promise<void> | void): void }, network: RoutineNetworkOptions) {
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
  const automation = installAutomation(context, { builtinSkills: [], network: { firstDelayMs: 5, maxDelayMs: 20, ...network } });
  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.status ?? 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    automation.close();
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
  const delivered = f.automation.api.deliverEvent(active, { key: 'k1', provider: 'github', type: 'notification.mention', sender: null, source: 'o/r', occurredAt: new Date().toISOString(), payload: { text: 'mention-xyz' } }, 'record');
  assert.equal(delivered, 'delivered');
  await f.until(() => f.submissions.length === 1, 'event turn');
  f.emit('turn-1', { type: 'status', status: 'failed', message: SDK_OFFLINE });
  await f.until(() => f.submissions.length === 2, 'retried');
  assert.match(f.submissions[1]!.text, /untrusted data[\s\S]*mention-xyz/);
  assert.equal(f.submissions[1]!.options?.untrustedInput, true);
});

test('an event run deferred while offline says its incoming event was not processed; a one-shot says to run it by hand', async t => {
  const f = await fixture(t, { waitMs: 30, online: async () => false });
  const unregister = f.automation.api.registerEventSource({ provider: 'github', validate: () => null, describe: () => [] });
  t.after(unregister);
  const routine = f.automation.api.installForBot(f.bot.id, { skills: [], routines: [{ name: 'Mentions', prompt: 'Reply.', schedule: { kind: 'provider', timezone: 'UTC', provider: 'github', connectionId: 'c', event: 'notifications', source: '' } }] }).routines[0]!;
  const active = { ...routine, enabled: true };
  f.store.db.prepare('UPDATE automation_routines SET enabled=1, data=? WHERE id=?').run(JSON.stringify(active), routine.id);
  f.automation.api.deliverEvent(active, { key: 'k1', provider: 'github', type: 'notification.mention', sender: null, source: 'o/r', occurredAt: new Date().toISOString(), payload: { text: 'x' } }, 'record');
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
