import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type SubmitOptions, type ToolResult } from './feature-context.js';
import type { SessionEvent } from '../shared/types.js';
import { ensureInboxBot, findInboxBot, installProduct } from './product.js';
import type { Provider } from '../shared/types.js';
import type { Skill } from '../shared/automation.js';
import { installAutomation } from './automation.js';
import type { BuiltinSkill } from './builtin-skills.js';
import { builtinHash } from './skill-origin.js';
import { taskRegistry } from './tasks.js';
import { sha256 } from './cabinet.js';

async function fixture(t: TestContext, beforeMigration?: (store: Store, sessionId: string) => void, options: { automation?: boolean; builtinSkills?: readonly BuiltinSkill[]; providerConfigured?: (provider: Provider) => Promise<boolean> } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-product-'));
  const store = new Store(root); const app = express(); app.use(express.json({ limit: '1mb' }));
  const busy = new Set<string>();
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: id => busy.has(id),
    async submit() { throw new Error('This fixture does not run an SDK.'); }, async approve() { return false; }, async review() { return { status: 'denied', input: {} }; },
  };
  // Create sessions before migration: migration must not rewrite their state/history.
  const a = store.create('claude', 'sonnet', 'Existing bot').session;
  const b = store.create('codex', undefined, 'Other bot').session;
  const original = store.append(a.id, 'old-turn', { type: 'user', text: 'Existing conversation body' });
  store.append(a.id, 'old-turn', { type: 'session', sdkSessionId: 'existing-sdk-session' });
  beforeMigration?.(store, a.id);
  const service = installProduct(context, { providerConfigured: options.providerConfigured });
  const automation = options.automation ? installAutomation(context, { builtinSkills: options.builtinSkills ?? [] }) : undefined;
  // Mirrors server/index.ts: body-parser limit errors carry their own HTTP status.
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 'status' in error && typeof error.status === 'number' ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await automation?.close(); await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (url: string, method = 'GET', body?: unknown) => fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const upload = (url: string, bytes: Uint8Array | string) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from(bytes) });
  return { root, store, a, b, original, context, busy, request, upload };
}

