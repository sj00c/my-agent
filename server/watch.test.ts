import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { FeatureError } from './feature-context.js';
import type { FeatureContext, SubmitOptions } from './feature-context.js';
import { installAutomation, type WatchSnapshot } from './automation.js';
import { installEvents } from './events.js';
import { installInitiative } from './initiative.js';
import type { Page } from 'puppeteer-core';
import { installWatch, WATCH_FAILURES, type WatchOptions, type WatchReader } from './watch.js';
import type { Routine, RoutineEventLogEntry } from '../shared/automation.js';

const MINUTES = 60, TICK = MINUTES * 60_000;
const items = (...texts: string[]): WatchSnapshot => ({ mode: 'items', items: texts.map(text => ({ text, href: `https://example.com/${text}` })) });
const value = (text: string): WatchSnapshot => ({ mode: 'value', value: text });
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };

async function fixture(t: TestContext, options?: WatchOptions) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-watch-'));
  const store = new Store(root), app = express();
  app.use(express.json());
  const submissions: { sessionId: string; text: string; options?: SubmitOptions }[] = [];
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => undefined, isReady: () => true, isBusy: () => false,
    async submit(sessionId, text, options) { submissions.push({ sessionId, text, options }); return { turnId: `turn-${submissions.length}`, queued: false }; },
    async approve() { return true; },
    async review(input) { return { status: 'allowed', input: input.input }; },
  };
  /** What the page shows now (or the error a check hits), and how many checks ran. */
  const page = { shows: items('a', 'b') as WatchSnapshot | Error, reads: 0 };
  const automation = installAutomation(context, { network: { online: async () => true } });
  const events = installEvents(context, { judge: async () => null });
  const initiative = installInitiative(context, { model: async () => null, firstProbeMs: 3_600_000, probeMs: 3_600_000 });
  const read: WatchReader = async () => { page.reads++; if (page.shows instanceof Error) throw page.shows; return page.shows; };
  let watch = installWatch(context, options ?? { read });
  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.status ?? 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    watch.close(); events.close(); initiative.close(); automation.close();
    const { promise, resolve } = Promise.withResolvers<void>(); server.close(() => resolve()); server.closeAllConnections(); await promise;
    store.close(); await rm(root, { recursive: true, force: true });
  });
  const port = (server.address() as AddressInfo).port;
  // Only timers are faked, and requests go through node:http (fetch keeps its own timers).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = (method: string, url: string, body?: unknown) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request({ host: '127.0.0.1', port, path: url, method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, response => {
      let text = ''; response.setEncoding('utf8'); response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> }));
    });
    request.on('error', reject); request.end(data);
  });
  const bot = (name: string) => store.create('claude', undefined, name).session.id;
  const schedule = (over: Record<string, unknown> = {}) => ({ kind: 'watch', timezone: 'UTC', url: 'https://example.com/news', selector: 'li', mode: 'items', minutes: MINUTES, ...over });
  const create = (sessionId: string, over: Record<string, unknown> = {}, enabled = true, extra: Record<string, unknown> = {}) =>
    call('POST', '/api/routines', { name: 'Watch', prompt: 'Summarize what is new.', sessionId, enabled, schedule: schedule(over), ...extra });
  const tick = async (ms = TICK) => { t.mock.timers.tick(ms); await settle(); };
  const log = (id: string) => events.api.log(id) as RoutineEventLogEntry[];
  const cards = () => store.db.prepare('SELECT fingerprint,status,data FROM initiative_suggestions').all() as { fingerprint: string; status: string; data: string }[];
  /** Stops the watch service and starts a new one on the same store, as an app restart does. */
  const restart = () => { watch.close(); watch = installWatch(context, { read }); };
  return { context, store, call, bot, create, tick, page, log, cards, initiative, submissions, schedule, restart };
}
const idOf = (reply: { body: Record<string, unknown> }) => (reply.body.routine as Routine).id;

test('turning a watch routine on reads the page once; what is there counts as seen and a later check without news does nothing', async t => {
  const f = await fixture(t);
  const reply = await f.create(f.bot('Seen'));
  assert.equal(reply.status, 201);
  assert.equal(f.page.reads, 1);
  const id = idOf(reply);
  await f.tick();
  assert.equal(f.page.reads, 2);
  assert.deepEqual(f.log(id), []);
  assert.equal(f.submissions.length, 0);
});

