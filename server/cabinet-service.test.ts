import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { installCabinet } from './cabinet-service.js';
import type { FeatureContext } from './feature-context.js';
import { FeatureError } from './feature-context.js';
import { Store } from './store.js';
import { createToolBridge } from './tool-bridge.js';
import { fileLegacy } from './storage-migration.js';
import { taskRegistry } from './tasks.js';

async function fixture(t: TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), 'mybot-cabinet-service-'));
  const store = new Store(path.join(base, 'data'), { cabinetRoot: path.join(base, 'cabinet') });
  const changes: string[] = [];
  const listeners = new Set<(sessionId: string, event: unknown) => void>();
  const context = {
    app: express(), store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: () => undefined, changed(topic: string) { changes.push(topic); }, submission: () => undefined, onEvent(listener: (sessionId: string, event: unknown) => void) { listeners.add(listener); return () => listeners.delete(listener); }, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('no models'); }, async approve() { return true; }, async review(request: { input: unknown }) { return { status: 'allowed', input: request.input }; },
  } as unknown as FeatureContext;
  store.db.exec('CREATE TABLE IF NOT EXISTS preferences_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  (context.app as express.Express).use(express.json());
  const cabinet = installCabinet(context);
  t.after(async () => { await cabinet.close(); store.close(); await rm(base, { recursive: true, force: true }); });
  return { store, context, cabinet, changes, emit: (sessionId: string, event: unknown) => { for (const listener of listeners) listener(sessionId, event); } };
}

test('prepare clears partial writes and flags files changed on disk; the migration note reaches the bot once', async t => {
  const { store, context, cabinet } = await fixture(t);
  const bot = store.create('claude', undefined, '두레이').session;
  await mkdir(path.join(store.workspace(bot.id), 'forms'), { recursive: true });
  await writeFile(path.join(store.workspace(bot.id), 'forms', 'a.txt'), 'old');
  await fileLegacy(store);
  const registry = taskRegistry(store);
  const task = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:x', title: '보고서' });
  const saved = await registry.saveDeliverable(bot.id, { task, name: 'r.txt', bytes: Buffer.from('v1'), tool: 'deliver', source: 'deliver' });
  await writeFile(registry.absolute(saved.path!), 'edited by hand');
  await writeFile(path.join(path.dirname(registry.absolute(saved.path!)), '.x.txt.partial'), 'torn');

  const result = await cabinet.prepare();
  assert.equal(result.partials, 1);
  assert.equal(result.changed, 1);
  assert.equal(registry.file(saved.id)!.state, 'changed');
  assert.equal(result.writable, true);

  const [transform] = [...context.promptTransforms] as ((id: string, prompt: string) => string)[];
  assert.match(transform!(bot.id, '안녕'), /forms\/a\.txt → 서류함 .*수정본 등록[\s\S]*Current request:\n안녕$/);
  assert.equal(transform!(bot.id, '안녕'), '안녕');
});

