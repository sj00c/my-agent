import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Store } from './store.js';
import { FeatureError, type FeatureContext } from './feature-context.js';
import { installPreferences, readPreferences } from './preferences.js';
import { defaultPreferences } from '../shared/preferences.js';

async function fixture(t: TestContext, legacy?: unknown) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-preferences-'));
  const store = new Store(root); const app = express(); app.use(express.json({ limit: '1mb' }));
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('This fixture does not run an SDK.'); }, async approve() { return false; }, async review() { return { approved: false, input: {} }; },
  };
  if (legacy !== undefined) {
    store.db.exec('CREATE TABLE IF NOT EXISTS preferences_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    store.db.prepare("INSERT INTO preferences_settings VALUES('global',?)").run(JSON.stringify(legacy));
  }
  const service = installPreferences(context);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const patch = (body: unknown) => fetch(`${base}/api/preferences`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { context, base, patch };
}

test('preferences saved before desktop/sound/timezone fields existed still load and keep their values', async t => {
  const legacy = {
    theme: 'dark', locale: 'en', notifications: { enabled: false, completed: true, approval: false, badge: true },
    quickChatShortcut: 'Alt+Shift+Q', speech: { enabled: true, autoSpeak: true, language: 'en-US', voice: '', rate: 1.2 }, budget: { monthlyUsd: 5, monthlyTokens: null },
  };
  const { context, base, patch } = await fixture(t, legacy);
  const loaded = await (await fetch(`${base}/api/preferences`)).json();
  assert.equal(loaded.theme, 'dark');
  assert.equal(loaded.quickChatShortcut, 'Alt+Shift+Q');
  assert.deepEqual(loaded.sound, defaultPreferences.sound);
  assert.equal(loaded.captureShortcut, defaultPreferences.captureShortcut);
  assert.equal(loaded.spellCheck, true);
  assert.equal(loaded.timezone, '');
  assert.equal(loaded.hardwareAcceleration, true);
  const response = await patch({ sound: { tone: 'marimba' }, timezone: 'Asia/Seoul' });
  assert.equal(response.status, 200);
  const saved = readPreferences(context);
  assert.deepEqual(saved.sound, { enabled: true, tone: 'marimba' });
  assert.equal(saved.timezone, 'Asia/Seoul');
  assert.equal(saved.notifications.enabled, false);
  assert.equal(saved.speech.rate, 1.2);
});

test('conflicting shortcuts, unknown tones and invalid timezones are rejected without changing saved preferences', async t => {
  const { context, patch } = await fixture(t);
  assert.equal((await patch({ quickChatShortcut: 'CmdOrCtrl+Shift+K', captureShortcut: 'shift+CommandOrControl+k' })).status, 400);
  assert.equal((await patch({ sound: { tone: 'siren' } })).status, 400);
  assert.equal((await patch({ timezone: 'Mars/Olympus_Mons' })).status, 400);
  assert.equal((await patch({ hardwareAcceleration: 'off' })).status, 400);
  assert.deepEqual(readPreferences(context), defaultPreferences);
  assert.equal((await patch({ captureShortcut: '', hardwareAcceleration: false, spellCheck: false })).status, 200);
  assert.equal(readPreferences(context).captureShortcut, '');
  assert.equal(readPreferences(context).hardwareAcceleration, false);
});
