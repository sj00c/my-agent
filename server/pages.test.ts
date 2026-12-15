import test, { mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type SubmitOptions } from './feature-context.js';
import { installPages, MAIL_PAGE_REFUSAL, UNTRUSTED_ACTIONS_REFUSAL } from './pages.js';
import { taskRegistry } from './tasks.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-pages-'));
  const store = new Store(root); const app = express();
  const submissions = new Map<string, SubmitOptions>();
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: turnId => submissions.get(turnId),
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { return { turnId: 'x', queued: false }; }, async approve() { return true; }, async review(input) { return { status: 'allowed', input: input.input }; },
  };
  // The routines the page buttons point at (owned by server/automation.ts in the app).
  store.db.exec(`CREATE TABLE IF NOT EXISTS automation_routines (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, enabled INTEGER NOT NULL, next_run_at TEXT, token_hash TEXT, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS automation_runs (id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL, turn_id TEXT, started_at TEXT NOT NULL)`);
  const bot = store.create('claude', undefined, '보고서 봇').session;
  const other = store.create('claude', undefined, '다른 봇').session;
  store.db.prepare("INSERT INTO automation_routines VALUES ('r-mine', ?, 1, NULL, NULL, '{}'), ('r-other', ?, 1, NULL, NULL, '{}')").run(bot.id, other.id);
  const service = installPages(context);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { mock.timers.reset(); await new Promise<void>(resolve => server.close(() => resolve())); await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (url: string, init?: RequestInit) => fetch(base + url, init);
  const workspaceFile = async (sessionId: string, name: string, content: string | Buffer) => {
    const target = path.join(store.workspace(sessionId), name);
    await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, content);
  };
  const save = (sessionId: string, input: Record<string, unknown>, turnId = 'turn-1') =>
    context.tools.get('page_save')!.execute(input, { sessionId, turnId, signal: new AbortController().signal });
  const saveJson = async (sessionId: string, input: Record<string, unknown>, turnId?: string) => {
    const out = await save(sessionId, input, turnId);
    return JSON.parse((out.content[0] as { text: string }).text) as { pageId: string; version: number; path: string | null };
  };
  return { root, store, bot, other, submissions, request, workspaceFile, save, saveJson, registry: taskRegistry(store) };
}

const status = (expected: number) => (error: unknown) => error instanceof FeatureError && error.status === expected;

test('a new page is a visual file in the day folder; an update on a later day replaces it in place', async t => {
  const { store, bot, workspaceFile, saveJson, registry, request } = await fixture(t);
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-10T03:00:00Z') });
  await workspaceFile(bot.id, 'out/board.html', '<html><body><p data-part="a" data-part-label="요약">v1</p></body></html>');
  const first = await saveJson(bot.id, { path: '/workspace/out/board.html', title: '특허 현황' });
  assert.equal(first.version, 1);
  const page = (await (await request(`/api/pages/${first.pageId}`)).json()).page;
  const folder = registry.task(page.taskId)!.folder;
  assert.equal(path.dirname(page.file.path), folder);
  assert.equal(path.basename(page.file.path), '특허 현황.visual.html');
  assert.match(folder, /^output[\\/]/);
  assert.equal(await readFile(path.join(store.cabinetRoot, page.file.path), 'utf8'), '<html><body><p data-part="a" data-part-label="요약">v1</p></body></html>');

  // Two days later, from a turn bound to a request: still the creation-day folder, the old copy in .이전 판.
  mock.timers.setTime(new Date('2026-12-12T03:00:00Z').getTime());
  const request2 = registry.ensureTask(bot.id, { kind: 'message', key: 'msg:1', title: '현황 요청' });
  registry.bindTurn('turn-2', request2.id, bot.id);
  await workspaceFile(bot.id, 'out/board.html', '<html><body>v2</body></html>');
  const second = await saveJson(bot.id, { path: 'out/board.html', title: '특허 현황', pageId: first.pageId }, 'turn-2');
  assert.equal(second.version, 2);
  const updated = (await (await request(`/api/pages/${first.pageId}`)).json()).page;
  assert.equal(updated.file.path, page.file.path);
  assert.equal(await readFile(path.join(store.cabinetRoot, updated.file.path), 'utf8'), '<html><body>v2</body></html>');
  const previous = await readdir(path.join(store.cabinetRoot, folder, '.이전 판'));
  assert.equal(previous.length, 1);
  const today = registry.taskFor(bot.id, undefined).folder;
  assert.notEqual(today, folder);
  assert.equal(existsSync(path.join(store.cabinetRoot, today, '특허 현황.visual.html')), false, 'nothing lands in today\'s folder');
});