async function served(t: TestContext) {
  const f = await fixture(t);
  const app = f.context.app as express.Express;
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { ...f, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('inbox completion tracks individual incoming events, respects cabinet closure and allows reopening', async t => {
  const { store, base } = await served(t);
  const { session } = store.create('claude');
  const first = store.append(session.id, 'one', { type: 'user', source: 'mail', text: '회의' });
  const next = store.append(session.id, 'two', { type: 'user', source: 'mail', text: '회의' });
  const manual = store.append(session.id, 'chat', { type: 'user', text: '내 메시지' });
  const registry = taskRegistry(store);
  const task = registry.ensureTask(session.id, { kind: 'mail', key: 'mail:123', title: '회의' });
  registry.bindTurn('one', task.id, session.id);
  registry.updateTask(task.id, { status: 'done' }, { actor: 'user', reason: '처리함' });
  const url = `${base}/api/cabinet/inbox/${session.id}`;
  const read = async () => (await fetch(url)).json();
  const change = (path: string, body: object) => fetch(path, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.deepEqual(await read(), { done: [first.id], autoSave: false });
  assert.equal((await change(url, { eventId: first.id, done: false })).status, 200);
  assert.equal((await change(url, { eventId: next.id, done: true })).status, 200);
  assert.equal((await change(url, { eventId: manual.id, done: true })).status, 404);
  assert.equal((await change(url, { eventId: first.id, done: 'yes' })).status, 400);
  assert.equal((await change(`${base}/api/cabinet/mail-storage`, { autoSave: true })).status, 200);
  assert.deepEqual(await read(), { done: [next.id], autoSave: true });
  assert.equal(registry.task(task.id)?.status, 'done');
});

test('preview returns text-like files as their first 64 KiB, images and PDFs as bytes, and refuses Korean documents and other types', async t => {
  const { store, base } = await served(t);
  const bot = store.create('claude', undefined, '미리보기').session;
  const registry = taskRegistry(store);
  const task = registry.ensureTask(bot.id, { kind: 'message', key: 'm:1', title: '미리보기 요청' });
  const save = (name: string, bytes: Uint8Array) => registry.saveDeliverable(bot.id, { task, name, bytes, tool: 'deliver', source: 'deliver' });
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const big = await save('큰 글.txt', Buffer.from(`가${'a'.repeat(70 * 1024)}`));
  const note = await save('메모.md', Buffer.from('# 제목\n본문'));
  const image = await save('그림.png', png);
  const pdf = await save('결과.pdf', Buffer.from('%PDF-1.4 synthetic'));
  const hwp = await registry.fileReceived(bot.id, { turnId: 't', name: '서식.hwpx', bytes: Buffer.from('PK hwpx'), source: '업로드', tool: 'upload' });
  const other = await save('자료.docx', Buffer.from('PK docx'));
  const get = (id: string) => fetch(`${base}/api/cabinet/files/${id}/preview`);

  const text = await get(big.id);
  assert.equal(text.status, 200);
  assert.match(text.headers.get('content-type')!, /^text\/plain/);
  assert.equal(Buffer.byteLength(await text.text()) <= 64 * 1024 + 3, true, 'cut at 64 KiB (a split character becomes one replacement character)');
  assert.equal(await (await get(note.id)).text(), '# 제목\n본문');
  const img = await get(image.id);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), png);
  const doc = await get(pdf.id);
  assert.equal(doc.headers.get('content-type'), 'application/pdf');
  assert.equal(doc.headers.get('x-content-type-options'), 'nosniff');
  for (const id of [hwp.id, other.id]) {
    const refused = await get(id);
    assert.equal(refused.status, 415, id);
    assert.match((await refused.json() as { error: string }).error, /미리보기/);
  }
  assert.equal((await get('00000000-0000-0000-0000-000000000000')).status, 404);
  await rm(registry.absolute(note.path!));
  assert.equal((await get(note.id)).status, 404, 'a file removed from the cabinet is reported, not invented');
});

test('bind ties the turn to the posting bot, and refuses a bot that takes no part in the request', async t => {
  const { store, base } = await served(t);
  const owner = store.create('claude', undefined, '첫 봇').session;
  const other = store.create('claude', undefined, '둘째 봇').session;
  const outsider = store.create('claude', undefined, '외부 봇').session;
  const registry = taskRegistry(store);
  const task = registry.ensureTask(owner.id, { kind: 'mail', key: 'mail:9', title: '공유 요청' });
  registry.ensureTask(other.id, { kind: 'mail', key: 'mail:9', title: '공유 요청' });
  registry.bindTurn('seed', task.id, other.id);
  const post = (body: object) => fetch(`${base}/api/cabinet/tasks/${task.id}/bind`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ turnId: 'turn-1' })).status, 400, 'sessionId is required');
  assert.equal((await post({ turnId: 'turn-1', sessionId: outsider.id })).status, 403);
  assert.equal((await post({ turnId: 'turn-1', sessionId: other.id })).status, 200);
  assert.equal(store.db.prepare('SELECT owner FROM cabinet_turns WHERE turn_id = ?').get('turn-1')!.owner, other.id);
});

