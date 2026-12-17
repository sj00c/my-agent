import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ModelChangeError, Store } from './store.js';

test('reconnection replays only later events from the selected session across restarts', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-store-'));
  let store = new Store(root);
  // One hook closes the open store before the folder goes: Windows cannot delete an open database.
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const a = store.create('codex').session;
  const b = store.create('claude').session;
  const first = store.append(a.id, 'turn-a', { type: 'user', text: 'Create a report' });
  store.append(b.id, 'turn-b', { type: 'user', text: 'Separate conversation' });
  store.append(a.id, 'turn-a', { type: 'status', status: 'running' });
  store.append(a.id, 'turn-a', { type: 'session', sdkSessionId: 'provider-session' });
  const final = store.append(a.id, 'turn-a', { type: 'status', status: 'completed' });
  store.close();
  store = new Store(root);
  const replay = store.events(a.id, first.id);
  assert.deepEqual(replay.map(event => event.type), ['status', 'session', 'status']);
  assert.equal(replay.at(-1)?.id, final.id);
  assert.deepEqual(store.events(a.id, final.id), []);
  const restored = store.get(a.id)!;
  assert.equal(restored.sdkSessionId, 'provider-session');
  assert.equal(restored.status, 'completed');
  assert.equal(restored.activeTurnId, undefined);
  assert.equal(restored.title, 'Create a report');
  assert.equal(store.events(b.id)[0].type, 'user');
});

test('model changes preserve resumed context and workspace, persist, and reject a running turn', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-model-'));
  let store = new Store(root);
  // One hook closes the open store before the folder goes: Windows cannot delete an open database.
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const session = store.create('claude', 'sonnet').session;
  await writeFile(path.join(store.workspace(session.id), 'report.txt'), 'Retain this work');
  store.append(session.id, 'turn', { type: 'session', sdkSessionId: 'existing-sdk-context' });
  store.append(session.id, 'turn', { type: 'model', model: 'sdk-reported-model' });
  store.append(session.id, 'turn', { type: 'status', status: 'running' });
  assert.throws(() => store.setModel(session.id, 'opus', undefined), ModelChangeError);
  assert.equal(store.get(session.id)?.model, 'sonnet');
  store.append(session.id, 'turn', { type: 'status', status: 'completed' });
  const changed = store.setModel(session.id, 'custom-provider/model[1m]', undefined).session;
  assert.equal(changed.provider, 'claude');
  assert.equal(changed.sdkSessionId, 'existing-sdk-context');
  assert.equal(changed.resolvedModel, undefined);
  assert.equal(changed.status, 'completed');
  store.close();
  store = new Store(root);
  assert.equal(store.get(session.id)?.model, 'custom-provider/model[1m]');
  assert.equal(store.get(session.id)?.sdkSessionId, 'existing-sdk-context');
  assert.equal(await readFile(path.join(store.workspace(session.id), 'report.txt'), 'utf8'), 'Retain this work');
  assert.equal(store.events(session.id).length, 5);
  const selection = store.events(session.id).at(-1);
  assert.equal(selection?.type, 'model-selection');
  if (selection?.type === 'model-selection') assert.equal(selection.model, 'custom-provider/model[1m]');
  store.setModel(session.id, undefined, undefined);
  store.close();
  store = new Store(root);
  assert.equal(store.get(session.id)?.model, undefined);
  assert.equal(store.get(session.id)?.resolvedModel, undefined);
});

