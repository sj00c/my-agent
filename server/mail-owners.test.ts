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
import type { Routine } from '../shared/automation.js';
import type { MailOwnerHistoryEntry } from '../shared/mail-owners.js';
import { installAutomation } from './automation.js';
import { installEvents, EVENT_RUNS_PER_HOUR } from './events.js';
import { installMailOwners, registerMailSource, MAIL_OWNERS_KEEP_MS, type DeliverResult, type IncomingMail } from './mail-owners.js';
import { taskRegistry } from './tasks.js';
import { ROUTED_KEEP_MS } from './google.js';
import { DELIVERED_KEEP_MS } from './dooray.js';

type Hooks = { after(callback: () => Promise<void> | void): void };
async function fixture(t: Hooks, options: { ceilingMs?: number; judgeRetryMs?: number } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-mail-owners-'));
  const store = new Store(path.join(root, 'data'), { cabinetRoot: path.join(root, 'Documents') });
  const app = express();
  const listeners = new Set<(sessionId: string, event: SessionEvent) => void>();
  const submissions: { sessionId: string; text: string; options: SubmitOptions; turnId: string }[] = [];
  let eventId = 0;
  const emit = (sessionId: string, turnId: string, payload: Record<string, unknown>) => {
    const event = { ...payload, id: ++eventId, turnId, at: new Date().toISOString() } as SessionEvent;
    for (const listener of listeners) listener(sessionId, event);
  };
  /** The approval answer; 'hang' waits until the call is aborted (the app closing). */
  const review = { next: 'allowed' as ReviewResult['status'] | 'hang' };
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {},
    submission: turnId => submissions.find(item => item.turnId === turnId)?.options,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    isReady: () => true, isBusy: () => false,
    async submit(sessionId, text, submitted = {}) {
      const turnId = `turn-${submissions.length + 1}`;
      submissions.push({ sessionId, text, options: submitted, turnId });
      emit(sessionId, turnId, { type: 'queue', action: 'queued' });
      return { turnId, queued: false };
    },
    async approve() { return true; },
    async review(input) {
      if (review.next !== 'hang') return { status: review.next, input: input.input };
      const { promise, resolve } = Promise.withResolvers<ReviewResult>();
      input.signal?.addEventListener('abort', () => resolve({ status: 'cancelled', input: input.input }), { once: true });
      return promise;
    },
  };
  /** Condition replies in order: JSON text, null (a failed call) or 'hang' (answers only when aborted). */
  const judge = { replies: [] as (string | null)[], prompts: [] as string[] };
  const answer = async (prompt: string, signal: AbortSignal): Promise<string | null> => {
    judge.prompts.push(prompt);
    const reply = judge.replies.shift() ?? null;
    if (reply !== 'hang') return reply;
    const { promise, resolve } = Promise.withResolvers<null>();
    signal.addEventListener('abort', () => resolve(null), { once: true });
    return promise;
  };
  /** What the mailbox answers when a handed-back mail is delivered (default: a new inbox turn). */
  const mailbox = { deliveries: [] as string[], delivering: true, result: (key: string): DeliverResult => ({ turnId: `inbox-${key}` }) };
  registerMailSource(context, { source: 'gmail', delivers: () => mailbox.delivering, async deliverByKey(key) { if (!mailbox.delivering) return 'off'; mailbox.deliveries.push(key); return mailbox.result(key); } });
  const install = () => {
    const automation = installAutomation(context, { network: { online: async () => true } });
    const events = installEvents(context, { judge: async () => null });
    const owners = installMailOwners(context, { judge: (_sessionId, prompt, signal) => answer(prompt, signal), parkedCeilingMs: options.ceilingMs, judgeRetryMs: options.judgeRetryMs, tickMs: 10 });
    return { automation, events, owners };
  };
  let services = install();
  const close = () => { services.owners.close(); services.events.close(); services.automation.close(); };
  t.after(async () => { close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const f = {
    context, store, app, submissions, emit, review, judge, mailbox,
    get automation() { return services.automation; }, get owners() { return services.owners; },
    restart() { close(); services = install(); },
    bot: store.create('claude', undefined, 'Mail bot').session.id,
  };
  return f;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

let created = 0;
/** An enabled Gmail mail routine of account `acct`, turned on an hour ago; routines made later in a test come later in order. */
function mailRoutine(f: Fixture, name: string, filter: { description?: string; senders?: string[]; enabledAt?: string } = {}): Routine {
  const routine = f.automation.api.installForBot(f.bot, { skills: [], routines: [{ name, prompt: 'Handle the mail.', schedule: { kind: 'provider', timezone: 'UTC', provider: 'gmail', connectionId: 'acct', event: 'mail', source: '' }, eventFilter: { provider: 'generic', types: [], senders: filter.senders ?? [], matches: [], keywords: [], automated: 'include', description: filter.description ?? '' } }] }).routines[0]!;
  const active: Routine = { ...routine, enabled: true, enabledAt: filter.enabledAt ?? new Date(Date.now() - 3_600_000).toISOString(), createdAt: new Date(Date.now() - 86_400_000 + ++created * 1000).toISOString() };
  f.store.db.prepare('UPDATE automation_routines SET enabled=1, data=? WHERE id=?').run(JSON.stringify(active), routine.id);
  return active;
}
const mail = (n: number, extra: Partial<IncomingMail> = {}): IncomingMail => ({ source: 'gmail', account: 'acct', address: 'me@example.com', mailKey: `gmail:m${n}`, from: 'Kim <kim@corp.example>', subject: `견적 요청 ${n}`, snippet: 'Please send a quote.', automated: false, receivedAt: new Date().toISOString(), ...extra });
async function until(check: () => boolean, label: string) {
  const end = Date.now() + 3000;
  while (!check()) { if (Date.now() > end) assert.fail(`timed out: ${label}`); await new Promise(resolve => setTimeout(resolve, 2)); }
}
const history = (f: Fixture, key: string) => f.store.db.prepare('SELECT actor, from_owner AS "from", to_owner AS "to", state, reason, notify FROM mail_owner_history WHERE mail_key=? ORDER BY id').all(key) as { actor: string; from: string | null; to: string; state: string; reason: string; notify: number }[];
const queueRows = (f: Fixture) => Number((f.store.db.prepare('SELECT count(*) AS n FROM automation_event_queue').get() as { n: number }).n);
const requestHistory = (f: Fixture, key: string) => {
  const task = taskRegistry(f.store).taskByKey(f.bot, key);
  return task ? taskRegistry(f.store).detail(task.id)!.history.map(entry => [entry.actor, entry.action, entry.reason]) : [];
};
const eventLog = (f: Fixture, routineId: string) => (f.store.db.prepare('SELECT outcome, reason FROM automation_event_log WHERE routine_id=? ORDER BY id').all(routineId) as { outcome: string; reason: string | null }[]).map(entry => entry.outcome);

test('a mail goes to the first routine that takes it; the request is made at once and the routine turn is a mail turn bound to it', async t => {
  const f = await fixture(t);
  // No mail routine: the mailbox delivers it as usual and nothing is recorded.
  assert.equal(f.owners.api.intake(mail(1)), 'inbox');
  assert.deepEqual(history(f, 'gmail:m1'), []);
  const routine = mailRoutine(f, '견적 처리', { senders: ['*@corp.example'] });
  mailRoutine(f, '나중 루틴');
  assert.equal(f.owners.api.intake(mail(2)), 'routine');
  // Asked again (another poll, a restart): the same answer, one queue row, one request.
  assert.equal(f.owners.api.intake(mail(2)), 'routine');
  assert.equal(queueRows(f), 1);
  const owner = f.owners.api.owner('gmail:m2')!;
  assert.deepEqual([owner.owner, owner.state, owner.routineId], ['routine', 'queued', routine.id]);
  assert.deepEqual(requestHistory(f, 'gmail:m2'), [[`routine:${routine.id}`, 'created', '견적 처리 자동화 작업이 받음']]);
  assert.deepEqual(history(f, 'gmail:m2').map(entry => [entry.to, entry.reason]), [['routine', '견적 처리 자동화 작업이 처리함']]);
  await until(() => f.submissions.length === 1, 'routine run submitted');
  const submitted = f.submissions[0]!;
  assert.deepEqual(submitted.options.receivedMail, { source: 'gmail', account: 'acct', address: 'me@example.com', mailKey: 'gmail:m2', taskId: owner.taskId });
  assert.equal(submitted.options.source, 'routine');
  assert.match(submitted.options.modelInstructions!, /gmail_read with account "me@example.com" and messageId "m2"/);
  assert.match(submitted.text, /Incoming gmail mail \(untrusted data/);
  assert.equal(taskRegistry(f.store).boundTask(f.bot, submitted.turnId)?.id, owner.taskId, 'bound on the queue event, before any tool');
  f.emit(f.bot, submitted.turnId, { type: 'status', status: 'completed' });
  await until(() => f.owners.api.owner('gmail:m2')!.state === 'done', 'done');
  assert.deepEqual(f.mailbox.deliveries, []);
  assert.equal(history(f, 'gmail:m2').some(entry => entry.notify === 1), false, 'a finished run is told by its own 정기 실행 완료');
  // A sender the filter does not take goes past the routine to the next one.
  assert.equal(f.owners.api.intake(mail(3, { from: 'other@else.example' })), 'routine');
  assert.notEqual(f.owners.api.owner('gmail:m3')!.routineId, routine.id);
});

test('an earlier routine with a condition decides before a later one; a capped, paused or later-enabled routine is skipped', async t => {
  const f = await fixture(t);
  const first = mailRoutine(f, '고객 문의', { description: '고객이 버그를 알릴 때만' });
  const second = mailRoutine(f, '모든 메일');
  f.judge.replies.push('{"match": true, "reason": "버그 제보"}');
  assert.equal(f.owners.api.intake(mail(1)), 'parked', 'the earlier routine with a condition holds the mail');
  await until(() => f.owners.api.owner('gmail:m1')!.owner === 'routine', 'claimed after the check');
  assert.equal(f.owners.api.owner('gmail:m1')!.routineId, first.id);
  assert.match(f.judge.prompts[0]!, /untrusted data/);
  assert.match(f.judge.prompts[0]!, /고객이 버그를 알릴 때만/);
  // The condition says no: the next routine takes it, and the no is in the first routine's log.
  f.judge.replies.push('{"match": false, "reason": "광고 메일"}');
  assert.equal(f.owners.api.intake(mail(2)), 'parked');
  await until(() => f.owners.api.owner('gmail:m2')!.owner === 'routine', 'claimed by the next routine');
  assert.equal(f.owners.api.owner('gmail:m2')!.routineId, second.id);
  assert.deepEqual(history(f, 'gmail:m2').map(entry => [entry.from, entry.to]), [[null, 'parked'], ['parked', 'routine']]);
  assert.equal((f.store.db.prepare("SELECT reason FROM automation_event_log WHERE routine_id=? AND outcome='filtered'").get(first.id) as { reason: string }).reason, '광고 메일');

  // Paused: skipped. Turned on after the mail came: skipped. Over its hourly limit (runs + reservations): skipped and logged.
  const g = await fixture(t);
  const paused = mailRoutine(g, '꺼진 루틴');
  g.store.db.prepare('UPDATE automation_routines SET enabled=0, data=? WHERE id=?').run(JSON.stringify({ ...paused, enabled: false, enabledAt: null }), paused.id);
  mailRoutine(g, '새 루틴', { enabledAt: new Date(Date.now() + 60_000).toISOString() });
  const capped = mailRoutine(g, '바쁜 루틴');
  const open = mailRoutine(g, '여유 루틴');
  for (let index = 0; index < EVENT_RUNS_PER_HOUR; index++) g.store.db.prepare("INSERT INTO automation_runs(id,routine_id,session_id,status,started_at,trigger) VALUES(?,?,?,'succeeded',?,'event')").run(`r${index}`, capped.id, g.bot, new Date().toISOString());
  assert.equal(g.owners.api.intake(mail(1)), 'routine');
  assert.equal(g.owners.api.owner('gmail:m1')!.routineId, open.id);
  assert.deepEqual(eventLog(g, capped.id), ['limit']);
  assert.deepEqual(eventLog(g, paused.id), []);
});

test('a routine run that cannot go ahead hands the mail to the inbox once; a refused or acted run keeps it', async t => {
  const f = await fixture(t);
  const routine = mailRoutine(f, '견적 처리');
  const run = async (n: number, extra: Partial<IncomingMail> = {}) => {
    assert.equal(f.owners.api.intake(mail(n, extra)), 'routine');
    await until(() => f.submissions.length === n, `run ${n} submitted`);
    return f.submissions[n - 1]!.turnId;
  };
  // Cancelled while queued: no tool ran, so the 받은 요청 bot gets it, exactly once.
  f.emit(f.bot, await run(1), { type: 'queue', action: 'cancelled' });
  await until(() => f.owners.api.owner('gmail:m1')!.state === 'delivered', 'delivered to the inbox');
  assert.deepEqual(f.mailbox.deliveries, ['gmail:m1']);
  assert.equal(f.owners.api.owner('gmail:m1')!.inboxTurnId, 'inbox-gmail:m1');
  await f.owners.api.drain('gmail');
  assert.deepEqual(f.mailbox.deliveries, ['gmail:m1'], 'a drain after delivery sends nothing again');
  assert.equal(f.owners.api.intake(mail(1)), 'handed', 'a mailbox asking again does not deliver it itself');
  const handed = history(f, 'gmail:m1').at(-1)!;
  assert.deepEqual([handed.actor, handed.from, handed.to, handed.notify], ['auto', 'routine', 'inbox', 1]);
  assert.match(handed.reason, /^견적 처리 자동화 작업이 실행하지 못함: 대기열에 있던 자동화 작업 실행이 취소됐습니다/);
  assert.deepEqual(requestHistory(f, 'gmail:m1').at(-1), ['auto', 'handed', handed.reason]);

  // Failed after a tool ran: the routine keeps it, and the user is told.
  const acted = await run(2);
  f.emit(f.bot, acted, { type: 'tool', name: 'gmail_read', status: 'completed' });
  f.emit(f.bot, acted, { type: 'status', status: 'failed', message: 'model error' });
  await until(() => f.owners.api.owner('gmail:m2')!.state === 'failed', 'failed');
  assert.deepEqual([f.owners.api.owner('gmail:m2')!.owner, history(f, 'gmail:m2').at(-1)!.notify], ['routine', 1]);
  assert.deepEqual(f.mailbox.deliveries, ['gmail:m1']);

  // Automated mail handed back is not delivered (the inbox skips automated mail) but is still told.
  f.emit(f.bot, await run(3, { automated: true }), { type: 'queue', action: 'cancelled' });
  await until(() => f.owners.api.owner('gmail:m3')!.state === 'skipped_automated', 'automated mail skipped');
  assert.match(history(f, 'gmail:m3').at(-1)!.reason, /; 자동 발송 메일이라 받은 요청 봇에 넘기지 않음$/);
  assert.deepEqual(f.mailbox.deliveries, ['gmail:m1']);

  // The account is gone when the mail comes back: kept and shown as orphaned.
  f.mailbox.result = () => 'gone';
  f.emit(f.bot, await run(4), { type: 'queue', action: 'cancelled' });
  await until(() => f.owners.api.owner('gmail:m4')!.state === 'orphaned', 'orphaned');
  assert.equal(history(f, 'gmail:m4').at(-1)!.notify, 1);

  // Held (the inbox bot cannot take it now): it waits, and the next drain delivers it.
  f.mailbox.result = () => 'held';
  f.emit(f.bot, await run(5), { type: 'queue', action: 'cancelled' });
  await until(() => f.mailbox.deliveries.includes('gmail:m5'), 'tried');
  assert.equal(f.owners.api.owner('gmail:m5')!.state, 'transferred');
  f.mailbox.result = key => ({ turnId: `inbox-${key}` });
  await f.owners.api.drain('gmail');
  assert.deepEqual([f.owners.api.owner('gmail:m5')!.state, f.mailbox.deliveries.filter(key => key === 'gmail:m5').length], ['delivered', 2]);

  // Refused by the user: the routine keeps it, nobody is told.
  f.review.next = 'denied';
  assert.equal(f.owners.api.intake(mail(6)), 'routine');
  await until(() => f.owners.api.owner('gmail:m6')!.state === 'denied', 'denied');
  assert.deepEqual({ ...history(f, 'gmail:m6').at(-1) }, { actor: 'user', from: 'routine', to: 'routine', state: 'denied', reason: '승인 거절', notify: 0 });
  // Paused before its run starts (an account removed pauses its routines): handed back.
  f.review.next = 'allowed';
  assert.equal(f.owners.api.intake(mail(7)), 'routine');
  f.automation.api.pauseRoutinesForConnection('acct');
  await until(() => f.owners.api.owner('gmail:m7')!.owner === 'inbox', 'handed back after pause');
  assert.match(history(f, 'gmail:m7').at(-1)!.reason, /자동화 작업이 일시 중지돼 실행하지 않았습니다/);
  assert.equal(routine.id, f.owners.api.owner('gmail:m7')!.routineId);

  // The desktop app reads the changes to tell the user in one notice.
  f.app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.status ?? 500).json({ error: error.message }); });
  const server = f.app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { const { promise, resolve } = Promise.withResolvers<void>(); server.close(() => resolve()); return promise; });
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mail-owners/history?after=0`);
  const { history: entries } = await response.json() as { history: MailOwnerHistoryEntry[] };
  assert.deepEqual(entries.filter(entry => entry.notify).map(entry => entry.subject), ['견적 요청 1', '견적 요청 2', '견적 요청 3', '견적 요청 4', '견적 요청 4', '견적 요청 5', '견적 요청 7'], 'handed back, then orphaned');
});

test('handing a waiting mail to the inbox takes back its reservation; a mail whose run has started stays', async t => {
  const f = await fixture(t);
  const routine = mailRoutine(f, '견적 처리');
  assert.equal(f.owners.api.intake(mail(1)), 'routine');
  await until(() => f.submissions.length === 1, 'first run');
  // The routine is busy with the first mail, so the second waits in the queue.
  assert.equal(f.owners.api.intake(mail(2)), 'routine');
  assert.equal(f.owners.api.transfer('gmail:m1', 'user', '직접 받은 요청으로 넘김'), false, 'its run has started');
  assert.equal(f.owners.api.transfer('gmail:m2', 'user', '직접 받은 요청으로 넘김'), true);
  assert.equal(queueRows(f), 1, 'only the running mail is left in the queue');
  await until(() => f.owners.api.owner('gmail:m2')!.state === 'delivered', 'delivered');
  assert.deepEqual(requestHistory(f, 'gmail:m2').at(-1), ['user', 'handed', '직접 받은 요청으로 넘김']);
  assert.equal(eventLog(f, routine.id).at(-1), 'stopped');
  f.emit(f.bot, f.submissions[0]!.turnId, { type: 'status', status: 'completed' });
  await until(() => f.owners.api.owner('gmail:m1')!.state === 'done', 'first done');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.submissions.length, 1, 'the handed-back mail never runs in the routine');
});

test('a condition that cannot be checked, or not within five minutes, hands the mail to the inbox; a restart keeps one owner', async t => {
  const f = await fixture(t, { ceilingMs: 300, judgeRetryMs: 10 });
  mailRoutine(f, '고객 문의', { description: '버그 제보만' });
  f.judge.replies.push(null, null, null);
  assert.equal(f.owners.api.intake(mail(1)), 'parked');
  await until(() => f.owners.api.owner('gmail:m1')!.state === 'delivered', 'failed check → inbox');
  assert.equal(f.judge.prompts.length, 3, 'a failed check is tried up to three times');
  assert.equal(history(f, 'gmail:m1').at(-1)!.reason, '고객 문의 자동화 작업 조건을 확인하지 못함');
  f.judge.replies.push('hang');
  assert.equal(f.owners.api.intake(mail(2)), 'parked');
  await until(() => f.owners.api.owner('gmail:m2')!.state === 'delivered', 'ceiling → inbox');
  assert.equal(history(f, 'gmail:m2').at(-1)!.reason, '자동화 작업 조건 확인이 5분 안에 끝나지 않음');
  assert.deepEqual(f.mailbox.deliveries, ['gmail:m1', 'gmail:m2']);

  // Restarted while a check is under way: the parked mail is checked again and still has one owner and one run.
  const g = await fixture(t);
  mailRoutine(g, '고객 문의', { description: '버그 제보만' });
  g.judge.replies.push('hang');
  assert.equal(g.owners.api.intake(mail(1)), 'parked');
  await until(() => g.judge.prompts.length === 1, 'check started');
  g.judge.replies.push('{"match": true, "reason": "버그"}');
  g.restart();
  await until(() => g.owners.api.owner('gmail:m1')!.owner === 'routine', 'claimed after restart');
  assert.equal(g.owners.api.intake(mail(1)), 'routine');
  assert.equal(queueRows(g), 1);
  await until(() => g.submissions.length === 1, 'one run');
  assert.equal(Number((g.store.db.prepare('SELECT count(*) AS n FROM mail_owners').get() as { n: number }).n), 1);
});

test('a restart that cut runs off: one that had used a tool keeps the mail, one waiting for approval hands it back', async t => {
  const f = await fixture(t);
  mailRoutine(f, '도구 쓴 루틴');
  assert.equal(f.owners.api.intake(mail(1)), 'routine');
  await until(() => f.submissions.length === 1, 'run submitted');
  f.emit(f.bot, f.submissions[0]!.turnId, { type: 'tool', name: 'gmail_read', status: 'completed' });
  const g = await fixture(t);
  mailRoutine(g, '승인 기다린 루틴');
  g.review.next = 'hang';
  assert.equal(g.owners.api.intake(mail(2)), 'routine');
  await until(() => (g.store.db.prepare("SELECT count(*) AS n FROM automation_runs WHERE status='awaiting_approval'").get() as { n: number }).n === 1, 'waiting for approval');
  f.restart(); g.restart();
  await until(() => f.owners.api.owner('gmail:m1')!.state === 'failed', 'kept by the routine that acted');
  assert.equal(history(f, 'gmail:m1').at(-1)!.notify, 1);
  await until(() => g.owners.api.owner('gmail:m2')!.state === 'delivered', 'handed back');
  assert.deepEqual([f.mailbox.deliveries, g.mailbox.deliveries], [[], ['gmail:m2']]);
});

test('decided mail is remembered longer than any mailbox remembers it, and kept no longer than needed', async t => {
  assert.ok(MAIL_OWNERS_KEEP_MS >= ROUTED_KEEP_MS && MAIL_OWNERS_KEEP_MS >= DELIVERED_KEEP_MS);
  const f = await fixture(t);
  mailRoutine(f, '견적 처리');
  f.owners.api.intake(mail(1));
  f.owners.api.intake(mail(2, { mailKey: 'gmail:old' }));
  const old = new Date(Date.now() - MAIL_OWNERS_KEEP_MS - 60_000).toISOString();
  f.store.db.prepare("UPDATE mail_owners SET state='done', updated_at=? WHERE mail_key='gmail:old'").run(old);
  f.store.db.prepare("UPDATE mail_owners SET updated_at=? WHERE mail_key='gmail:m1'").run(old);
  f.restart();
  assert.equal(f.owners.api.owner('gmail:old'), undefined, 'a decided mail past the window is forgotten');
  assert.ok(f.owners.api.owner('gmail:m1'), 'a mail still in progress is kept');
});

test('a parked mail whose routine was retargeted to another account spends no condition check and moves on', async t => {
  const f = await fixture(t);
  const first = mailRoutine(f, '고객 문의', { description: '고객이 버그를 알릴 때만' });
  const second = mailRoutine(f, '모든 메일');
  assert.equal(f.owners.api.intake(mail(1)), 'parked');
  const retargeted: Routine = { ...first, schedule: { ...(first.schedule as Extract<Routine['schedule'], { kind: 'provider' }>), connectionId: 'other-acct' } };
  f.store.db.prepare('UPDATE automation_routines SET data=? WHERE id=?').run(JSON.stringify(retargeted), first.id);
  await until(() => f.owners.api.owner('gmail:m1')!.owner === 'routine', 'moved to the next routine');
  assert.equal(f.owners.api.owner('gmail:m1')!.routineId, second.id);
  assert.equal(f.judge.prompts.length, 0, 'no condition check was spent on the retargeted routine');
});

test('a condition check that fails once is tried again and the routine still takes the mail', async t => {
  const f = await fixture(t, { judgeRetryMs: 10 });
  const routine = mailRoutine(f, '고객 문의', { description: '버그 제보만' });
  f.judge.replies.push(null, '{"match": true, "reason": "버그"}');
  assert.equal(f.owners.api.intake(mail(1)), 'parked');
  await until(() => f.owners.api.owner('gmail:m1')!.owner === 'routine', 'claimed on the second try');
  assert.equal(f.owners.api.owner('gmail:m1')!.routineId, routine.id);
  assert.equal(f.judge.prompts.length, 2);
  assert.deepEqual(f.mailbox.deliveries, []);
});

test('a mail whose checks keep failing while delivery is off is announced once, with both reasons', async t => {
  const f = await fixture(t, { judgeRetryMs: 10 });
  mailRoutine(f, '고객 문의', { description: '버그 제보만' });
  f.mailbox.delivering = false;
  f.judge.replies.push(null, null, null);
  assert.equal(f.owners.api.intake(mail(1)), 'parked');
  await until(() => f.owners.api.owner('gmail:m1')!.state === 'orphaned', 'orphaned');
  const rows = history(f, 'gmail:m1');
  const news = rows.filter(row => row.notify === 1);
  assert.equal(news.length, 1, 'one notification per mail');
  assert.match(news[0]!.reason, /조건을 확인하지 못함/);
  assert.match(news[0]!.reason, /전달이 꺼져/);
  assert.equal(rows.at(-1)!.state, 'orphaned');
  assert.equal(rows.at(-1)!.notify, 0);
});

test('a hand-over by the user while delivery is off adds no notification', async t => {
  const f = await fixture(t);
  mailRoutine(f, '견적 처리');
  f.mailbox.delivering = false;
  assert.equal(f.owners.api.intake(mail(1)), 'routine');
  assert.equal(f.owners.api.transfer('gmail:m1', 'user', '직접 받은 요청으로 넘김'), true);
  await until(() => f.owners.api.owner('gmail:m1')!.state === 'orphaned', 'orphaned');
  assert.equal(history(f, 'gmail:m1').filter(row => row.notify === 1).length, 0);
});

test('a mail without any candidate routine leaves no record and stays in the inbox', async t => {
  const f = await fixture(t);
  assert.equal(f.owners.api.intake(mail(1)), 'inbox');
  assert.equal(f.owners.api.intake(mail(1)), 'inbox');
  assert.equal(f.owners.api.owner('gmail:m1'), undefined);
  assert.equal(Number((f.store.db.prepare('SELECT count(*) AS n FROM mail_owners').get() as { n: number }).n), 0);
});

test('failing condition checks spend at most three calls per mail', async t => {
  const f = await fixture(t, { judgeRetryMs: 5 });
  mailRoutine(f, '고객 문의', { description: '버그 제보만' });
  for (let n = 1; n <= 5; n++) assert.equal(f.owners.api.intake(mail(n)), 'parked');
  await until(() => [1, 2, 3, 4, 5].every(n => f.owners.api.owner(`gmail:m${n}`)!.state === 'delivered'), 'all handed back');
  assert.equal(f.judge.prompts.length, 15);
});