test('a successful send of a registered file marks its request delivered with the sent text; failed sends and closed requests are left alone', async t => {
  const { store, context } = await fixture(t);
  const bridge = createToolBridge(context);
  t.after(() => bridge.close());
  const bot = store.create('claude', undefined, '전달').session;
  const registry = taskRegistry(store);
  const task = registry.ensureTask(bot.id, { kind: 'message', key: 'm:2', title: '보낼 요청' });
  const done = registry.ensureTask(bot.id, { kind: 'message', key: 'm:3', title: '끝난 요청' });
  const first = await registry.saveDeliverable(bot.id, { task, name: '결과.txt', bytes: Buffer.from('결과'), tool: 'deliver', source: 'deliver' });
  const closed = await registry.saveDeliverable(bot.id, { task: done, name: '끝.txt', bytes: Buffer.from('끝'), tool: 'deliver', source: 'deliver' });
  registry.updateTask(done.id, { status: 'done' }, { actor: 'user', reason: '직접 변경' });
  let fail = false;
  context.tools.set('send_probe', { name: 'send_probe', description: 'probe', risk: 'write', sends: ['attachments'], inputSchema: { type: 'object' }, async execute() { return { content: [{ type: 'text', text: fail ? 'no' : 'sent' }], ...(fail ? { isError: true } : {}) }; } });
  const run = bridge.openRun(bot.id, 'turn-send', new AbortController().signal);
  t.after(() => run.close());
  let id = 0;
  const send = (input: Record<string, unknown>) => run.handle({ type: 'bridge-request', id: `s${id++}`, capability: run.capability, method: 'call', tool: 'send_probe', input });

  fail = true;
  await send({ attachments: [`deliverable:${first.id}`], body: '실패한 초안' });
  assert.equal(registry.task(task.id)!.status, 'in_progress', 'a failed send delivers nothing');
  fail = false;
  await send({ attachments: [], body: '첨부 없음' });
  assert.equal(registry.task(task.id)!.status, 'in_progress', 'a send without a registered file is not a delivery');
  await send({ attachments: [`deliverable:${first.id}`], body: '결과 보냅니다.' });
  assert.equal(registry.task(task.id)!.status, 'delivered');
  assert.equal(registry.task(task.id)!.replyDraft, '결과 보냅니다.');
  assert.match(await readFile(path.join(store.cabinetRoot, task.folder, '요청.md'), 'utf8'), /전달함/);
  await send({ attachments: [`deliverable:${closed.id}`], text: '완료 건' });
  assert.equal(registry.task(done.id)!.status, 'done', 'a request the user closed stays done');
  assert.equal(registry.task(done.id)!.replyDraft, '완료 건');
});

test('deliver files under the named request of this bot and refuses another bot\'s request', async t => {
  const { store, context } = await fixture(t);
  const bridge = createToolBridge(context);
  t.after(() => bridge.close());
  const bot = store.create('claude', undefined, '봇 A').session;
  const other = store.create('claude', undefined, '봇 B').session;
  const registry = taskRegistry(store);
  const mine = registry.ensureTask(bot.id, { kind: 'message', key: 'm:a', title: '내 요청' });
  const theirs = registry.ensureTask(other.id, { kind: 'message', key: 'm:b', title: '남의 요청' });
  await writeFile(path.join(store.workspace(bot.id), 'r.txt'), '결과');
  const deliver = (task: unknown) => context.tools.get('deliver')!.execute({ path: 'r.txt', ...(task === undefined ? {} : { task }) }, { sessionId: bot.id, turnId: 'turn-x', signal: new AbortController().signal });
  const filed = JSON.parse(((await deliver(mine.id)).content[0] as { text: string }).text) as { ref: string };
  assert.equal(registry.file(filed.ref.slice('deliverable:'.length))!.taskId, mine.id);
  await assert.rejects(deliver(theirs.id), (error: unknown) => error instanceof FeatureError && error.status === 403);
  await assert.rejects(deliver('missing'), (error: unknown) => error instanceof FeatureError && error.status === 404);
  assert.equal(registry.detail(theirs.id)!.files.length, 0);
});