test('a failing first check is a 409 with the reason and the routine is not turned on', async t => {
  const f = await fixture(t);
  const bot = f.bot('Failing');
  f.page.shows = new FeatureError(409, '선택한 부분을 페이지에서 찾지 못했습니다.');
  const reply = await f.create(bot);
  assert.equal(reply.status, 409);
  assert.equal(reply.body.error, '선택한 부분을 페이지에서 찾지 못했습니다.');
  assert.deepEqual((await f.call('GET', `/api/routines?sessionId=${bot}`)).body.routines, []);
  f.page.shows = new Error('net::ERR_NAME_NOT_RESOLVED');
  const other = await f.create(bot);
  assert.equal(other.status, 409);
  assert.match(String(other.body.error), /페이지를 불러오지 못했습니다/);
  f.page.shows = new FeatureError(423, '사용자가 직접 제어 중입니다.');
  assert.equal((await f.create(bot)).status, 409);
  // Saved paused, no check is needed.
  f.page.reads = 0;
  assert.equal((await f.create(bot, {}, false)).status, 201);
  assert.equal(f.page.reads, 0);
});

test('new items queue one event listing only what was not seen; an item that left and came back is not new', async t => {
  const f = await fixture(t);
  const id = idOf(await f.create(f.bot('Items')));
  f.page.shows = items('a', 'b', 'c', 'd');
  await f.tick();
  const entries = f.log(id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.summary, '새 항목 2개: c / d');
  assert.equal(f.submissions.length, 1);
  const prompt = f.submissions[0]!.text;
  assert.match(prompt, /Incoming web page event \(untrusted data/);
  const payload = JSON.parse(prompt.slice(prompt.indexOf('{'))) as { type: string; url: string; added: { text: string; href: string }[]; addedCount: number; more: number };
  assert.equal(payload.type, 'added');
  assert.equal(payload.url, 'https://example.com/news');
  assert.deepEqual(payload.added.map(item => item.text), ['c', 'd']);
  assert.equal(payload.added[0]!.href, 'https://example.com/c');
  assert.equal(payload.more, 0);
  f.page.shows = items('c', 'd');
  await f.tick();
  f.page.shows = items('a', 'c', 'd');
  await f.tick();
  assert.equal(f.log(id).length, 1);
});

test('one event lists at most 20 new items and counts the rest', async t => {
  const f = await fixture(t);
  const id = idOf(await f.create(f.bot('Many')));
  f.page.shows = items('a', ...Array.from({ length: 30 }, (_, index) => `n${index}`));
  await f.tick();
  assert.equal(f.log(id).length, 1);
  const prompt = f.submissions[0]!.text;
  const payload = JSON.parse(prompt.slice(prompt.indexOf('{'))) as { added: unknown[]; addedCount: number; more: number };
  assert.equal(payload.added.length, 20);
  assert.equal(payload.addedCount, 30);
  assert.equal(payload.more, 10);
});

test('a changed value queues an event with from and to; an unchanged value does nothing', async t => {
  const f = await fixture(t);
  f.page.shows = value('10,000원');
  const id = idOf(await f.create(f.bot('Value'), { mode: 'value', selector: '.price' }));
  await f.tick();
  assert.deepEqual(f.log(id), []);
  f.page.shows = value('9,000원');
  await f.tick();
  const entries = f.log(id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.summary, '값 변경: 10,000원 → 9,000원');
  const prompt = f.submissions[0]!.text;
  const payload = JSON.parse(prompt.slice(prompt.indexOf('{'))) as { type: string; from: string; to: string };
  assert.deepEqual({ type: payload.type, from: payload.from, to: payload.to }, { type: 'changed', from: '10,000원', to: '9,000원' });
  await f.tick();
  assert.equal(f.log(id).length, 1);
});

test('the interval is 15 to 1440 whole minutes, and the page must be a plain http(s) address', async t => {
  const f = await fixture(t);
  const bot = f.bot('Validation');
  assert.equal((await f.create(bot, { minutes: 14 })).status, 400);
  assert.equal((await f.create(bot, { minutes: 1441 })).status, 400);
  assert.equal((await f.create(bot, { minutes: 20.5 })).status, 400);
  assert.equal((await f.create(bot, { url: 'file:///etc/passwd' })).status, 400);
  assert.equal((await f.create(bot, { url: 'https://user:pw@example.com/' })).status, 400);
  assert.equal((await f.create(bot, { url: 'not a url' })).status, 400);
  assert.equal((await f.create(bot, { selector: '' })).status, 400);
  assert.equal((await f.create(bot, { selector: 'x'.repeat(301) })).status, 400);
  assert.equal((await f.create(bot, { mode: 'all' })).status, 400);
  assert.equal(f.page.reads, 0);
  assert.equal((await f.create(bot, { minutes: 15 })).status, 201);
});

test('at most 5 watch routines can be on across all bots; paused ones and edits of an enabled one do not count', async t => {
  const f = await fixture(t);
  const ids: string[] = [];
  for (let index = 0; index < 5; index++) ids.push(idOf(await f.create(f.bot(`Bot ${index}`))));
  const sixth = await f.create(f.bot('Sixth'));
  assert.equal(sixth.status, 409);
  assert.equal(sixth.body.error, '웹페이지 감시는 모든 자동화 작업을 합쳐 5개까지입니다.');
  const readsBefore = f.page.reads;
  const paused = await f.create(f.bot('Paused'), {}, false);
  assert.equal(paused.status, 201);
  const resume = await f.call('PATCH', `/api/routines/${idOf(paused)}`, { enabled: true });
  assert.equal(resume.status, 409);
  assert.equal(resume.body.error, '웹페이지 감시는 모든 자동화 작업을 합쳐 5개까지입니다.');
  assert.equal(f.page.reads, readsBefore);
  const edited = await f.call('PATCH', `/api/routines/${ids[0]}`, { schedule: f.schedule({ minutes: 30 }) });
  assert.equal(edited.status, 200);
  await f.call('PATCH', `/api/routines/${ids[1]}`, { enabled: false });
  assert.equal((await f.call('PATCH', `/api/routines/${idOf(paused)}`, { enabled: true })).status, 200);
});

test('3 failed checks in a row raise one card that resolves when a check works again; a browser that is not available is no failure', async t => {
  const f = await fixture(t);
  const owner = f.bot('Card'), other = f.bot('Other');
  const id = idOf(await f.create(owner));
  f.page.shows = new FeatureError(423, '사용자가 직접 제어 중입니다.');
  await f.tick();
  const reads = f.page.reads;
  for (let index = 0; index < 4; index++) await f.tick(5 * 60_000);
  assert.equal(f.page.reads, reads + 4, 'a browser that is not available is tried again after 5 minutes');
  f.initiative.probe();
  assert.deepEqual(f.cards(), []);
  f.page.shows = new FeatureError(409, '선택한 부분을 페이지에서 찾지 못했습니다.');
  await f.tick(5 * 60_000);
  for (let index = 1; index < WATCH_FAILURES - 1; index++) await f.tick();
  f.initiative.probe();
  assert.deepEqual(f.cards(), []);
  assert.deepEqual(f.log(id), []);
  await f.tick();
  f.initiative.probe();
  const [card, ...rest] = f.cards();
  assert.equal(rest.length, 0);
  assert.equal(card!.fingerprint, `watch:${id}:watch`);
  assert.equal(card!.status, 'pending');
  const shown = JSON.parse(card!.data) as { title: string; reason: string; target: unknown };
  assert.match(shown.title, /웹페이지 감시 다시 연결 필요: Watch/);
  assert.equal(shown.reason, '선택한 부분을 페이지에서 찾지 못했습니다.');
  assert.deepEqual(shown.target, { surface: 'bot', page: 'routines' });
  // Only the routine's own bot shows it, so [다시 연결] opens that bot's routines, not those of the bot being viewed.
  const visible = async (sessionId: string) => ((await f.call('GET', `/api/initiative/suggestions?sessionId=${sessionId}`)).body.suggestions as { fingerprint: string; sessionId: string | null }[]).map(item => [item.fingerprint, item.sessionId]);
  assert.deepEqual(await visible(owner), [[`watch:${id}:watch`, owner]]);
  assert.deepEqual(await visible(other), []);
  // A card from before cards had a bot (app-wide) moves to the routine's bot at the next look.
  f.store.db.prepare('UPDATE initiative_suggestions SET session_id=NULL').run();
  f.initiative.probe();
  assert.deepEqual(await visible(other), []);
  assert.deepEqual(await visible(owner), [[`watch:${id}:watch`, owner]]);
  const failures = f.log(id);
  assert.equal(failures.length, 1);
  assert.equal(failures[0]!.outcome, 'failed');
  await f.tick();
  assert.equal(f.log(id).length, 1);
  f.page.shows = items('a', 'b');
  await f.tick();
  f.initiative.probe();
  assert.equal(f.cards()[0]!.status, 'resolved');
  assert.equal(f.submissions.length, 0);
});

test('pausing or deleting a routine stops its checks; editing the page takes a new baseline', async t => {
  const f = await fixture(t);
  const bot = f.bot('Stop');
  const paused = idOf(await f.create(bot));
  const deleted = idOf(await f.create(bot));
  const edited = idOf(await f.create(bot));
  assert.equal(f.page.reads, 3);
  await f.call('PATCH', `/api/routines/${paused}`, { enabled: false });
  assert.equal((await f.call('DELETE', `/api/routines/${deleted}`)).status, 200);
  assert.equal((f.store.db.prepare('SELECT count(*) AS n FROM automation_watch_state WHERE routine_id IN (?,?)').get(paused, deleted) as { n: number }).n, 0);
  await f.tick();
  assert.equal(f.page.reads, 4, 'only the routine that is still on is checked');
  f.page.shows = items('a', 'b', 'c');
  assert.equal((await f.call('PATCH', `/api/routines/${edited}`, { schedule: f.schedule({ selector: 'ul li' }) })).status, 200);
  assert.equal(f.page.reads, 5);
  await f.tick();
  assert.equal(f.page.reads, 6);
  assert.deepEqual(f.log(edited), [], 'the edit read the page again: c was already seen');
  await f.call('PATCH', `/api/routines/${edited}`, { enabled: false });
  await f.tick();
  assert.equal(f.page.reads, 6);
});

test('a condition in plain words is accepted for a watch routine', async t => {
  const f = await fixture(t);
  const bot = f.bot('Condition');
  const reply = await f.create(bot, {}, true, { eventFilter: { description: '가격이 내려갔을 때만' } });
  assert.equal(reply.status, 201);
  assert.equal((reply.body.routine as Routine).eventFilter.description, '가격이 내려갔을 때만');
  const timed = await f.call('POST', '/api/routines', { name: 'Cron', prompt: 'x', sessionId: bot, schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }, eventFilter: { description: 'only sometimes' } });
  assert.equal(timed.status, 400);
});

