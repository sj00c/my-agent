import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { TurnDispatcher, type QueuedJob } from './dispatcher.js';
import type { EventPayload } from '../shared/types.js';
import { Store } from './store.js';
import type { RunningTurn } from './runtime.js';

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
    transforms: new Set<(id: string, prompt: string) => string>(),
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