test('requests_search finds earlier requests of every bot by title, mail key or file name, with status and files', async t => {
  const { store, context } = await fixture(t);
  const mailBot = store.create('claude', undefined, '메일 비서').session;
  const other = store.create('claude', undefined, '두레이').session;
  const registry = taskRegistry(store);
  const first = registry.ensureTask(mailBot.id, { kind: 'mail', key: 'mail:111', title: '[과총] 정책 제안서 제출 요청' });
  await registry.saveDeliverable(mailBot.id, { task: first, name: '정책제안서_KIST.hwpx', bytes: Buffer.from('v1'), tool: 'deliver', source: 'deliver' });
  registry.updateTask(first.id, { status: 'delivered', replyDraft: 'https://dooray/draft/1' }, { actor: `bot:${mailBot.id}`, reason: '회신 보냄' });
  registry.ensureTask(other.id, { kind: 'message', key: 'turn:y', title: '주간 보고' });
  const search = async (input: Record<string, unknown>) => JSON.parse(((await context.tools.get('requests_search')!.execute(input, { sessionId: other.id, turnId: 't', signal: new AbortController().signal })).content[0] as { text: string }).text);

  const found = await search({ query: '과총 제안서' });
  assert.deepEqual(found.requests.map((item: { title: string; bot: string; status: string; replyDraft: string }) => [item.title, item.bot, item.status, item.replyDraft]), [['[과총] 정책 제안서 제출 요청', '메일 비서', 'delivered', 'https://dooray/draft/1']]);
  assert.deepEqual([found.requests[0].received, found.requests[0].deliverables, found.requests[0].thisRequest], [[], ['정책제안서_KIST.hwpx'], undefined]);
  assert.equal((await search({ query: 'mail:111' })).requests.length, 1);
  assert.equal((await search({ query: 'kist.hwpx' })).requests.length, 1, 'file names match, case-insensitive');
  assert.equal((await search({ query: '과총', status: 'in_progress' })).requests.length, 0);
  const recent = await search({ limit: 1 });
  assert.equal(recent.requests.length, 1);
  assert.equal(recent.hasMore, true);

  // A request with a folder of examples lists names only, capped; the request this turn works on is marked.
  const current = registry.ensureTask(other.id, { kind: 'mail', key: 'mail:222', title: 'RFP 초안 요청' });
  registry.bindTurn('t', current.id, other.id);
  for (let index = 0; index < 25; index++) await registry.fileReceived(other.id, { task: current, name: `예시 ${index}.hwp`, bytes: Buffer.from(`e${index}`), source: 'test', tool: 'test', workspacePath: `in/RFP 초안 요청/예시/예시 ${index}.hwp`, cabinet: false });
  const own = (await search({ query: 'mail:222' })).requests[0];
  assert.deepEqual([own.thisRequest, own.received.length, own.received[0], own.moreFiles, own.deliverables], [true, 20, '예시 0.hwp', 5, []]);
  assert.doesNotMatch(JSON.stringify(own), /workspacePath|in\/RFP/, 'no workspace paths of another bot');
  assert.equal((await search({ query: '예시 24.hwp' })).requests.length, 1, 'a name past the cap still matches');

  // A shared request names every bot that filed in it, and a chat day folder is where results land, not this turn's request.
  await registry.saveDeliverable(other.id, { task: first, name: '추가.txt', bytes: Buffer.from('x'), tool: 'deliver', source: 'deliver' });
  assert.equal((await search({ query: 'mail:111' })).requests[0].bot, '메일 비서, 두레이');
  assert.equal((await search({ query: '두레이 mail:111' })).requests.length, 1, 'a participating bot name matches');
  await registry.saveDeliverable(other.id, { turnId: 't9', name: '채팅.txt', bytes: Buffer.from('c'), tool: 'deliver', source: 'deliver' });
  const chatTurn = JSON.parse(((await context.tools.get('requests_search')!.execute({ query: '채팅.txt' }, { sessionId: other.id, turnId: 't9', signal: new AbortController().signal })).content[0] as { text: string }).text);
  assert.deepEqual([chatTurn.requests.length, chatTurn.requests[0].thisRequest], [1, undefined]);
});

