import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { TurnDispatcher, type QueuedJob } from './dispatcher.js';
import type { EventPayload, SessionEvent } from '../shared/types.js';
import { Store } from './store.js';
import type { RunningTurn } from './runtime.js';
import type { FeatureContext, LocalTool } from './feature-context.js';
import { installAutomation } from './automation.js';
import { installMessageRoute } from './messages.js';
import type { Skill } from '../shared/automation.js';

type Outcome = Awaited<RunningTurn['completion']>;
interface Execution { job: QueuedJob; prompt: string; signal: AbortSignal; emit(event: EventPayload): void; finish(result: Outcome): void }
async function fixture(t: TestContext, blocked: () => boolean = () => false) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-dispatcher-'));
  const store = new Store(root);
  const started: Execution[] = [];
  let waiting: ((execution: Execution) => void) | undefined;
  const options = {
    store,
    publish: store.append.bind(store),
    changed() {},
    transforms: new Set<(id: string, prompt: string, turnId?: string) => string | Promise<string>>(),
    blocked,
    unavailable: () => false,
    toolTitle: (name: string) => name === 'mcp__mybot__mcp_0123_abcd' ? 'GitHub · list_issues' : undefined,
    async execute(job: QueuedJob, prompt: string, emit: (event: EventPayload) => void, signal: AbortSignal): Promise<RunningTurn> {
      const result = Promise.withResolvers<Outcome>();
      const execution = { job, prompt, signal, emit, finish: result.resolve };
      if (waiting) { const receive = waiting; waiting = undefined; receive(execution); }
      else started.push(execution);
      return { completion: result.promise, async stop() { result.resolve({ success: false, cancelled: true }); } };
    },
  };
  let dispatcher = new TurnDispatcher(options);
  dispatcher.start();
  t.after(async () => { await dispatcher.close('test teardown'); store.close(); await rm(root, { recursive: true, force: true }); });
  return {
    store, options,
    get dispatcher() { return dispatcher; },
    create: () => store.create('claude').session.id,
    next: () => started.length ? Promise.resolve(started.shift()!) : new Promise<Execution>(resolve => { assert.equal(waiting, undefined); waiting = resolve; }),
    restart() { dispatcher = new TurnDispatcher(options); dispatcher.start(); },
  };
}