async function reloadAutomation(context: FeatureContext, builtinSkills: readonly BuiltinSkill[], builtinEarlier?: Readonly<Record<string, readonly string[]>>): Promise<{ skills: Skill[]; builtinIds: string[] }> {
  const app = express();
  app.use(express.json());
  const service = installAutomation({ ...context, app, tools: new Map() }, { builtinSkills, ...(builtinEarlier ? { builtinEarlier } : {}) });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = await fetch(`${base}/api/skills`);
    return await response.json() as { skills: Skill[]; builtinIds: string[] };
  } finally {
    await service.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

test('product migration preserves original conversations and remains additive on reinstall', async t => {
  const { store, a, b, original, context, request } = await fixture(t);
  const roster = await (await request('/api/product/bots')).json();
  assert.equal(roster.bots.length, 2);
  assert.equal(store.get(a.id)?.sdkSessionId, 'existing-sdk-session');
  assert.equal(store.get(b.id)?.title, 'Other bot');
  assert.deepEqual(store.events(a.id)[0], original);
  await request(`/api/product/bots/${a.id}`, 'PATCH', { label: 'Retained label', pinned: true });
  const second = installProduct({ ...context, app: express() });
  await second.close();
  assert.equal(store.db.prepare('SELECT label FROM product_profiles WHERE session_id=?').get(a.id)?.label, 'Retained label');
  assert.deepEqual(store.events(a.id)[0], original);
});

test('a quiet run adds nothing to the unread count, an audible reply does', async t => {
  const { store, a, request } = await fixture(t);
  const unread = async () => ((await (await request('/api/product/bots')).json()).bots as { id: string; profile: { unreadCount: number } }[]).find(bot => bot.id === a.id)?.profile.unreadCount;
  assert.equal(await unread(), 0);
  store.append(a.id, 'quiet', { type: 'text', messageId: 'q', mode: 'delta', text: 'NO_REPORT' });
  store.append(a.id, 'quiet', { type: 'status', status: 'completed', quiet: true });
  assert.equal(await unread(), 0);
  store.append(a.id, 'review', { type: 'text', messageId: 'question', mode: 'delta', text: '검토 필요' });
  store.append(a.id, 'review', { type: 'status', status: 'completed', silent: true });
  assert.equal(await unread(), 0);
  store.append(a.id, 'report', { type: 'text', messageId: 'm', mode: 'delta', text: 'One reply arrived.' });
  assert.equal(await unread(), 1);
  await request(`/api/product/bots/${a.id}/read`, 'POST', {});
  assert.equal(await unread(), 0);
});

test('roster preview names a routine run, marks automatic turns and skips quiet runs', async t => {
  const { store, a, request } = await fixture(t);
  const preview = async () => ((await (await request('/api/product/bots')).json()).bots as { id: string; preview?: { text: string; role: string } }[]).find(bot => bot.id === a.id)?.preview;
  store.append(a.id, 'report', { type: 'user', text: 'Long routine instructions', source: 'routine', label: 'Reply watch' });
  const routine = await preview(); assert.equal(routine?.text, '자동화 · Reply watch'); assert.equal(routine?.role, 'incoming');
  store.append(a.id, 'report', { type: 'text', messageId: 'm', mode: 'delta', text: 'One reply arrived.' });
  store.append(a.id, 'quiet', { type: 'user', text: 'Long routine instructions', source: 'routine', label: 'Reply watch' });
  store.append(a.id, 'quiet', { type: 'text', messageId: 'q', mode: 'delta', text: 'NO_REPORT' });
  store.append(a.id, 'quiet', { type: 'status', status: 'completed', quiet: true });
  assert.equal((await preview())?.text, 'One reply arrived.');
  store.append(a.id, 'typed', { type: 'user', text: 'Typed by me' });
  assert.equal((await preview())?.role, 'user');
});

test('deletion requires exact confirmation, rejects busy bots and removes only selected owned data', async t => {
  const { store, a, b, busy, request, context } = await fixture(t);
  await writeFile(path.join(store.workspace(a.id), 'selected.txt'), 'selected');
  await writeFile(path.join(store.workspace(b.id), 'other.txt'), 'unrelated');
  await request(`/api/product/bots/${a.id}/memories`, 'POST', { text: 'private fact' });
  assert.equal((await request(`/api/product/bots/${a.id}`, 'DELETE', { confirm: 'wrong', deleteFiles: true })).status, 400);
  busy.add(a.id);
  assert.equal((await request(`/api/product/bots/${a.id}`, 'DELETE', { confirm: a.id, deleteFiles: true })).status, 409);
  busy.delete(a.id);
  const cleaned: string[] = []; context.beforeDeleteSession.add(id => { cleaned.push(id); });
  const response = await request(`/api/product/bots/${a.id}`, 'DELETE', { confirm: a.id, deleteFiles: true });
  assert.equal(response.status, 200); assert.deepEqual(cleaned, [a.id]);
  assert.equal(store.get(a.id), undefined);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM product_memories WHERE session_id=?').get(a.id)?.count, 0);
  await assert.rejects(readFile(path.join(store.workspace(a.id), 'selected.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(store.workspace(b.id), 'other.txt'), 'utf8'), 'unrelated');
  assert.ok(store.get(b.id));
});

test('delete refuses a selected session directory redirected outside its owned directory', async t => {
  const { root, store, a, b, request } = await fixture(t);
  await writeFile(path.join(store.workspace(b.id), 'keep.txt'), 'keep');
  await rm(path.join(root, 'sessions', a.id), { recursive: true });
  await symlink(path.join(root, 'sessions', b.id), path.join(root, 'sessions', a.id));
  assert.equal((await request(`/api/product/bots/${a.id}`, 'DELETE', { confirm: a.id, deleteFiles: true })).status, 400);
  assert.ok(store.get(a.id)); assert.equal(await readFile(path.join(store.workspace(b.id), 'keep.txt'), 'utf8'), 'keep');
});

test('search matches assembled message bodies, literal SQL wildcards, links and filenames across sessions', async t => {
  const { store, a, b, request } = await fixture(t);
  store.append(a.id, 'stream', { type: 'text', messageId: 'm', mode: 'delta', text: 'discarded needle' });
  store.append(a.id, 'stream', { type: 'text', messageId: 'm', mode: 'replace', text: 'split ' });
  store.append(a.id, 'stream', { type: 'text', messageId: 'm', mode: 'delta', text: 'needle https://example.test/needle' });
  store.append(b.id, 'other', { type: 'user', text: 'literal 100%_value' });
  await writeFile(path.join(store.workspace(b.id), 'needle-report.txt'), 'file content is not indexed');
  const result = await (await request('/api/search?q=needle&limit=9')).json();
  assert.ok(result.results.some((item: { kind: string; sessionId: string }) => item.kind === 'file' && item.sessionId === b.id));
  assert.ok(result.results.some((item: { kind: string }) => item.kind === 'link'));
  const phrase = await (await request('/api/search?q=split%20needle')).json(); assert.ok(phrase.results.length);
  const replaced = await (await request('/api/search?q=discarded')).json(); assert.deepEqual(replaced.results, []);
  const wildcard = await (await request('/api/search?q=%25_')).json(); assert.equal(wildcard.results.length, 1);
  const injection = await (await request('/api/search?q=%27%20OR%201%3D1--')).json(); assert.deepEqual(injection.results, []);
  const bounded = await (await request('/api/search?q=needle&limit=1')).json(); assert.equal(bounded.results.length, 1);
});

test('deletion reserves the bot throughout asynchronous dependency cleanup', async t => {
  const { a, store, context, request } = await fixture(t);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  context.beforeDeleteSession.add(async () => { entered(); await gate; });
  const deleting = request(`/api/product/bots/${a.id}`, 'DELETE', { confirm: a.id });
  await started;
  try {
    assert.equal(context.deletingSessions.has(a.id), true);
    assert.ok(store.get(a.id));
    assert.equal((await request(`/api/product/bots/${a.id}`, 'PATCH', { title: 'Racing update' })).status, 409);
    assert.equal((await request(`/api/product/bots/${a.id}/memories`, 'POST', { text: 'Racing memory' })).status, 409);
    assert.equal((await request(`/api/product/bots/${a.id}`, 'DELETE', { confirm: a.id })).status, 409);
  } finally { release(); }
  assert.equal((await deleting).status, 200);
  assert.equal(context.deletingSessions.has(a.id), false);
  assert.equal(store.get(a.id), undefined);
});

test('failed dependency cleanup releases the deletion reservation without deleting the bot', async t => {
  const { a, store, context, request } = await fixture(t);
  context.beforeDeleteSession.add(async () => { throw new FeatureError(409, 'A dependency is still active.'); });
  assert.equal((await request(`/api/product/bots/${a.id}`, 'DELETE', { confirm: a.id })).status, 409);
  assert.equal(context.deletingSessions.has(a.id), false);
  assert.ok(store.get(a.id));
  assert.equal((await request(`/api/product/bots/${a.id}`, 'PATCH', { title: 'Still available' })).status, 200);
});

test('memory tier migration preserves pre-tier facts and instructions as profile entries', async t => {
  const { a, store, request } = await fixture(t, (existing, id) => {
    existing.db.exec(`CREATE TABLE product_memories(id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    existing.db.prepare('INSERT INTO product_memories VALUES (?,?,?,?,?,?,?)').run('old-memory', id, 'instruction', 'Keep existing role', 'user:explicit', '2026-01-01', '2026-01-01');
  });
  const result = await (await request(`/api/product/bots/${a.id}/memories`)).json();
  assert.equal(result.memories[0].tier, 'profile');
  assert.equal(result.memories[0].kind, 'instruction');
  assert.equal(result.memories[0].text, 'Keep existing role');
  assert.equal(store.get(a.id)?.sdkSessionId, 'existing-sdk-session');
  const updated = await request(`/api/product/bots/${a.id}/memories/old-memory`, 'PATCH', { tier: 'log' });
  assert.equal(updated.status, 200);
  assert.equal(store.db.prepare('SELECT tier FROM product_memories WHERE id=?').get('old-memory')?.tier, 'log');
});

test('avatar shape/color migration keeps existing profiles with empty defaults', async t => {
  const { a, store, request } = await fixture(t, (existing, id) => {
    existing.db.exec(`CREATE TABLE product_sections(id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE product_profiles(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      label TEXT NOT NULL DEFAULT '', avatar TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#808080',
      section_id TEXT REFERENCES product_sections(id) ON DELETE SET NULL, pinned INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0, last_read_event INTEGER NOT NULL DEFAULT 0)`);
    existing.db.prepare('INSERT INTO product_profiles(session_id,label,avatar,color,pinned) VALUES (?,?,?,?,1)').run(id, 'Legacy label', 'AI', '#ff6700');
  });
  const { bot } = await (await request(`/api/product/bots/${a.id}`)).json();
  assert.deepEqual({ label: bot.profile.label, avatar: bot.profile.avatar, color: bot.profile.color, pinned: bot.profile.pinned }, { label: 'Legacy label', avatar: 'AI', color: '#ff6700', pinned: true });
  assert.deepEqual([bot.profile.avatarShape, bot.profile.avatarFace, bot.profile.avatarColor], ['', '', '']);
  const updated = await (await request(`/api/product/bots/${a.id}`, 'PATCH', { avatarShape: 'acorn', avatarFace: 'wink', avatarColor: 'violet' })).json();
  assert.deepEqual({ shape: updated.bot.profile.avatarShape, face: updated.bot.profile.avatarFace, color: updated.bot.profile.avatarColor, label: updated.bot.profile.label }, { shape: 'acorn', face: 'wink', color: 'violet', label: 'Legacy label' });
  assert.deepEqual({ ...store.db.prepare('SELECT avatar_shape,avatar_face,avatar_color FROM product_profiles WHERE session_id=?').get(a.id) }, { avatar_shape: 'acorn', avatar_face: 'wink', avatar_color: 'violet' });
  const reset = await (await request(`/api/product/bots/${a.id}`, 'PATCH', { avatarShape: '', avatarFace: '', avatarColor: '' })).json();
  assert.deepEqual([reset.bot.profile.avatarShape, reset.bot.profile.avatarFace, reset.bot.profile.avatarColor], ['', '', '']);
});

test('stored avatar values this app no longer draws read back as the automatic look', async t => {
  const { a, store, request } = await fixture(t);
  store.db.prepare("UPDATE product_profiles SET avatar_shape='cloud',avatar_face='grin',avatar_color='gray' WHERE session_id=?").run(a.id);
  const { bot } = await (await request(`/api/product/bots/${a.id}`)).json();
  assert.deepEqual([bot.profile.avatarShape, bot.profile.avatarFace, bot.profile.avatarColor], ['', '', '']);
});

test('unknown avatar shapes and colors are rejected without changing the profile', async t => {
  const { a, request } = await fixture(t);
  await request(`/api/product/bots/${a.id}`, 'PATCH', { avatarShape: 'bell', avatarFace: 'keen', avatarColor: 'green' });
  for (const body of [{ avatarShape: 'cloud' }, { avatarShape: 'circle' }, { avatarShape: 3 }, { avatarShape: null }, { avatarFace: 'grin' }, { avatarFace: 'Wink' }, { avatarColor: '#ff0000' }, { avatarColor: 'Green' }, { avatarColor: 'gray' }, { avatarShape: 'twin', avatarColor: 'teal' }]) {
    const response = await request(`/api/product/bots/${a.id}`, 'PATCH', body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.match((await response.json()).error, /Unknown avatar/);
  }
  const { bot } = await (await request(`/api/product/bots/${a.id}`)).json();
  assert.deepEqual([bot.profile.avatarShape, bot.profile.avatarFace, bot.profile.avatarColor], ['bell', 'keen', 'green']);
});

test('a template saved with avatar values this app does not draw imports with the automatic look', async t => {
  const { request, upload } = await fixture(t, undefined, { automation: true });
  const recipe = { ...plannerRecipe, skills: [], routines: [], profile: { ...plannerRecipe.profile, avatarShape: 'cloud', avatarFace: 'grin', avatarColor: 'gray' } };
  const imported = await upload('/api/product/templates/import?name=old.json', JSON.stringify(recipe));
  assert.equal(imported.status, 201);
  const id = (await imported.json()).template.id as string;
  const { preview } = await (await request(`/api/product/templates/${id}/revisions/1/preview`)).json();
  const created = await request(`/api/product/templates/${id}/revisions/1/create`, 'POST', { expected: { skills: preview.skills.map((skill: { installName: string }) => skill.installName) } });
  assert.equal(created.status, 201);
  const { bot } = await created.json();
  assert.deepEqual([bot.profile.label, bot.profile.avatarShape, bot.profile.avatarFace, bot.profile.avatarColor], ['Planner', '', '', '']);
});


/** A recipe with memories, two skills and two routines, standing in for the templates users save or import. */
const plannerRecipe = {
  format: 'my-bot-template', version: 2, title: '하루 계획 비서', description: 'Plans the day', category: 'productivity', provider: 'claude',
  profile: { label: 'Planner', avatar: '📅', color: '#3b6ea8' },
  memories: [
    { kind: 'instruction', tier: 'profile', text: '계획은 한국어로, 가장 중요한 일 3가지를 먼저 제시한다.' },
    { kind: 'instruction', tier: 'profile', text: '모르는 일정을 지어내지 않는다.' },
    { kind: 'instruction', tier: 'profile', text: '반복되는 선호는 저장할지 먼저 묻는다.' },
  ],
  skills: [
    { name: 'plan-day', instructions: '오늘의 계획을 세운다.', requirements: '', approvalBoundaries: '' },
    { name: 'review-day', instructions: '하루를 회고한다.', requirements: '', approvalBoundaries: '' },
  ],
  routines: [
    { name: '평일 아침 계획', prompt: '/plan-day 오늘 아침 계획을 세워 주세요.', schedule: { kind: 'cron', expression: '30 8 * * 1-5', timezone: 'Asia/Seoul' } },
    { name: '평일 저녁 회고', prompt: '/review-day 오늘 하루를 정리해 주세요.', schedule: { kind: 'cron', expression: '0 18 * * 1-5', timezone: 'Asia/Seoul' } },
  ],
  connectors: [], references: [],
};
async function importPlanner(upload: (url: string, bytes: Uint8Array | string) => Promise<Response>): Promise<string> {
  const response = await upload('/api/product/templates/import?name=planner.json', JSON.stringify(plannerRecipe));
  assert.equal(response.status, 201);
  return (await response.json()).template.id as string;
}

test('creating from a template installs exactly the previewed memories, bot-local skills and paused routines', async t => {
  const { store, request, upload } = await fixture(t, undefined, { automation: true });
  assert.deepEqual((await (await request('/api/product/templates')).json()).templates, [], 'no template ships with the app');
  const id = await importPlanner(upload);
  assert.equal((await request('/api/skills', 'POST', { name: 'plan-day', instructions: 'Existing user skill' })).status, 201);
  const { preview } = await (await request(`/api/product/templates/${id}/revisions/1/preview`)).json();
  assert.deepEqual(preview.skills.map((skill: { installName: string }) => skill.installName), ['plan-day-2', 'review-day']);
  assert.ok(preview.routines.every((routine: { prompt: string }) => !routine.prompt.startsWith('/plan-day ')), 'routine prompts follow renamed skills');
  const stale = await request(`/api/product/templates/${id}/revisions/1/create`, 'POST', { expected: { skills: ['plan-day', 'review-day'] } });
  assert.equal(stale.status, 409);
  assert.equal(store.list().length, 2, 'a rejected install creates no bot');
  const created = await request(`/api/product/templates/${id}/revisions/1/create`, 'POST', { title: 'My planner', expected: { skills: preview.skills.map((skill: { installName: string }) => skill.installName) } });
  assert.equal(created.status, 201);
  const { bot, install } = await created.json();
  assert.equal(bot.title, 'My planner'); assert.equal(bot.profile.label, preview.profile.label);
  assert.deepEqual({ templateId: install.templateId, revision: install.revision, state: install.state }, { templateId: id, revision: 1, state: 'installed' });
  const memories = (await (await request(`/api/product/bots/${bot.id}/memories`)).json()).memories.filter((item: { sessionId: string | null }) => item.sessionId === bot.id);
  assert.deepEqual(memories.map((item: { text: string }) => item.text).sort(), preview.memories.map((item: { text: string }) => item.text).sort());
  const skills = (await (await request(`/api/skills?sessionId=${bot.id}`)).json()).skills.filter((skill: { sessionIds: string[] | null }) => skill.sessionIds !== null);
  assert.deepEqual(skills.map((skill: { name: string }) => skill.name).sort(), ['plan-day-2', 'review-day']);
  assert.ok(skills.every((skill: { sessionIds: string[] }) => skill.sessionIds.length === 1 && skill.sessionIds[0] === bot.id));
  const routines = (await (await request(`/api/routines?sessionId=${bot.id}`)).json()).routines;
  assert.equal(routines.length, preview.routines.length);
  assert.ok(routines.every((routine: { enabled: boolean; nextRunAt: string | null }) => !routine.enabled && routine.nextRunAt === null), 'template routines are installed paused');
  assert.ok(routines.some((routine: { prompt: string }) => routine.prompt.startsWith('/plan-day-2 ')));
});

test('template install over the memory limit is refused without leaving a partial bot', async t => {
  const { root, store, request, upload } = await fixture(t, undefined, { automation: true });
  const id = await importPlanner(upload);
  const insert = store.db.prepare("INSERT INTO product_memories(id,session_id,kind,tier,text,source,created_at,updated_at) VALUES (?,NULL,'fact','profile',?,'test',?,?)");
  for (let index = 0; index < 199; index++) insert.run(`global-${index}`, `global fact ${index}`, new Date().toISOString(), new Date().toISOString());
  const { preview } = await (await request(`/api/product/templates/${id}/revisions/1/preview`)).json();
  assert.equal(preview.memoryCapacity.fits, false);
  const response = await request(`/api/product/templates/${id}/revisions/1/create`, 'POST', {});
  assert.equal(response.status, 409);
  assert.equal(store.list().length, 2);
  assert.equal((await (await request('/api/skills')).json()).skills.length, 0, 'no skills are installed for a refused template');
  assert.equal((await readdir(path.join(root, 'sessions'))).length, 2);
});

test('template revisions are immutable and reference files are exported only when chosen', async t => {
  const { store, a, request, upload } = await fixture(t, undefined, { automation: true });
  assert.equal((await upload(`/api/product/bots/${a.id}/references?name=guide.md`, 'house style')).status, 201);
  assert.equal((await request(`/api/product/bots/${a.id}/memories`, 'POST', { text: 'Prefers short answers' })).status, 201);
  const first = await request('/api/product/templates', 'POST', { sessionId: a.id, description: 'Writer', category: 'writing', references: [] });
  assert.equal(first.status, 201);
  const { template } = await first.json();
  assert.equal(template.currentRevision, 1); assert.equal(template.counts.references, 0);
  const second = await (await request('/api/product/templates', 'POST', { sessionId: a.id, templateId: template.id, references: ['guide.md'], note: 'with guide' })).json();
  assert.equal(second.template.currentRevision, 2);
  assert.deepEqual(second.template.revisions.map((item: { revision: number }) => item.revision), [2, 1]);
  assert.throws(() => store.db.prepare("UPDATE product_template_revisions SET note='changed' WHERE template_id=? AND revision=1").run(template.id), /immutable/);
  assert.throws(() => store.db.prepare("UPDATE product_template_files SET name='x' WHERE template_id=?").run(template.id), /immutable/);
  const r1 = await (await request(`/api/product/templates/${template.id}/revisions/1/export?references=1`)).json();
  assert.deepEqual(r1.references, []); assert.equal(r1.description, 'Writer');
  assert.deepEqual((await (await request(`/api/product/templates/${template.id}/revisions/2/export`)).json()).references, []);
  const exported = await (await request(`/api/product/templates/${template.id}/revisions/2/export?references=1`)).text();
  const file = JSON.parse(exported);
  assert.deepEqual(file.references, [{ name: 'guide.md', data: Buffer.from('house style').toString('base64') }]);
  assert.ok(!/sdkSessionId|existing-sdk-session|Existing conversation body/.test(exported), 'exports never contain session state or history');
  const imported = await upload('/api/product/templates/import?name=writer.json', exported);
  assert.equal(imported.status, 201);
  const entry = (await imported.json()).template;
  assert.equal(entry.origin, 'imported');
  const { bot } = await (await request(`/api/product/templates/${entry.id}/revisions/1/create`, 'POST', {})).json();
  const library = await (await request(`/api/product/bots/${bot.id}/references`)).json();
  assert.deepEqual(library.files.map((item: { name: string }) => item.name), ['guide.md']);
  assert.equal(await (await request(`/api/product/bots/${bot.id}/references/guide.md`)).text(), 'house style');
  assert.equal((await request(`/api/product/templates/${template.id}`, 'DELETE')).status, 200);
  assert.equal((await request(`/api/product/templates/${template.id}`, 'DELETE')).status, 404);
  assert.equal((await upload('/api/product/templates/import', JSON.stringify({ ...file, references: [{ name: '../x', data: 'aGk=' }] }))).status, 400);
  assert.equal((await upload('/api/product/templates/import', JSON.stringify({ ...file, references: [{ name: 'x.txt', data: 'not base64!' }] }))).status, 400);
  assert.equal((await upload('/api/product/templates/import', JSON.stringify({ ...file, provider: 'other' }))).status, 400);
});

test('reference library enforces name, count, size limits and stays separate from the workspace', async t => {
  const { root, store, a, upload, request } = await fixture(t);
  const base = `/api/product/bots/${a.id}/references`;
  assert.equal((await upload(`${base}?name=.hidden`, 'x')).status, 400);
  assert.equal((await upload(`${base}?name=empty.txt`, '')).status, 400);
  assert.equal((await upload(`${base}?name=notes.txt`, 'hello')).status, 201);
  assert.equal((await upload(`${base}?name=notes.txt`, 'again')).status, 409);
  assert.equal((await upload(`${base}?name=big.bin`, new Uint8Array(25 * 1024 * 1024 + 1))).status, 413);
  const dir = path.join(root, 'sessions', a.id, 'reference');
  assert.ok(!dir.startsWith(store.workspace(a.id)));
  for (let index = 0; index < 199; index++) await writeFile(path.join(dir, `filler-${index}.txt`), 'x');
  assert.equal((await upload(`${base}?name=one-more.txt`, 'x')).status, 409);
  await rm(dir, { recursive: true }); await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(dir, 'huge.bin'), ''); await truncate(path.join(dir, 'huge.bin'), 1024 * 1024 * 1024);
  assert.equal((await upload(`${base}?name=small.txt`, 'x')).status, 413);
  assert.equal((await request(`${base}/huge.bin`, 'DELETE')).status, 200);
  assert.deepEqual((await (await request(base)).json()).files, []);
});

test('reference tools return bounded UTF-8 slices and refuse links', async t => {
  const { root, a, b, upload, context } = await fixture(t);
  const call = { sessionId: a.id, turnId: 'turn', signal: new AbortController().signal };
  const text = '가나다라마바사아자차카타파하 English 123\n'.repeat(4000);
  assert.equal((await upload(`/api/product/bots/${a.id}/references?name=long.md`, text)).status, 201);
  const read = context.tools.get('reference_read')!;
  const json = (result: ToolResult) => { const item = result.content[0]; assert.equal(item?.type, 'text'); return JSON.parse(item?.type === 'text' ? item.text : ''); };
  await assert.rejects(read.execute({ name: 'long.md', maxBytes: 64 * 1024 + 1 }, call), /maxBytes/);
  let offset = 0; let assembled = ''; let pages = 0;
  for (;;) {
    const result = json(await read.execute({ name: 'long.md', offset, maxBytes: 1000 }, call));
    assert.ok(result.nextOffset - offset <= 1000);
    assembled += result.text; offset = result.nextOffset; pages++;
    if (!result.hasMore) break;
  }
  assert.equal(assembled, text); assert.ok(pages > 100);
  await assert.rejects(read.execute({ name: 'long.md' }, { ...call, sessionId: b.id }), /not found/i);
  await writeFile(path.join(root, 'outside.txt'), 'secret');
  await symlink(path.join(root, 'outside.txt'), path.join(root, 'sessions', a.id, 'reference', 'link.txt'));
  await assert.rejects(read.execute({ name: 'link.txt' }, call));
  await assert.rejects(read.execute({ name: '../workspace/x' }, call), /names/);
  assert.equal((await upload(`/api/product/bots/${a.id}/references?name=data.bin`, new Uint8Array([0, 1, 2, 3, 255]))).status, 201);
  const binary = json(await read.execute({ name: 'data.bin' }, call));
  assert.equal(binary.binary, true); assert.equal(binary.text, undefined);
  const listed = json(await context.tools.get('reference_list')!.execute({}, call));
  assert.deepEqual(listed.files.map((file: { name: string }) => file.name).sort(), ['data.bin', 'long.md'], 'links are never listed');
});

test('deep-link staged imports install nothing until explicitly accepted', async t => {
  const { store, request, upload } = await fixture(t, undefined, { automation: true });
  const file = JSON.stringify(plannerRecipe);
  assert.equal((await upload('/api/product/templates/staged', file)).status, 201);
  const { staged } = await (await request('/api/product/templates/staged')).json();
  assert.equal(staged.length, 1); assert.equal(staged[0].preview.title, '하루 계획 비서');
  assert.equal(store.list().length, 2);
  const before = (await (await request('/api/product/templates')).json()).templates.length;
  const accepted = await request(`/api/product/templates/staged/${staged[0].id}/accept`, 'POST', {});
  assert.equal(accepted.status, 201);
  assert.equal((await (await request('/api/product/templates')).json()).templates.length, before + 1);
  assert.deepEqual((await (await request('/api/product/templates/staged')).json()).staged, []);
  assert.equal(store.list().length, 2, 'accepting adds a gallery entry; creating a bot is a separate action');
  assert.equal((await upload('/api/product/templates/staged', 'not json')).status, 400);
});

test('the skill list transform lists only this bot’s enabled skills and steps aside for /skill prompts', async t => {
  const { store, a, b, context, request } = await fixture(t, undefined, { automation: true });
  for (const skill of [
    { name: 'report', instructions: 'Build the weekly status report from the team tracker. Then mail it to the team.', sessionIds: [a.id] },
    { name: 'paused', instructions: 'Never listed.', sessionIds: [a.id], enabled: false },
    { name: 'other-bot', instructions: 'Only for the other bot.', sessionIds: [b.id] },
  ]) assert.equal((await request('/api/skills', 'POST', skill)).status, 201);
  const transform = [...context.promptTransforms].at(-1)!;
  const listed = await transform(a.id, '보고서 만들어줘');
  assert.equal(listed, 'Skills you have (use skills_use with the name when the request matches; "/name" also works):\n- report — Build the weekly status report from the team tracker.\n\n보고서 만들어줘');
  const invoked = await transform(a.id, '/report this week');
  assert.match(invoked, /^Reusable skill: \/report/);
  assert.equal(invoked.includes('Skills you have'), false, 'a /skill prompt is expanded, not listed again');
  assert.match(await transform(b.id, 'hi'), /- other-bot — Only for the other bot\.\n\nhi$/);
  const plain = store.create('claude', undefined, 'No skills').session;
  assert.equal(await transform(plain.id, 'hi'), 'hi');
});

test('bundled slash commands upgrade a legacy DB without claiming edits or deleted skills, and protect installed copies', async t => {
  const bundled = (name: string, instructions: string) => ({ name, instructions, requirements: '', approvalBoundaries: '' });
  const stored = (id: string, name: string, instructions: string) => ({
    id, name, instructions, requirements: '', approvalBoundaries: '', enabled: true, sessionIds: null, steps: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', owner: null,
  });
  const before = [bundled('mail', 'Bundled mail steps.'), bundled('form', 'Bundled form steps.'), bundled('hwp', 'Bundled hwp steps.')];
  const { context, store, a, request } = await fixture(t, existing => {
    // This is the on-disk schema before skill_id was introduced by the upgrade.
    existing.db.exec(`CREATE TABLE automation_skills (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
      CREATE TABLE automation_builtin_skills (name TEXT PRIMARY KEY, hash TEXT);`);
    const insert = existing.db.prepare('INSERT INTO automation_skills(id,name,data) VALUES(?,?,?)');
    const track = existing.db.prepare('INSERT INTO automation_builtin_skills(name,hash) VALUES(?,?)');
    const mail = stored('legacy-mail', 'mail', 'My own mail steps.');
    const form = stored('legacy-form', 'form', 'Bundled form steps.');
    insert.run(mail.id, mail.name, JSON.stringify(mail));
    insert.run(form.id, form.name, JSON.stringify(form));
    track.run('mail', builtinHash(before[0]));
    track.run('form', builtinHash(before[1]));
    track.run('hwp', builtinHash(before[2])); // The old app recorded it, then the user deleted the skill.
  }, { automation: true, builtinSkills: [bundled('mail', 'Newer mail steps.'), bundled('form', 'Newer form steps.'), bundled('hwp', 'Newer hwp steps.') ] });
  type Listed = { id: string; name: string; instructions: string; enabled: boolean; sessionIds: string[] | null };
  const list = async () => await (await request('/api/skills')).json() as { skills: Listed[]; builtinIds: string[] };
  const skills = async () => (await list()).skills;
  const texts = async () => (await skills()).map(skill => [skill.name, skill.instructions]);
  const id = async (name: string) => (await skills()).find(skill => skill.name === name)!.id;
  const reinstall = (...builtinSkills: ReturnType<typeof bundled>[]) => reloadAutomation(context, builtinSkills);

  assert.deepEqual(await texts(), [['form', 'Newer form steps.'], ['mail', 'My own mail steps.']], 'the recorded untouched legacy copy updates, the edited one is left alone, and the deleted one is not recreated');
  assert.deepEqual((await list()).builtinIds, [await id('form')], 'legacy migration attaches an ID only to the unchanged copy');

  // An edited legacy row has no provable ID: restoring its current shipped text later does not reclassify it.
  const mailId = await id('mail');
  const restoredMail = { ...(await skills()).find(skill => skill.id === mailId)!, instructions: 'Newer mail steps.' };
  store.db.prepare('UPDATE automation_skills SET data=? WHERE id=?').run(JSON.stringify(restoredMail), mailId);
  const afterMailRestore = await reinstall(bundled('mail', 'Newer mail steps.'), bundled('form', 'Newer form steps.'), bundled('hwp', 'Newer hwp steps.'));
  assert.deepEqual(afterMailRestore.builtinIds, [await id('form')], 'a legacy NULL install ID is not guessed after startup');

  const formId = await id('form');
  const attemptedEdit = await request(`/api/skills/${formId}`, 'PATCH', { name: 'form', instructions: 'Overwritten built-in.' });
  assert.ok(attemptedEdit.status >= 400, 'the built-in body cannot be changed through the API');
  assert.ok((await request(`/api/skills/${formId}`, 'DELETE')).status >= 400, 'the installed copy cannot be deleted through the API');
  const form = (await skills()).find(skill => skill.id === formId)!;
  assert.equal(form.instructions, 'Newer form steps.');
  assert.equal((await request(`/api/skills/${formId}`, 'PATCH', { enabled: false, sessionIds: [a.id] })).status, 200, 'bot activation and scope stay editable');
  const skillSave = context.tools.get('skills_save')!;
  await assert.rejects(skillSave.execute({ id: formId, name: 'form', instructions: 'Tool overwrite.' }, { sessionId: a.id, turnId: 'skill-protection-test', signal: new AbortController().signal }));

  // A user-created same-name skill that predates tracking remains personal on every later install, even if it already
  // has the exact shipped text when the builtin is added to the manifest.
  assert.equal((await request('/api/skills', 'POST', { name: 'verify', instructions: 'My verify steps.' })).status, 201);
  assert.equal((await request('/api/skills', 'POST', { name: 'archive', instructions: 'Bundled archive steps.' })).status, 201);
  const afterUpdates = await reinstall(bundled('mail', 'Next mail steps.'), bundled('form', 'Newest form steps.'), bundled('hwp', 'Another hwp revision.'), bundled('verify', 'Bundled verify steps.'), bundled('archive', 'Bundled archive steps.'));
  assert.deepEqual((await texts()).filter(([name]) => name === 'form' || name === 'mail' || name === 'verify' || name === 'archive'), [
    ['archive', 'Bundled archive steps.'], ['form', 'Newest form steps.'], ['mail', 'Newer mail steps.'], ['verify', 'My verify steps.'],
  ]);
  const formAfterUpgrade = (await skills()).find(skill => skill.id === formId)!;
  assert.deepEqual([formAfterUpgrade.enabled, formAfterUpgrade.sessionIds], [false, [a.id]], 'internal text updates preserve user activation and scope');
  assert.deepEqual(afterUpdates.builtinIds, [formId], 'personal and disabled states do not change the installed-origin classification');

  await reinstall(bundled('archive', 'A newer archive copy.'));
  assert.equal((await skills()).find(skill => skill.name === 'archive')?.instructions, 'Bundled archive steps.', 'an untracked same-name skill is preserved after the migration window');
  store.db.prepare("UPDATE automation_builtin_skills SET hash=NULL WHERE name='form'").run();
  await reinstall(bundled('form', 'Newest form steps.'));
  await reinstall(bundled('form', 'Latest form steps.'));
  assert.equal((await skills()).find(skill => skill.id === formId)?.instructions, 'Latest form steps.', 'the original official hash rules still upgrade a tracked older copy');
  // An explicit historical hash remains recognized for a copy whose installed ID was already proven.
  const earlierText = bundled('form', 'Earlier official form steps.');
  store.db.prepare('UPDATE automation_skills SET data=? WHERE id=?').run(JSON.stringify({ ...(await skills()).find(skill => skill.id === formId), instructions: earlierText.instructions }), formId);
  store.db.prepare("UPDATE automation_builtin_skills SET hash=NULL WHERE name='form'").run();
  const earlier = builtinHash(earlierText);
  const fromEarlier = await reloadAutomation(context, [bundled('form', 'Current official form steps.')], { form: [earlier] });
  assert.equal(fromEarlier.skills.find(skill => skill.id === formId)?.instructions, 'Current official form steps.');
});

test('builtin classification is tied to the installed ID, original name, shipped text, owner and empty demonstration', async t => {
  const bundled = (name: string, instructions: string) => ({ name, instructions, requirements: '', approvalBoundaries: '' });
  const stored = (id: string, name: string, instructions: string, extra: Record<string, unknown> = {}) => ({
    id, name, instructions, requirements: '', approvalBoundaries: '', enabled: true, sessionIds: null, steps: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', owner: null, ...extra,
  });
  const builtins = [bundled('form', 'Official form steps.'), bundled('demo', 'Official demo steps.'), bundled('owned', 'Official owned steps.')];
  const { context, store, request } = await fixture(t, existing => {
    existing.db.exec(`CREATE TABLE automation_skills (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
      CREATE TABLE automation_builtin_skills (name TEXT PRIMARY KEY, hash TEXT);`);
    const insert = existing.db.prepare('INSERT INTO automation_skills(id,name,data) VALUES(?,?,?)');
    for (const skill of [
      stored('legacy-form', 'form', 'Official form steps.'),
      stored('legacy-demo', 'demo', 'Official demo steps.', { steps: [{ action: 'click', detail: 'reviewed step' }] }),
      stored('legacy-owned', 'owned', 'Official owned steps.', { owner: 'plugin:planner' }),
    ]) insert.run(skill.id, skill.name, JSON.stringify(skill));
  }, { automation: true, builtinSkills: builtins });
  const read = async () => await (await request('/api/skills')).json() as { skills: { id: string; name: string; instructions: string }[]; builtinIds: string[] };
  const reinstall = (...current: BuiltinSkill[]) => reloadAutomation(context, current);

  const initial = await read();
  assert.deepEqual(initial.builtinIds, ['legacy-form']);
  assert.equal(initial.skills.find(skill => skill.name === 'demo')?.instructions, 'Official demo steps.');
  assert.equal(initial.skills.find(skill => skill.name === 'owned')?.instructions, 'Official owned steps.');

  // A different ID cannot inherit the deleted/renamed install identity even when it reuses its name and body.
  const form = initial.skills.find(skill => skill.id === 'legacy-form')!;
  const renamed = { ...form, name: 'form-renamed' };
  store.db.prepare('UPDATE automation_skills SET name=?,data=? WHERE id=?').run(renamed.name, JSON.stringify(renamed), renamed.id);
  const replacement = stored('replacement-form', 'form', 'Official form steps.');
  store.db.prepare('INSERT INTO automation_skills(id,name,data) VALUES(?,?,?)').run(replacement.id, replacement.name, JSON.stringify(replacement));
  const replacementInstall = await reinstall(bundled('form', 'New official form steps.'), ...builtins.slice(1));
  assert.deepEqual(replacementInstall.builtinIds, [], 'a replacement name does not inherit the original install ID');
  assert.equal((await read()).skills.find(skill => skill.id === replacement.id)?.instructions, 'Official form steps.');

  // Restoring the same ID, original name and exact current text makes that original installation builtin again.
  store.db.prepare('DELETE FROM automation_skills WHERE id=?').run(replacement.id);
  store.db.prepare("UPDATE automation_builtin_skills SET hash='previous-release' WHERE name='form'").run();
  assert.equal((await request(`/api/skills/${form.id}`, 'PATCH', { name: 'form', instructions: 'Official form steps.' })).status, 200);
  assert.deepEqual((await read()).builtinIds, [form.id], 'same-ID restoration is protected immediately, before restart');
  assert.equal(store.db.prepare("SELECT hash FROM automation_builtin_skills WHERE name='form'").get()?.hash, builtinHash(builtins[0]!), 'future upgrades recognize the restored version');
  assert.equal((await request(`/api/skills/${form.id}`, 'DELETE')).status, 403);
  assert.equal((await request(`/api/skills/${form.id}`, 'PATCH', { instructions: 'not the original' })).status, 403);
  const restored = { ...renamed, name: 'form', instructions: 'New official form steps.', owner: null, steps: [] };
  store.db.prepare('UPDATE automation_skills SET name=?,data=? WHERE id=?').run(restored.name, JSON.stringify(restored), restored.id);
  const restoredInstall = await reinstall(bundled('form', 'New official form steps.'), ...builtins.slice(1));
  assert.deepEqual(restoredInstall.builtinIds, ['legacy-form']);

  const changedWithDemo = { ...restored, steps: [{ action: 'click', detail: 'user demo' }] };
  store.db.prepare('UPDATE automation_skills SET data=? WHERE id=?').run(JSON.stringify(changedWithDemo), changedWithDemo.id);
  const demoInstall = await reinstall(bundled('form', 'Next official form steps.'), ...builtins.slice(1));
  assert.equal((await read()).skills.find(skill => skill.id === 'legacy-form')?.instructions, 'New official form steps.', 'a demonstrated copy is not overwritten');
  assert.deepEqual(demoInstall.builtinIds, []);
});

test('reset-context clears the SDK session, records a divider event and refuses while busy', async t => {
  const { store, a, busy, request } = await fixture(t);
  assert.equal((await request(`/api/product/bots/${a.id}/memories`, 'POST', { text: 'kept fact' })).status, 201);
  busy.add(a.id);
  assert.equal((await request(`/api/sessions/${a.id}/reset-context`, 'POST', {})).status, 409);
  assert.equal(store.get(a.id)?.sdkSessionId, 'existing-sdk-session');
  busy.delete(a.id);
  const response = await request(`/api/sessions/${a.id}/reset-context`, 'POST', {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.session.sdkSessionId, undefined);
  assert.equal(store.get(a.id)?.sdkSessionId, undefined);
  assert.equal(store.events(a.id).at(-1)?.type, 'context-reset');
  assert.equal(body.event.type, 'context-reset');
  assert.equal(store.events(a.id)[0]?.type, 'user', 'earlier history stays visible');
  assert.deepEqual((await (await request(`/api/product/bots/${a.id}/memories`)).json()).memories.map((memory: { text: string }) => memory.text), ['kept fact']);
});

test('drag-and-drop roster order moves bots between groups and keeps their positions', async t => {
  const { a, b, request } = await fixture(t);
  const profileOf = async (id: string) => (await (await request(`/api/product/bots/${id}`)).json()).bot.profile;
  assert.equal((await request('/api/product/bots/order', 'PUT', { group: 'pinned', botIds: [b.id, a.id] })).status, 200);
  assert.deepEqual([(await profileOf(b.id)).position, (await profileOf(a.id)).position, (await profileOf(a.id)).pinned], [0, 1, true]);
  const section = (await (await request('/api/product/sections', 'POST', { name: 'Work' })).json()).sections[0];
  assert.equal((await request('/api/product/bots/order', 'PUT', { group: section.id, botIds: [a.id] })).status, 200);
  const moved = await profileOf(a.id);
  assert.deepEqual([moved.pinned, moved.sectionId, moved.position], [false, section.id, 0]);
  assert.equal((await request('/api/product/bots/order', 'PUT', { group: 'missing', botIds: [a.id] })).status, 400);
  assert.equal((await request('/api/product/bots/order', 'PUT', { group: 'bots', botIds: [] })).status, 400);
});

test('a 1:1 handoff answers back in the chat it came from, as the other bot\'s reply', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-handoff-'));
  const store = new Store(root); const app = express(); app.use(express.json());
  const submitted: { sessionId: string; text: string; options?: SubmitOptions }[] = [];
  const observers = new Set<(sessionId: string, event: SessionEvent) => void>();
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: listener => { observers.add(listener); return () => { observers.delete(listener); }; }, isReady: () => true, isBusy: () => false,
    async submit(sessionId, text, options) { submitted.push({ sessionId, text, options }); return { turnId: `turn-${submitted.length}`, queued: false }; },
    async approve() { return false; }, async review() { return { status: 'denied', input: {} }; },
  };
  const asker = store.create('claude', undefined, '두레이').session, helper = store.create('claude', undefined, '쇼핑').session;
  const service = installProduct(context);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.close(); await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sent = await fetch(`${base}/api/product/bots/${asker.id}/handoff`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientId: helper.id, text: '노트북 최저가 찾아줘' }) });
  assert.equal(sent.status, 202);
  assert.deepEqual([submitted[0]!.sessionId, submitted[0]!.options?.sourceSessionId], [helper.id, asker.id]);

  const finish = (payload: Parameters<Store['append']>[2]) => { const event = store.append(helper.id, 'turn-1', payload); for (const observer of observers) observer(helper.id, event); };
  finish({ type: 'text', messageId: 'm', text: '최저가는 120만 원입니다.', mode: 'delta' });
  finish({ type: 'status', status: 'completed' });
  await new Promise(resolve => setImmediate(resolve));
  const reply = submitted[1]!;
  assert.equal(reply.sessionId, asker.id);
  assert.equal(reply.text, '[쇼핑의 답장]\n\n최저가는 120만 원입니다.');
  assert.deepEqual([reply.options?.source, reply.options?.sourceSessionId], ['handoff', helper.id]);
  finish({ type: 'status', status: 'completed' });
  assert.equal(submitted.length, 2, 'a finished handoff answers back once');
});

test('a group attachment goes through the registry: registered files stay registered for the recipient, unregistered Korean documents are refused', async t => {
  const { store, a, b, context, request } = await fixture(t);
  const submitted: string[] = [];
  context.submit = async (_sessionId, text) => { submitted.push(text); return { turnId: `turn-${submitted.length}`, queued: false }; };
  const registry = taskRegistry(store);
  const original = Buffer.from('received-form');
  await registry.fileReceived(a.id, { name: '서식.txt', bytes: original, source: '두레이 메일 7', tool: 'test', workspacePath: '서식.txt', cabinet: false });
  await writeFile(path.join(store.workspace(a.id), '서식.txt'), original);
  await writeFile(path.join(store.workspace(a.id), 'other.txt'), 'plain');
  const group = (await (await request('/api/product/groups', 'POST', { name: '팀', members: [a.id, b.id] })).json()).group as { id: string };
  const send = async (file: string) => (await (await request(`/api/product/groups/${group.id}/messages`, 'POST', { text: '@all 확인', recipients: [b.id], attachments: [{ sessionId: a.id, path: file }] })).json());
  assert.equal((await send('서식.txt')).dispatches[0].error, undefined);
  const copy = (await readdir(store.workspace(b.id))).find(name => name.endsWith('서식.txt'))!;
  assert.equal(await readFile(path.join(store.workspace(b.id), copy), 'utf8'), 'received-form');
  assert.equal(registry.lookup(b.id, sha256(original))?.source, '두레이 메일 7', 'the recipient inherits the registration');
  assert.equal((await send('other.txt')).dispatches[0].error, undefined);
  assert.equal(registry.lookup(b.id, sha256(Buffer.from('plain'))), undefined, 'a plain file gains no registration it did not have');
  assert.equal((await request(`/api/product/groups/${group.id}/messages`, 'POST', { text: '@all 확인', recipients: [b.id], attachments: [{ sessionId: a.id, path: 'missing.txt' }] })).status, 400);
});

test('the request bot cannot be deleted or hidden, is made on whichever provider is signed in, and does not exist without one', async t => {
  const { store, request } = await fixture(t);
  assert.equal(await ensureInboxBot(store, async () => undefined), undefined, 'nothing is made while no provider is signed in');
  assert.equal(findInboxBot(store), undefined);
  const id = await ensureInboxBot(store, async () => 'codex');
  assert.equal(store.get(id!)!.provider, 'codex');
  assert.equal(await ensureInboxBot(store, async () => 'claude'), id, 'one request bot at most');
  const deleted = await request(`/api/product/bots/${id}`, 'DELETE', { confirm: id });
  assert.equal(deleted.status, 409);
  assert.equal((await deleted.json()).error, '받은 요청 봇은 들어오는 메일을 받아 처리하는 기본 봇이라 지울 수 없습니다.');
  assert.ok(store.get(id!));
  assert.equal((await request(`/api/product/bots/${id}`, 'PATCH', { hidden: true })).status, 409);
});

test('the request bot switches provider only when idle and the target is signed in; the conversation context resets', async t => {
  const configured = new Set<Provider>(['codex']);
  const { store, busy, request } = await fixture(t, undefined, { providerConfigured: async provider => configured.has(provider) });
  const switchTo = (provider: unknown) => request('/api/product/inbox/provider', 'POST', { provider });
  assert.equal((await switchTo('codex')).status, 404, 'no request bot yet');
  const id = (await ensureInboxBot(store, async () => 'claude'))!;
  store.db.prepare("UPDATE sessions SET model = 'sonnet' WHERE id = ?").run(id);
  assert.equal((await switchTo('gemini')).status, 400);
  busy.add(id);
  assert.equal((await switchTo('codex')).status, 409, 'busy');
  busy.delete(id);
  configured.delete('codex');
  assert.equal((await switchTo('codex')).status, 409, 'not signed in');
  assert.equal(store.get(id)!.provider, 'claude');
  configured.add('codex');
  assert.equal((await switchTo('codex')).status, 200);
  const switched = store.get(id)!;
  assert.deepEqual([switched.provider, switched.model], ['codex', undefined]);
  assert.ok(store.events(id).some(event => event.type === 'context-reset'), 'a divider marks the switch');
});

test('reading the roster writes nothing; every bot has its profile from the moment it exists', async t => {
  const { store, request } = await fixture(t);
  const later = store.create('claude', undefined, 'Made after install').session;
  const totalChanges = () => Number(store.db.prepare('SELECT total_changes() AS n').get()!.n);
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM product_profiles WHERE session_id = ?').get(later.id)!.n), 1);
  const before = totalChanges();
  const roster = await (await request('/api/product/bots')).json();
  assert.equal(roster.bots.length, 3);
  assert.equal(totalChanges(), before, 'a GET takes no write lock');
});

test('marking read updates only a changed mark and refreshes the roster only when the unread count moved', async t => {
  const { store, a, context, request } = await fixture(t);
  const refreshed: (string | undefined)[] = [];
  context.changed = (_topic, id) => { refreshed.push(id); };
  const read = async (body: Record<string, unknown> = {}) => (await (await request(`/api/product/bots/${a.id}/read`, 'POST', body)).json()).profile as { lastReadEvent: number; unreadCount: number };
  store.append(a.id, 'report', { type: 'text', messageId: 'm', mode: 'delta', text: 'One reply arrived.' });
  assert.deepEqual((await read()).unreadCount, 0);
  assert.equal(refreshed.length, 1, 'the unread count fell');
  await read();
  assert.equal(refreshed.length, 1, 'the same mark again changes nothing');
  const typed = store.append(a.id, 'typed', { type: 'user', text: 'Typed by me' });
  const marked = await read();
  assert.deepEqual([marked.lastReadEvent, marked.unreadCount], [typed.id, 0], 'the mark moved past a message that was never unread');
  assert.equal(refreshed.length, 1, 'but nobody needs a refresh for it');
  assert.equal((await read({ unread: true })).unreadCount, 1);
  assert.equal(refreshed.length, 2);
});

test('a handoff reply the asking bot cannot take is reported in that chat instead of vanishing', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-handoff-'));
  const store = new Store(root); const app = express(); app.use(express.json());
  const observers = new Set<(sessionId: string, event: SessionEvent) => void>();
  let calls = 0;
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: listener => { observers.add(listener); return () => { observers.delete(listener); }; }, isReady: () => true, isBusy: () => false,
    async submit() { if (++calls > 1) throw new FeatureError(429, '대기열이 가득 찼습니다.'); return { turnId: 'turn-1', queued: false }; },
    async approve() { return false; }, async review() { return { status: 'denied', input: {} }; },
  };
  const asker = store.create('claude', undefined, '두레이').session, helper = store.create('claude', undefined, '쇼핑').session;
  const service = installProduct(context);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.close(); await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sent = await fetch(`${base}/api/product/bots/${asker.id}/handoff`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientId: helper.id, text: '노트북 최저가 찾아줘' }) });
  assert.equal(sent.status, 202);
  const finish = (payload: Parameters<Store['append']>[2]) => { const event = store.append(helper.id, 'turn-1', payload); for (const observer of observers) observer(helper.id, event); };
  finish({ type: 'text', messageId: 'm', text: '최저가는 120만 원입니다.', mode: 'delta' });
  finish({ type: 'status', status: 'completed' });
  await new Promise(resolve => setImmediate(resolve));
  const errors = store.events(asker.id).flatMap(event => event.type === 'error' ? [event.message] : []);
  assert.deepEqual(errors, ['쇼핑의 답장을 이 대화로 전달하지 못했습니다: 대기열이 가득 찼습니다.']);
});