test('a page made in a request-bound turn records the request; a user file with the same name and a cabinet move do not break it', async t => {
  const { store, bot, workspaceFile, saveJson, registry, request } = await fixture(t);
  const day = registry.taskFor(bot.id, undefined);
  await mkdir(path.join(store.cabinetRoot, day.folder), { recursive: true });
  await writeFile(path.join(store.cabinetRoot, day.folder, '주간.visual.html'), 'user file');
  const asked = registry.ensureTask(bot.id, { kind: 'message', key: 'msg:2', title: '주간 보고' });
  registry.bindTurn('turn-r', asked.id, bot.id);
  await workspaceFile(bot.id, 'w.html', '<p>page</p>');
  const saved = await saveJson(bot.id, { path: 'w.html', title: '주간' }, 'turn-r');
  let page = (await (await request(`/api/pages/${saved.pageId}`)).json()).page;
  assert.equal(page.requestTaskId, asked.id);
  assert.equal(page.taskId, day.id, 'the page lives in the day folder, not the request');
  assert.equal(path.basename(page.file.path), '주간 (2).visual.html');
  assert.equal(await readFile(path.join(store.cabinetRoot, day.folder, '주간.visual.html'), 'utf8'), 'user file');

  // The user moves the file inside the cabinet; the registry follows (as a cabinet move does) and the page still opens.
  const moved = path.join(day.folder, 'moved', '주간 (2).visual.html');
  await mkdir(path.join(store.cabinetRoot, day.folder, 'moved'));
  await rename(path.join(store.cabinetRoot, page.file.path), path.join(store.cabinetRoot, moved));
  store.db.prepare('UPDATE cabinet_files SET path = ? WHERE id = ?').run(moved, page.file.fileId);
  page = (await (await request(`/api/pages/${saved.pageId}`)).json()).page;
  assert.equal(page.file.path, moved);
  const visual = await request(`/api/pages/${saved.pageId}/visual`);
  assert.equal(visual.status, 200);
  assert.match(await visual.text(), /&lt;p&gt;page&lt;\/p&gt;/);
});

test('page_save refuses another bot\'s page or routine, non-HTML, oversize, mail turns and button changes from untrusted turns', async t => {
  const { bot, other, submissions, workspaceFile, save, saveJson } = await fixture(t);
  await workspaceFile(bot.id, 'p.html', '<p>x</p>');
  await workspaceFile(other.id, 'p.html', '<p>x</p>');
  const mine = await saveJson(bot.id, { path: 'p.html', title: '내 화면', actions: [{ label: '다시 수집', routineId: 'r-mine' }] });
  await assert.rejects(save(other.id, { path: 'p.html', title: '남의 화면', pageId: mine.pageId }), status(403));
  await assert.rejects(save(bot.id, { path: 'p.html', title: 'x', actions: [{ label: '남의 루틴', routineId: 'r-other' }] }), status(400));
  await workspaceFile(bot.id, 'p.txt', 'text');
  await assert.rejects(save(bot.id, { path: 'p.txt', title: 'x' }), status(400));
  await workspaceFile(bot.id, 'big.html', Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
  await assert.rejects(save(bot.id, { path: 'big.html', title: 'x' }), status(400));
  await workspaceFile(bot.id, 'bin.html', Buffer.from([0xff, 0xfe, 0x00, 0x81]));
  await assert.rejects(save(bot.id, { path: 'bin.html', title: 'x' }), status(400));

  submissions.set('mail-turn', { source: 'mail' });
  await assert.rejects(save(bot.id, { path: 'p.html', title: 'x' }, 'mail-turn'), (error: unknown) => error instanceof FeatureError && error.status === 403 && error.message === MAIL_PAGE_REFUSAL);

  submissions.set('event-turn', { source: 'routine', untrustedInput: true });
  await assert.rejects(save(bot.id, { path: 'p.html', title: '내 화면', pageId: mine.pageId, actions: [] }, 'event-turn'),
    (error: unknown) => error instanceof FeatureError && error.status === 403 && error.message === UNTRUSTED_ACTIONS_REFUSAL);
  // The same turn may still update the content while keeping the buttons.
  const kept = await saveJson(bot.id, { path: 'p.html', title: '내 화면', pageId: mine.pageId }, 'event-turn');
  assert.equal(kept.version, 2);
});

test('the page frame runs scripts only in an opaque origin with no network, and the srcdoc is escaped', async t => {
  const { bot, workspaceFile, saveJson, request } = await fixture(t);
  await workspaceFile(bot.id, 'v.html', '<html><head></head><body><script>fetch("/api/sessions")</script>"quote"</body></html>');
  const { pageId } = await saveJson(bot.id, { path: 'v.html', title: '보안' });
  const response = await request(`/api/pages/${pageId}/visual?theme=dark`);
  const policy = response.headers.get('content-security-policy')!;
  assert.match(policy, /^sandbox allow-scripts;/);
  for (const forbidden of ['allow-same-origin', 'allow-top-navigation', 'allow-popups', 'allow-forms']) assert.equal(policy.includes(forbidden), false, forbidden);
  assert.match(policy, /connect-src 'none'/);
  assert.match(policy, /frame-ancestors 'self'/);
  assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN', 'only this app may embed the page');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const html = await response.text();
  assert.match(html, /<iframe id="visual" title="visual document" sandbox="allow-scripts" srcdoc="/);
  assert.equal(html.includes('<script>fetch'), false, 'the page source only appears escaped inside srcdoc');
  assert.match(html, /&quot;quote&quot;/);
});

test('renaming changes only the shown title; deleting the bot keeps the page and its file', async t => {
  const { store, bot, workspaceFile, saveJson, request } = await fixture(t);
  await workspaceFile(bot.id, 'k.html', '<p>keep</p>');
  const { pageId } = await saveJson(bot.id, { path: 'k.html', title: '원래 제목' });
  const renamed = await request(`/api/pages/${pageId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '새 제목' }) });
  assert.equal(renamed.status, 200);
  const page = (await renamed.json()).page;
  assert.equal(page.title, '새 제목');
  assert.equal(path.basename(page.file.path), '원래 제목.visual.html');
  assert.equal((await request(`/api/pages/${pageId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '' }) })).status, 400);

  store.deleteIdle(bot.id);
  const after = (await (await request(`/api/pages/${pageId}`)).json()).page;
  assert.equal(after.sessionId, null);
  assert.equal(after.title, '새 제목');
  assert.ok(existsSync(path.join(store.cabinetRoot, after.file.path)));
  assert.equal((await (await request('/api/pages')).json()).pages.length, 1);
});
