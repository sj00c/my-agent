import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext } from './feature-context.js';
import { installSecrets, type SecretStorage } from './secrets.js';

class DeferredVault implements SecretStorage {
  readonly values = new Map<string, unknown>();
  private gate?: { entered: { promise: Promise<void>; resolve(): void }; release: { promise: Promise<void>; resolve(): void } };
  pauseNextWrite() {
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    this.gate = gate;
    return { entered: gate.entered.promise, release: gate.release.resolve };
  }
  async get<T>(id: string): Promise<T | undefined> { return this.values.get(id) as T | undefined; }
  async set(id: string, value: unknown): Promise<void> {
    const gate = this.gate;
    this.gate = undefined;
    if (gate) { gate.entered.resolve(); await gate.release.promise; }
    this.values.set(id, value);
  }
  async delete(id: string): Promise<void> { this.values.delete(id); }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-secret-race-'));
  const store = new Store(root), app = express(), vault = new DeferredVault();
  const deletionReceived = Promise.withResolvers<void>();
  app.use(express.json());
  app.use((req, _res, next) => { next(); if (req.method === 'DELETE') setImmediate(deletionReceived.resolve); });
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('Synthetic fixture does not run models.'); }, async approve() { return false; }, async review() { return { approved: false, input: {} }; },
  };
  const bot = store.create('claude', undefined, 'Synthetic secret test').session;
  const service = installSecrets(context, vault);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = Promise.withResolvers<void>();
    server.close(error => error ? closed.reject(error) : closed.resolve());
    await closed.promise; await service.close(); store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (url: string, method = 'GET', body?: unknown) => fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  return { store, context, vault, bot, request, deletionReceived: deletionReceived.promise };
}

test('bot cleanup waits for a pending creation and rolls back its lost ownership', async t => {
  const { store, context, vault, bot, request } = await fixture(t);
  const pause = vault.pauseNextWrite();
  const creating = request('/api/secrets', 'POST', { name: 'Synthetic key', value: 'synthetic-only-value', sessionId: bot.id });
  await pause.entered;
  context.deletingSessions.add(bot.id);
  const cleanup = Promise.all([...context.beforeDeleteSession].map(callback => callback(bot.id)));
  pause.release();
  assert.equal((await creating).status, 409);
  await cleanup;
  assert.equal(vault.values.size, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM feature_secrets').get()?.count, 0);
});

test('secret deletion cannot be undone by an awaiting replacement', async t => {
  const { store, vault, request, deletionReceived } = await fixture(t);
  const created = await (await request('/api/secrets', 'POST', { name: 'Synthetic key', value: 'synthetic-old-value' })).json() as { id: string };
  const pause = vault.pauseNextWrite();
  const replacing = request(`/api/secrets/${created.id}`, 'PUT', { value: 'synthetic-new-value' });
  await pause.entered;
  const deleting = request(`/api/secrets/${created.id}`, 'DELETE');
  await deletionReceived;
  pause.release();
  assert.equal((await replacing).status, 409);
  assert.equal((await deleting).status, 200);
  assert.equal(vault.values.size, 0);
  assert.equal(store.db.prepare('SELECT id FROM feature_secrets WHERE id = ?').get(created.id), undefined);
});

test('dismissal wins over an in-flight request fulfillment without retaining a vault value', async t => {
  const { store, context, vault, bot, request } = await fixture(t);
  await context.tools.get('request_secret')!.execute({ name: 'Synthetic requested key', reason: 'Synthetic race fixture' }, { sessionId: bot.id, turnId: 'synthetic-turn', signal: new AbortController().signal });
  const pending = store.db.prepare('SELECT id FROM feature_secret_requests').get() as { id: string };
  const pause = vault.pauseNextWrite();
  const fulfilling = request(`/api/secrets/requests/${pending.id}`, 'POST', { value: 'synthetic-requested-value' });
  await pause.entered;
  assert.equal((await request(`/api/secrets/requests/${pending.id}`, 'POST', { dismiss: true })).status, 200);
  pause.release();
  assert.equal((await fulfilling).status, 409);
  assert.equal(store.db.prepare('SELECT status FROM feature_secret_requests WHERE id = ?').get(pending.id)?.status, 'dismissed');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM feature_secrets').get()?.count, 0);
  assert.equal(vault.values.size, 0);
});

test('bot cleanup waits for request fulfillment before removing its request and credential', async t => {
  const { store, context, vault, bot, request } = await fixture(t);
  await context.tools.get('request_secret')!.execute({ name: 'Synthetic key', reason: 'Synthetic cleanup fixture' }, { sessionId: bot.id, turnId: 'synthetic-turn', signal: new AbortController().signal });
  const pending = store.db.prepare('SELECT id FROM feature_secret_requests').get() as { id: string };
  const pause = vault.pauseNextWrite();
  const fulfilling = request(`/api/secrets/requests/${pending.id}`, 'POST', { value: 'synthetic-only-value' });
  await pause.entered;
  context.deletingSessions.add(bot.id);
  const cleanup = Promise.all([...context.beforeDeleteSession].map(callback => callback(bot.id)));
  pause.release();
  assert.equal((await fulfilling).status, 409);
  await cleanup;
  assert.equal(vault.values.size, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM feature_secrets').get()?.count, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM feature_secret_requests').get()?.count, 0);
});