test('opening a pre-model-reporting database preserves existing sessions and allows model updates', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-migration-'));
  const previous = new DatabaseSync(path.join(root, 'sessions.sqlite'));
  previous.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, status TEXT NOT NULL,
    sdk_session_id TEXT, active_turn_id TEXT
  )`);
  previous.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'existing', 'Saved conversation', 'codex', 'previous-model', '2026-01-01', '2026-01-01', 'completed', 'existing-thread', null,
  );
  previous.close();
  const store = new Store(root);
  // One hook closes the store before the folder goes: Windows cannot delete an open database.
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal(store.get('existing')?.sdkSessionId, 'existing-thread');
  assert.equal(store.get('existing')?.resolvedModel, undefined);
  assert.equal(store.setModel('existing', undefined, undefined).session.model, undefined);
  assert.equal(store.get('existing')?.title, 'Saved conversation');
  assert.equal(store.create('claude', 'haiku').session.model, 'haiku');
});

test('a finished turn keeps one event per message and tool, anchored at the first id, with the final content', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-compact-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  const id = store.create('claude').session.id;
  store.append(id, 'turn', { type: 'status', status: 'running' });
  const first = store.append(id, 'turn', { type: 'text', messageId: 'm1', text: 'Hel', mode: 'delta' });
  store.append(id, 'turn', { type: 'tool', toolId: 'x', name: 'web_search', status: 'running', input: '{"q":1}' });
  store.append(id, 'turn', { type: 'text', messageId: 'm1', text: 'lo', mode: 'delta' });
  store.append(id, 'turn', { type: 'tool', toolId: 'x', name: 'web_search', status: 'completed', output: 'ok' });
  assert.equal(store.events(id).filter(event => event.type === 'text').length, 2, 'a running turn is not compacted');
  store.append(id, 'turn', { type: 'status', status: 'completed' });
  const events = store.events(id);
  const texts = events.filter(event => event.type === 'text'), tools = events.filter(event => event.type === 'tool');
  assert.deepEqual(texts.map(event => [event.id, event.type === 'text' && event.text, event.type === 'text' && event.mode]), [[first.id, 'Hello', 'replace']]);
  assert.deepEqual(tools.map(event => event.type === 'tool' && [event.status, event.input, event.output]), [['completed', '{"q":1}', 'ok']]);
  store.db.close();
});

test('the database syncs with NORMAL under WAL, and iterateEvents streams the same rows as events', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-store-'));
  const store = new Store(root);
  // One hook closes the open store before the folder goes: Windows cannot delete an open database.
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal(store.db.prepare('PRAGMA synchronous').get()?.synchronous, 1);
  assert.equal(store.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  const id = store.create('claude').session.id;
  for (const text of ['a', 'b', 'c']) store.append(id, 'turn', { type: 'text', messageId: 'm', text, mode: 'delta' });
  store.append(id, 'turn', { type: 'status', status: 'completed' });
  const streamed: unknown[] = [];
  for (const event of store.iterateEvents(id, 0)) { streamed.push(event); if (streamed.length === 2) break; }
  assert.deepEqual(streamed, store.events(id).slice(0, 2));
  assert.equal(store.events(id).length, 2, 'the finished turn is compacted: one text row and the status');
  const first = store.events(id)[0];
  assert.equal(first?.type === 'text' ? first.text : '', 'abc');
});

test('the data folder and its database are readable by this user only, also when they were created with looser modes', async () => {
  if (process.platform === 'win32') return;
  const { chmodSync, statSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(path.join(tmpdir(), 'my-bot-modes-'));
  try {
    new Store(root).close();
    chmodSync(root, 0o755); chmodSync(path.join(root, 'sessions.sqlite'), 0o644);
    const store = new Store(root);
    store.create('claude');
    assert.equal(statSync(root).mode & 0o777, 0o700);
    for (const file of ['sessions.sqlite', 'sessions.sqlite-wal']) assert.equal(statSync(path.join(root, file)).mode & 0o777, 0o600, file);
    store.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('effort is set with the model, survives a restart, and clears', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-effort-'));
  let store = new Store(root);
  // One hook closes the open store before the folder goes: Windows cannot delete an open database.
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const session = store.create('claude', 'claude-opus-5-5', 'Bot', 'high').session;
  assert.equal(session.effort, 'high');
  const changed = store.setModel(session.id, 'claude-opus-5-5', 'max');
  assert.equal(changed.session.effort, 'max');
  assert.deepEqual(changed.event && { model: (changed.event as { model: string }).model, effort: (changed.event as { effort: string }).effort }, { model: 'claude-opus-5-5', effort: 'max' });
  assert.equal(store.setModel(session.id, 'claude-opus-5-5', 'max').event, undefined, 'the same choice adds no event');
  store.close();
  store = new Store(root);
  assert.equal(store.get(session.id)?.effort, 'max');
  store.setModel(session.id, 'claude-opus-5-5', undefined);
  assert.equal(store.get(session.id)?.effort, undefined);
  // A value the provider does not take is never read back as an effort.
  store.db.prepare("UPDATE sessions SET effort = 'ultra' WHERE id = ?").run(session.id);
  assert.equal(store.get(session.id)?.effort, undefined);
});
