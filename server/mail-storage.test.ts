import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { autoSaveMail, setAutoSaveMail, shouldSaveMailAttachments } from './mail-storage.js';
import { Store } from './store.js';

test('mail attachment preference defaults off, persists, and does not overwrite other global settings', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-mail-storage-'));
  let store = new Store(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  store.db.exec('CREATE TABLE preferences_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  store.db.prepare('INSERT INTO preferences_settings VALUES (?, ?)').run('global', '{"timezone":"Asia/Seoul"}');
  assert.equal(autoSaveMail(store), false);
  setAutoSaveMail(store, true);
  assert.equal(autoSaveMail(store), true);
  assert.equal(store.db.prepare('SELECT value FROM preferences_settings WHERE key=?').get('global')?.value, '{"timezone":"Asia/Seoul"}');

  store.close();
  store = new Store(root);
  assert.equal(autoSaveMail(store), true);
  setAutoSaveMail(store, false);
  assert.equal(autoSaveMail(store), false);
});

test('automatic attachment saving requires the inbox bot, exact mail turn, and matching Gmail account', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-mail-turn-'));
  const store = new Store(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  const inboxBot = store.create('claude', undefined, '받은 요청').session;
  const otherBot = store.create('claude', undefined, '다른 봇').session;
  store.db.exec('CREATE TABLE product_profiles (session_id TEXT PRIMARY KEY, inbox INTEGER NOT NULL DEFAULT 0)');
  store.db.prepare('INSERT INTO product_profiles(session_id,inbox) VALUES (?,1),(?,0)').run(inboxBot.id, otherBot.id);
  const mailKey = 'gmail:received-message';
  const inboxTurn = { source: 'mail', mailKey };
  const routineTurn = { source: 'routine', mailKey, receivedMail: { mailKey } };
  setAutoSaveMail(store, true);

  assert.equal(shouldSaveMailAttachments(store, inboxBot.id, inboxTurn, mailKey, undefined, { selected: 'account-a', received: 'account-a' }), true);
  assert.equal(shouldSaveMailAttachments(store, otherBot.id, inboxTurn, mailKey, undefined, { selected: 'account-a', received: 'account-a' }), false);
  assert.equal(shouldSaveMailAttachments(store, inboxBot.id, undefined, mailKey), false);
  assert.equal(shouldSaveMailAttachments(store, inboxBot.id, { source: 'user', mailKey }, mailKey), false);
  assert.equal(shouldSaveMailAttachments(store, inboxBot.id, routineTurn, mailKey), false);
  assert.equal(shouldSaveMailAttachments(store, inboxBot.id, inboxTurn, 'gmail:another-message'), false);
  assert.equal(shouldSaveMailAttachments(store, inboxBot.id, inboxTurn, mailKey, undefined, { selected: 'account-b', received: 'account-a' }), false);
  assert.equal(shouldSaveMailAttachments(store, inboxBot.id, inboxTurn, mailKey, undefined, { selected: 'account-a' }), false);
  assert.equal(shouldSaveMailAttachments(store, inboxBot.id, inboxTurn, mailKey, false), false);
  assert.equal(shouldSaveMailAttachments(store, otherBot.id, { source: 'user' }, mailKey, true), true);

  setAutoSaveMail(store, false);
  assert.equal(shouldSaveMailAttachments(store, inboxBot.id, inboxTurn, mailKey, undefined, { selected: 'account-a', received: 'account-a' }), false);
});