async function automationDispatcherFixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-dispatcher-skills-'));
  const store = new Store(root), app = express();
  app.use(express.json());
  const listeners = new Set<(sessionId: string, event: SessionEvent) => void>();
  let dispatcher: TurnDispatcher | undefined;
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (sessionId, turnId, event) => store.append(sessionId, turnId, event), changed() {},
    submission: turnId => dispatcher?.submission(turnId),
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    isReady: () => true,
    isBusy: sessionId => dispatcher?.isBusy(sessionId) ?? false,
    async submit(sessionId, text, options) {
      assert.ok(dispatcher);
      return dispatcher.submit(sessionId, text, options);
    },
    async approve() { return true; },
    async review(request) { return { status: 'allowed', input: request.input }; },
  };
  const automation = installAutomation(context);
  installMessageRoute(context);
  for (const name of ['office_inspect', 'office_fill']) {
    const tool: LocalTool = {
      name, description: `Synthetic ${name}`, risk: 'read', inputSchema: { type: 'object' }, available: () => true,
      async execute() { return { content: [{ type: 'text', text: 'synthetic' }] }; },
    };
    context.tools.set(name, tool);
  }
  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.status ?? 500).json({ error: error.message }); });

  const started: Execution[] = [];
  let waiting: ((execution: Execution) => void) | undefined;
  let blocked = false;
  let totalStarted = 0;
  const options = {
    store, publish: store.append.bind(store), changed() {}, transforms: context.promptTransforms,
    blocked: () => blocked, unavailable: () => false,
    async execute(job: QueuedJob, prompt: string, emit: (event: EventPayload) => void, signal: AbortSignal): Promise<RunningTurn> {
      totalStarted++;
      const result = Promise.withResolvers<Outcome>();
      const execution = { job, prompt, signal, emit, finish: result.resolve };
      if (waiting) { const receive = waiting; waiting = undefined; receive(execution); }
      else started.push(execution);
      return { completion: result.promise, async stop() { result.resolve({ success: false, cancelled: true }); } };
    },
  };
  dispatcher = new TurnDispatcher(options);
  dispatcher.start();
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    await dispatcher!.close('test teardown'); automation.close();
    const { promise, resolve } = Promise.withResolvers<void>(); server.close(() => resolve()); await promise;
    store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown) => {
    const response = await fetch(base + url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const until = async (check: () => boolean, label: string) => {
    const end = Date.now() + 3000;
    while (!check()) { if (Date.now() > end) assert.fail(`timed out: ${label}`); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  return {
    store, context, automation, dispatcher: dispatcher!,
    create: () => store.create('claude').session.id,
    call,
    next: () => started.length ? Promise.resolve(started.shift()!) : new Promise<Execution>(resolve => { assert.equal(waiting, undefined); waiting = resolve; }),
    startedCount: () => totalStarted,
    setBlocked(value: boolean) { blocked = value; },
    until,
  };
}

test('tool events are stored under their human-readable title, other names unchanged', { timeout: 5000 }, async t => {
  const f = await fixture(t); const id = f.create();
  const { turnId } = await f.dispatcher.submit(id, 'Use tools');
  const run = await f.next();
  run.emit({ type: 'tool', toolId: 't1', name: 'mcp__mybot__mcp_0123_abcd', status: 'running' });
  run.emit({ type: 'tool', toolId: 't2', name: 'Web search', status: 'completed' });
  run.finish({ success: true, cancelled: false });
  for (let attempt = 0; attempt < 50 && f.store.get(id)?.status !== 'completed'; attempt++) await nextTick();
  const names = f.store.events(id).filter(event => event.turnId === turnId && event.type === 'tool').map(event => event.type === 'tool' ? event.name : '');
  assert.deepEqual(names, ['GitHub · list_issues', 'Web search']);
});

test('a routine shows its name, and a quiet reply ends the turn quietly only when the run allows it', { timeout: 5000 }, async t => {
  const f = await fixture(t); const id = f.create();
  const settle = async (turnId: string) => { for (let attempt = 0; attempt < 50 && !f.store.events(id).some(event => event.turnId === turnId && event.type === 'status' && event.status === 'completed'); attempt++) await nextTick(); };
  const quietOf = (turnId: string) => { const event = f.store.events(id).find(item => item.turnId === turnId && item.type === 'status' && item.status === 'completed'); return event?.type === 'status' ? event.quiet : 'missing'; };
  const quiet = await f.dispatcher.submit(id, 'Long routine instructions', { source: 'routine', label: 'Reply watch', quietable: true });
  const user = f.store.events(id).find(event => event.turnId === quiet.turnId && event.type === 'user');
  assert.equal(user?.type === 'user' ? user.label : undefined, 'Reply watch');
  let run = await f.next();
  run.emit({ type: 'text', messageId: 'm', text: 'NO_', mode: 'delta' });
  run.emit({ type: 'text', messageId: 'm', text: 'REPORT\n', mode: 'delta' });
  run.finish({ success: true, cancelled: false });
  await settle(quiet.turnId);
  assert.equal(quietOf(quiet.turnId), true);

  const report = await f.dispatcher.submit(id, 'Long routine instructions', { source: 'routine', quietable: true });
  run = await f.next();
  run.emit({ type: 'text', messageId: 'r', text: 'NO_REPORT - but one reply arrived.', mode: 'delta' });
  run.finish({ success: true, cancelled: false });
  await settle(report.turnId);
  assert.equal(quietOf(report.turnId), undefined);

  const silent = await f.dispatcher.submit(id, 'Long routine instructions', { source: 'routine', quietable: true });
  run = await f.next();
  run.emit({ type: 'tool', toolId: 't', name: 'Web search', status: 'completed' });
  run.finish({ success: true, cancelled: false });
  await settle(silent.turnId);
  assert.equal(quietOf(silent.turnId), true);

  const typed = await f.dispatcher.submit(id, 'Say NO_REPORT');
  run = await f.next();
  run.emit({ type: 'text', messageId: 'u', text: 'NO_REPORT', mode: 'delta' });
  run.finish({ success: true, cancelled: false });
  await settle(typed.turnId);
  assert.equal(quietOf(typed.turnId), undefined);
});

test('only explicit outstanding mail requests notify; review stays open and repeated markers stay quiet', async t => {
  const f = await fixture(t); const id = f.create();
  for (const [parts, expected] of [
    [[], 'silent'],
    [['  \n'], 'silent'],
    [['NO_REPORT', ' NO_REPORT\n'], 'quiet'],
    [['NO_REPORTNO_REPORT'], 'quiet'],
    [['- 요청: 일정 확인\n- 할 일: 없음'], 'silent'],
    [['- 할 일: 사진을 열어보세요'], 'silent'],
    [['- 요청: 단순 공유\n- 할 일: 변경 권고'], 'silent'],
    [['NO_REPORT', '- 요청: 일정 확인\n- 할 일: 참석 여부 회신'], 'action'],
  ] as const) {
    const { turnId } = await f.dispatcher.submit(id, '수신', { source: 'mail', quietable: true });
    const run = await f.next();
    parts.forEach((text, i) => run.emit({ type: 'text', messageId: String(i), text, mode: 'delta' }));
    run.finish({ success: true, cancelled: false });
    const completed = () => f.store.events(id).find(e => e.turnId === turnId && e.type === 'status' && e.status === 'completed');
    for (let i = 0; i < 50 && !completed(); i++) await nextTick();
    const event = completed();
    assert.ok(event?.type === 'status');
    assert.deepEqual([event.quiet, event.silent], [expected === 'quiet' || undefined, expected === 'silent' || undefined]);
  }
});

test('a queued routine turn starts its runner (and its time limit) only when the earlier turn of the bot ends', { timeout: 5000 }, async t => {
  const f = await fixture(t); const id = f.create();
  await f.dispatcher.submit(id, 'Long routine', { source: 'routine' });
  const first = await f.next();
  const queued = await f.dispatcher.submit(id, 'Next routine', { source: 'routine' });
  assert.equal(queued.queued, true);
  let started = false;
  const second = f.next().then(run => { started = true; return run; });
  for (let attempt = 0; attempt < 20; attempt++) await nextTick();
  assert.equal(started, false, 'no runner, so no deadline timer, while it waits in the queue');
  first.finish({ success: true, cancelled: false });
  assert.equal((await second).job.turnId, queued.turnId);
});

test('an offline SDK error is stored in plain language with its code', { timeout: 5000 }, async t => {
  const f = await fixture(t); const id = f.create();
  const raw = "API Error: Can't reach the API server — check your internet or DNS (EAI_AGAIN)";
  const { turnId } = await f.dispatcher.submit(id, 'Routine', { source: 'routine' });
  const run = await f.next();
  run.emit({ type: 'error', message: raw });
  run.finish({ success: false, cancelled: false, error: raw });
  for (let attempt = 0; attempt < 50 && f.store.get(id)?.status !== 'failed'; attempt++) await nextTick();
  const shown = f.store.events(id).filter(event => event.turnId === turnId && (event.type === 'error' || event.type === 'status')).map(event => event.type === 'error' ? event.message : event.type === 'status' ? event.message : '');
  assert.equal(shown.filter(Boolean).length, 2);
  for (const message of shown.filter(Boolean)) assert.match(message!, /^인터넷에 연결되지 않아.*\(EAI_AGAIN\)/);
});

test('scoped queued cancellation preserves the active turn and subsequent queued work', { timeout: 5000 }, async t => {
  const f = await fixture(t); const id = f.create();
  const first = await f.dispatcher.submit(id, 'First task');
  const active = await f.next();
  const cancelled = await f.dispatcher.submit(id, 'Cancel only this queued voice utterance', { source: 'handoff' });
  const last = await f.dispatcher.submit(id, 'Preserve this queued instruction');
  assert.equal(await f.dispatcher.cancelTurn(id, cancelled.turnId), true);
  assert.equal(active.signal.aborted, false);
  assert.deepEqual(f.dispatcher.pending(id).map(job => job.turnId), [first.turnId, last.turnId]);
  active.finish({ success: true, cancelled: false });
  const next = await f.next();
  assert.equal(next.job.turnId, last.turnId);
  assert.equal(await f.dispatcher.cancelTurn(id, cancelled.turnId), false);
  assert.ok(f.store.events(id).some(event => event.turnId === cancelled.turnId && event.type === 'queue' && event.action === 'cancelled'));
});

test('active cancellation is bound to both session and turn and does not cancel its queue', { timeout: 5000 }, async t => {
  const f = await fixture(t); const a = f.create(), b = f.create();
  const first = await f.dispatcher.submit(a, 'Active voice response', { source: 'handoff' });
  const active = await f.next();
  const queued = await f.dispatcher.submit(a, 'Unrelated queued message');
  assert.equal(await f.dispatcher.cancelTurn(b, first.turnId), false);
  assert.equal(active.signal.aborted, false);
  assert.equal(await f.dispatcher.cancelTurn(a, first.turnId), true);
  assert.equal(active.signal.aborted, true);
  const next = await f.next();
  assert.equal(next.job.turnId, queued.turnId);
  assert.equal(await f.dispatcher.cancelTurn(a, first.turnId), false);
  assert.ok(f.store.events(a).some(event => event.turnId === first.turnId && event.type === 'status' && event.status === 'cancelled'));
});

test('closing the dispatcher states why a running turn stopped, while a user stop carries no reason', { timeout: 5000 }, async t => {
  const f = await fixture(t); const a = f.create(), b = f.create();
  const stopped = await f.dispatcher.submit(a, 'Stopped by the user');
  await f.next();
  await f.dispatcher.cancelTurn(a, stopped.turnId);
  const closing = await f.dispatcher.submit(b, 'Running at shutdown');
  await f.next();
  await f.dispatcher.close('서버가 종료되었습니다.');
  const status = (id: string, turnId: string) => f.store.events(id).find(event => event.turnId === turnId && event.type === 'status' && event.status === 'cancelled');
  const reason = (id: string, turnId: string) => { const event = status(id, turnId); return event?.type === 'status' ? event.message : 'missing'; };
  assert.equal(reason(a, stopped.turnId), undefined);
  assert.equal(reason(b, closing.turnId), '서버가 종료되었습니다.');
});

test('accepted queued work and separate model instructions survive dispatcher restart', { timeout: 5000 }, async t => {
  let blocked = true;
  const f = await fixture(t, () => blocked); const id = f.create();
  const accepted = await f.dispatcher.submit(id, 'Imported source visible to the user', {
    source: 'user', memoryImportId: 'owned-import', modelInstructions: 'Review and deduplicate the imported facts before proposing saves.',
  });
  assert.equal(accepted.queued, true);
  await f.dispatcher.close('shutdown');
  blocked = false; f.restart();
  const execution = await f.next();
  assert.equal(execution.job.turnId, accepted.turnId);
  assert.equal(f.dispatcher.submission(accepted.turnId)?.memoryImportId, 'owned-import');
  assert.equal(execution.prompt, 'Review and deduplicate the imported facts before proposing saves.\n\nImported source visible to the user');
  const userEvents = f.store.events(id).filter(event => event.type === 'user');
  assert.deepEqual(userEvents.map(event => event.text), ['Imported source visible to the user']);
});

test('queue runs at most two sessions and never overlaps turns of one session', { timeout: 5000 }, async t => {
  const f = await fixture(t); const a = f.create(), b = f.create(), c = f.create();
  const first = await f.dispatcher.submit(a, 'First A');
  const second = await f.dispatcher.submit(a, 'Second A');
  const other = await f.dispatcher.submit(b, 'First B');
  const third = await f.dispatcher.submit(c, 'First C');
  const one = await f.next(), two = await f.next();
  assert.deepEqual([one.job.turnId, two.job.turnId], [first.turnId, other.turnId]);
  assert.deepEqual(f.dispatcher.pending(a).map(job => job.status), ['running', 'queued']);
  assert.equal(f.dispatcher.pending(c)[0].status, 'queued');
  one.finish({ success: true, cancelled: false });
  const next = await f.next();
  assert.equal(next.job.turnId, second.turnId);
  await nextTick();
  assert.equal(f.dispatcher.pending(c)[0].turnId, third.turnId);
  assert.equal(f.dispatcher.pending(c)[0].status, 'queued');
});

test('a final prompt over the runner limit fails with a Korean error before any runner starts', { timeout: 5000 }, async t => {
  const f = await fixture(t); const id = f.create();
  f.options.transforms.add((_id, prompt) => `${'기억 '.repeat(45_000)}\n${prompt}`);
  const { turnId } = await f.dispatcher.submit(id, 'Short question');
  for (let attempt = 0; attempt < 50 && f.store.get(id)?.status !== 'failed'; attempt++) await nextTick();
  const events = f.store.events(id).filter(event => event.turnId === turnId);
  const error = events.find(event => event.type === 'error');
  assert.match(error?.type === 'error' ? error.message : '', /한도\(128,000자\)를 넘었습니다/);
  assert.equal(f.store.get(id)?.status, 'failed');
  assert.ok(!(await Promise.race([f.next(), nextTick().then(() => 'none')]) as unknown as { job?: unknown }).job, 'execute was never called');
});

test('turn-aware prompt transforms run in registration order before model instructions, with a strict final 128,000-character limit', { timeout: 5000 }, async t => {
  const f = await fixture(t); const id = f.create();
  const selected = { id: 'selected-skill', updatedAt: '2026-12-28T00:00:00.000Z' };
  const order: string[] = [];
  let padding = 127_995;
  const transformTurns: string[] = [];
  f.options.transforms.add((_sessionId, prompt, turnId) => {
    assert.ok(turnId);
    transformTurns.push(turnId);
    assert.deepEqual(f.dispatcher.submission(turnId)?.skill, selected);
    order.push(`first:${prompt}`);
    return `${prompt}A`;
  });
  f.options.transforms.add((_sessionId, prompt, turnId) => {
    assert.ok(turnId);
    transformTurns.push(turnId);
    order.push(`second:${prompt}`);
    return `${prompt}${'B'.repeat(padding)}`;
  });

  const accepted = await f.dispatcher.submit(id, 'x', { modelInstructions: 'm', skill: selected });
  const exact = await f.next();
  assert.equal(exact.job.turnId, accepted.turnId);
  assert.deepEqual(order.slice(0, 2), ['first:x', 'second:xA']);
  assert.deepEqual(transformTurns.slice(0, 2), [accepted.turnId, accepted.turnId]);
  assert.equal(f.dispatcher.submission(accepted.turnId)?.skill?.id, selected.id);
  assert.equal(exact.prompt.length, 128_000, 'the limit is checked after both transforms and model instructions');
  assert.ok(exact.prompt.startsWith('m\n\nxA'), 'model instructions are prepended after transforms finish');
  exact.finish({ success: true, cancelled: false });
  for (let attempt = 0; attempt < 50 && f.store.get(id)?.status !== 'completed'; attempt++) await nextTick();

  padding++;
  const tooLong = await f.dispatcher.submit(id, 'x', { modelInstructions: 'm', skill: selected });
  for (let attempt = 0; attempt < 50 && f.store.get(id)?.status !== 'failed'; attempt++) await nextTick();
  const events = f.store.events(id).filter(event => event.turnId === tooLong.turnId);
  const error = events.find(event => event.type === 'error');
  assert.match(error?.type === 'error' ? error.message : '', /128,001자.*128,000자/);
  assert.equal(f.store.get(id)?.status, 'failed');
  assert.deepEqual(order.slice(2), ['first:x', 'second:xA']);
  assert.deepEqual(transformTurns.slice(2), [tooLong.turnId, tooLong.turnId]);
  assert.ok(!(await Promise.race([f.next(), nextTick().then(() => 'none')]) as unknown as { job?: unknown }).job, 'a 128,001-character final prompt never reaches the runner');
});

test('a selected 24,000-character form expands once; edits, deletion and scope changes while queued prevent dispatch', { timeout: 10000 }, async t => {
  const f = await automationDispatcherFixture(t); const sessionId = f.create();
  const form = f.automation.api.getSkillByName('form');
  assert.ok(form);
  const largeInput = '가'.repeat(24_000);
  f.context.promptTransforms.add((_id, prompt) => `${prompt}\n${'기억'.repeat(4100)}`);
  const submitted = await f.call('POST', `/api/skills/${form.id}/run`, { sessionId, input: largeInput });
  assert.equal(submitted.status, 202);
  const execution = await f.next();
  assert.equal(execution.job.turnId, submitted.body.turnId);
  assert.equal(execution.job.text, `/form ${largeInput}`);
  assert.deepEqual(execution.job.options.skill, { id: form.id, updatedAt: form.updatedAt });
  assert.match(execution.prompt, /^Reusable skill: \/form/);
  assert.ok(execution.prompt.length > 32_000 && execution.prompt.length < 128_000, 'the 24,000-character input plus form expansion is accepted beyond the raw-input limit');
  assert.equal(execution.prompt.split(form.instructions).length, 2);
  assert.ok(execution.prompt.endsWith(`${largeInput}\n${'기억'.repeat(4100)}`), 'the full input and subsequent context survive expansion');
  execution.finish({ success: true, cancelled: false });
  await f.until(() => f.store.get(sessionId)?.status === 'completed', 'long form completed');

  const otherSession = f.create();
  const cases = [
    { name: 'stale-after-edit', change: async (skill: Skill) => {
      const response = await f.call('PATCH', `/api/skills/${skill.id}`, { instructions: 'Edited while the request waited.' });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.notEqual((response.body.skill as Skill).updatedAt, skill.updatedAt);
    } },
    { name: 'deleted-while-waiting', change: async (skill: Skill) => {
      const response = await f.call('DELETE', `/api/skills/${skill.id}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
    } },
    { name: 'replaced-while-waiting', change: async (skill: Skill) => {
      assert.equal((await f.call('DELETE', `/api/skills/${skill.id}`)).status, 200);
      assert.equal((await f.call('POST', '/api/skills', { name: skill.name, instructions: 'Replacement' })).status, 201);
    } },
    { name: 'moved-out-of-scope', change: async (skill: Skill) => {
      const response = await f.call('PATCH', `/api/skills/${skill.id}`, { sessionIds: [otherSession] });
      assert.equal(response.status, 200, JSON.stringify(response.body));
    } },
  ];
  const startsBefore = 1;
  for (const item of cases) {
    const created = await f.call('POST', '/api/skills', { name: item.name, instructions: 'Do not execute stale instructions.', sessionIds: [sessionId] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const skill = created.body.skill as Skill;
    f.setBlocked(true);
    const response = await f.call('POST', `/api/sessions/${sessionId}/messages`, { text: `/${skill.name} input` });
    assert.equal(response.status, 202);
    const queued = response.body;
    assert.equal(f.dispatcher.pending(sessionId).find(job => job.turnId === queued.turnId)?.status, 'queued');
    await item.change(skill);
    f.setBlocked(false);
    f.dispatcher.wake();
    await f.until(() => f.store.events(sessionId).some(event => event.turnId === queued.turnId && event.type === 'status' && event.status === 'failed'), item.name);
    const error = f.store.events(sessionId).find(event => event.turnId === queued.turnId && event.type === 'error');
    assert.match(error?.type === 'error' ? error.message : '', /스킬이 변경되었거나 삭제됐습니다/);
    assert.equal(f.startedCount(), startsBefore, 'stale selection fails before the runner is called');
  }
  assert.equal(f.startedCount(), startsBefore, 'only the earlier valid form turn reached the runner');
  f.setBlocked(true);
  const url = `/api/sessions/${sessionId}/messages`;
  assert.equal((await f.call('POST', url, { text: '/later input', skill: null })).status, 400);
  assert.equal((await f.call('POST', url, { text: '/later input' })).status, 202);
  assert.equal((await f.call('POST', '/api/skills', { name: 'later', instructions: 'Installed after submission' })).status, 201);
  f.setBlocked(false);
  f.dispatcher.wake();
  const literal = await f.next();
  assert.match(literal.prompt, /\/later input/);
  assert.doesNotMatch(literal.prompt, /Reusable skill: \/later/);
  literal.finish({ success: true, cancelled: false });
});