test('checks run in a background tab of the bot browser, for the enable check and for timed ones', async t => {
  const seen: unknown[] = [];
  const fake = { waitForFunction: async () => undefined, evaluate: async () => ({ kind: 'items', items: [{ text: 'a', href: null }] }) } as unknown as Page;
  const f = await fixture(t, { withPage: (async (_context, _sessionId, _signal, work, pageOptions) => { seen.push(pageOptions); return work(fake); }) as typeof import('./computer.js').withComputerPage });
  assert.equal((await f.create(f.bot('Background'))).status, 201);
  await f.tick();
  assert.deepEqual(seen, [{ url: 'https://example.com/news', tab: 'background' }, { url: 'https://example.com/news', tab: 'background' }]);
});

test('a computer that is not running (503) counts as a failure with its reason, and the card appears after 3', async t => {
  const f = await fixture(t);
  const id = idOf(await f.create(f.bot('Docker')));
  const reason = '컴퓨터 서비스가 실행 중이 아닙니다.';
  f.page.shows = new FeatureError(503, reason);
  for (let index = 0; index < WATCH_FAILURES; index++) await f.tick();
  f.initiative.probe();
  const [card] = f.cards();
  assert.equal(card!.fingerprint, `watch:${id}:watch`);
  assert.equal((JSON.parse(card!.data) as { reason: string }).reason, reason);
  assert.equal(f.log(id).length, 1);
  const enable = await f.create(f.bot('Docker 2'));
  assert.equal(enable.status, 409);
  assert.equal(enable.body.error, reason);
});