test('the user changes a status through PATCH: recorded as 나 with the given or default reason, and shown in the detail history', async t => {
  const { store, base } = await served(t);
  const bot = store.create('claude', undefined, '두레이 봇').session;
  const registry = taskRegistry(store);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:1', title: '공문' });
  const patch = (body: object) => fetch(`${base}/api/cabinet/tasks/${task.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await patch({ status: 'done', reason: 7 })).status, 400);
  assert.equal((await patch({ status: 'in_progress' })).status, 200);
  assert.equal((await patch({ status: 'done', reason: '이미 처리함' })).status, 200);
  assert.equal((await patch({ status: 'done' })).status, 200, 'the same status again records nothing');
  const detail = await (await fetch(`${base}/api/cabinet/tasks/${task.id}`)).json() as { history: { actor: string; actorName: string; action: string; from: string | null; to: string | null; reason: string }[] };
  assert.deepEqual(detail.history.map(({ actor, actorName, action, from, to, reason }) => ({ actor, actorName, action, from, to, reason })), [
    { actor: `bot:${bot.id}`, actorName: '두레이 봇', action: 'created', from: null, to: 'received', reason: '메일 받음' },
    { actor: 'user', actorName: '나', action: 'status', from: 'received', to: 'in_progress', reason: '직접 변경' },
    { actor: 'user', actorName: '나', action: 'status', from: 'in_progress', to: 'done', reason: '이미 처리함' },
  ]);
});

test('a quiet completed mail turn closes its request and tells the user; other turns are left alone', async t => {
  const { store, base, changes, emit } = await served(t);
  const bot = store.create('claude', undefined, '두레이 봇').session;
  const registry = taskRegistry(store);
  const mail = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:2', title: '결재 알림' });
  const chat = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:z', title: '대화' });
  registry.bindTurn('mail-turn', mail.id, bot.id);
  registry.bindTurn('chat-turn', chat.id, bot.id);
  changes.length = 0;
  emit(bot.id, { type: 'status', status: 'completed', turnId: 'mail-turn' });
  emit(bot.id, { type: 'status', status: 'completed', quiet: true, turnId: 'chat-turn' });
  emit(bot.id, { type: 'status', status: 'completed', quiet: true, turnId: 'unbound' });
  assert.equal(registry.task(mail.id)!.status, 'received', 'a normal completion closes nothing');
  assert.equal(registry.task(chat.id)!.status, 'received', 'only mail requests close');
  assert.deepEqual(changes, []);
  emit(bot.id, { type: 'status', status: 'completed', quiet: true, turnId: 'mail-turn' });
  assert.equal(registry.task(mail.id)!.status, 'done');
  assert.deepEqual(changes, ['cabinet', 'cabinet-sweep']);
  const latest = await (await fetch(`${base}/api/cabinet/sweeps/latest`)).json() as { sweep: { closed: { taskId: string; title: string; ownerTitle: string; reason: string }[] } };
  assert.deepEqual(latest.sweep.closed, [{ taskId: mail.id, title: '결재 알림', ownerTitle: '두레이 봇', reason: '할 일 없는 메일(봇 판단)' }]);
  const history = registry.detail(mail.id)!.history.at(-1)!;
  assert.deepEqual([history.actor, history.actorName, history.from, history.to, history.reason], ['auto', '자동 정리', 'received', 'done', '할 일 없는 메일(봇 판단)']);
  emit(bot.id, { type: 'status', status: 'completed', quiet: true, turnId: 'mail-turn' });
  assert.equal(changes.length, 2, 'an already closed request is not announced again');
});

test('the sweep runs at startup: stale requests close, the user is told, and the latest route returns the record', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'mybot-cabinet-sweep-'));
  const store = new Store(path.join(base, 'data'), { cabinetRoot: path.join(base, 'cabinet') });
  const changes: string[] = [];
  const context = { app: express(), store, tools: new Map(), promptTransforms: new Set(), changed(topic: string) { changes.push(topic); }, onEvent: () => () => {} } as unknown as FeatureContext;
  store.db.exec('CREATE TABLE IF NOT EXISTS preferences_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const bot = store.create('claude', undefined, '두레이 봇').session;
  const registry = taskRegistry(store);
  const old = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:old', title: '오래된 메일' });
  const fresh = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:new', title: '새 메일' });
  const longAgo = new Date(Date.now() - 20 * 86_400_000).toISOString();
  store.db.prepare('UPDATE cabinet_tasks SET updated_at = ? WHERE id = ?').run(longAgo, old.id);
  (context.app as express.Express).use(express.json());
  const cabinet = installCabinet(context);
  const app = context.app as express.Express;
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await cabinet.close(); store.close(); await rm(base, { recursive: true, force: true }); });
  assert.equal(registry.task(old.id)!.status, 'done');
  assert.equal(registry.task(fresh.id)!.status, 'received');
  assert.deepEqual(changes, ['cabinet', 'cabinet-sweep']);
  const latest = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/cabinet/sweeps/latest`)).json() as { sweep: { closed: { reason: string }[] } };
  assert.deepEqual(latest.sweep.closed.map(item => item.reason), ['14일 동안 변화 없음']);
});

test('without anything to close the startup sweep announces nothing and latest is null', async t => {
  const f = await served(t);
  assert.deepEqual(f.changes, []);
  assert.deepEqual(await (await fetch(`${f.base}/api/cabinet/sweeps/latest`)).json(), { sweep: null });
});
