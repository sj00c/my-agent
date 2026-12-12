import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { installCabinet, SKILL_NOTE } from './cabinet-service.js';
import type { FeatureContext } from './feature-context.js';
import { FeatureError } from './feature-context.js';
import { Store } from './store.js';
import { createToolBridge } from './tool-bridge.js';
import { fileLegacy } from './storage-migration.js';
import { taskRegistry } from './tasks.js';

async function fixture(t: TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), 'mybot-cabinet-service-'));
  const store = new Store(path.join(base, 'data'), { cabinetRoot: path.join(base, 'cabinet') });
  const context = {
    app: express(), store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: () => undefined, changed() {}, submission: () => undefined, onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('no models'); }, async approve() { return true; }, async review(request: { input: unknown }) { return { status: 'allowed', input: request.input }; },
  } as unknown as FeatureContext;
  store.db.exec('CREATE TABLE IF NOT EXISTS preferences_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  (context.app as express.Express).use(express.json());
  const cabinet = installCabinet(context);
  t.after(async () => { await cabinet.close(); store.close(); await rm(base, { recursive: true, force: true }); });
  return { store, context, cabinet };
}

test('prepare appends the 서류함 note to file-handling skills once, after legacy filing', async t => {
  const { store, cabinet } = await fixture(t);
  store.db.exec('CREATE TABLE IF NOT EXISTS automation_skills (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, data TEXT NOT NULL)');
  for (const name of ['form', 'mail', 'research']) store.db.prepare('INSERT INTO automation_skills VALUES (?, ?, ?)').run(name, name, JSON.stringify({ id: name, name, instructions: `${name} 지침` }));
  const instructions = (name: string) => (JSON.parse((store.db.prepare('SELECT data FROM automation_skills WHERE id = ?').get(name) as { data: string }).data) as { instructions: string }).instructions;

  await cabinet.prepare();
  assert.equal(instructions('form'), 'form 지침', 'skills wait until legacy filing has finished');
  await fileLegacy(store);
  await cabinet.prepare();
  assert.equal(instructions('form'), `form 지침${SKILL_NOTE}`);
  assert.equal(instructions('mail'), `mail 지침${SKILL_NOTE}`);
  assert.equal(instructions('research'), 'research 지침', 'other skills are untouched');
  store.db.exec('PRAGMA user_version = 3');
  await cabinet.prepare();
  assert.equal(instructions('form'), `form 지침${SKILL_NOTE}`, 'never appended twice');
});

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
  await writeFile(path.join(store.cabinetRoot, task.folder, '결과물', '.x.txt.partial'), 'torn');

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
  registry.updateTask(done.id, { status: 'done' });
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
  registry.updateTask(first.id, { status: 'delivered', replyDraft: 'https://dooray/draft/1' });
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