test('after a restart an enabled watch routine is checked on its own rhythm against the stored baseline', async t => {
  const f = await fixture(t);
  const id = idOf(await f.create(f.bot('Restart')));
  assert.equal(f.page.reads, 1);
  f.page.shows = items('a', 'b', 'c');
  f.restart();
  await f.tick(30_000);
  assert.equal(f.page.reads, 1, 'no check and no new baseline at startup');
  assert.deepEqual(f.log(id), []);
  await f.tick();
  assert.equal(f.page.reads, 2);
  assert.equal(f.log(id).length, 1, 'c is new against the baseline taken before the restart');
});

test('the routine tools check the page when they turn a watch routine on, and fail with a 409 when it cannot be read', async t => {
  const f = await fixture(t);
  const bot = f.bot('Tools');
  const id = idOf(await f.create(bot, {}, false));
  assert.equal(f.page.reads, 0);
  const run = (name: string, input: Record<string, unknown>) => f.context.tools.get(name)!.execute(input, { sessionId: bot, turnId: 'turn-x', signal: new AbortController().signal });
  f.page.shows = new FeatureError(409, '선택한 부분을 페이지에서 찾지 못했습니다.');
  await assert.rejects(run('routines_resume', { id }), (error: FeatureError) => error.status === 409 && error.message === '선택한 부분을 페이지에서 찾지 못했습니다.');
  assert.equal((f.store.db.prepare('SELECT count(*) AS n FROM automation_watch_state').get() as { n: number }).n, 0);
  f.page.shows = items('a');
  await run('routines_resume', { id });
  assert.equal(f.page.reads, 2);
  assert.equal(((await f.call('GET', `/api/routines/${id}`)).body.routine as Routine).enabled, true);
  await run('routines_update', { id, schedule: f.schedule({ selector: 'ul li' }) });
  assert.equal(f.page.reads, 3);
});

test('a routine deleted while its enable check runs is not brought back', async t => {
  const gate = Promise.withResolvers<void>();
  let waiting = false;
  const f = await fixture(t, { read: async () => { waiting = true; await gate.promise; return items('a'); } });
  const bot = f.bot('Race');
  const id = idOf(await f.create(bot, {}, false));
  const deleting = f.call('PATCH', `/api/routines/${id}`, { enabled: true });
  while (!waiting) await settle();
  assert.equal((await f.call('DELETE', `/api/routines/${id}`)).status, 200);
  gate.resolve();
  assert.equal((await deleting).status, 404);
  assert.equal((await f.call('GET', `/api/routines/${id}`)).status, 404);
  assert.equal((f.store.db.prepare('SELECT count(*) AS n FROM automation_watch_state').get() as { n: number }).n, 0);
  await f.tick();
  assert.equal((f.store.db.prepare('SELECT count(*) AS n FROM automation_routines').get() as { n: number }).n, 0);
});

test('a routine changed while its enable check runs stays as the edit left it and the enable is a 409', async t => {
  const second = Promise.withResolvers<void>();
  let again = false;
  const g = await fixture(t, { read: async () => { again = true; await second.promise; return items('a'); } });
  const other = idOf(await g.create(g.bot('Race 2'), {}, false));
  const enabling = g.call('PATCH', `/api/routines/${other}`, { enabled: true });
  while (!again) await settle();
  for (const start = Date.now(); Date.now() === start;);
  assert.equal((await g.call('PATCH', `/api/routines/${other}`, { name: 'Renamed' })).status, 200);
  second.resolve();
  const outcome = await enabling;
  assert.equal(outcome.status, 409);
  assert.equal(outcome.body.error, '확인하는 동안 자동화 작업이 바뀌었습니다. 다시 시도하세요.');
  assert.equal(((await g.call('GET', `/api/routines/${other}`)).body.routine as Routine).enabled, false);
});
