import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import type { FeatureContext } from './feature-context.js';
import { installInitiative, registerHealthSource, type HealthItem } from './initiative.js';
import type { InitiativeHistoryEntry, Suggestion } from '../shared/initiative.js';

async function fixture(t: { after(callback: () => Promise<void> | void): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-initiative-'));
  const store = new Store(root), app = express(), topics: string[] = [];
  app.use(express.json());
  const context = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: () => undefined, changed: (topic: string) => { topics.push(topic); }, submission: () => undefined, onEvent: () => () => undefined,
    isReady: () => true, isBusy: () => false,
  } as unknown as FeatureContext;
  const initiative = installInitiative(context, { firstProbeMs: 3_600_000 });
  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.status ?? 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    initiative.close();
    const { promise, resolve } = Promise.withResolvers<void>(); server.close(() => resolve()); await promise;
    store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, url: string) => {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { context, initiative, call, topics };
}
const broken = (fingerprint: string, title = `${fingerprint} 다시 연결 필요`): HealthItem => ({ fingerprint, title, reason: '로그인 만료', target: { surface: 'plugins', page: 'installed' } });

test('a broken connection is one card, resolves by itself, comes back when it breaks again, and a dismissed one is never offered again', async t => {
  const f = await fixture(t);
  let items: HealthItem[] = [broken('a'), broken('b')];
  let failing = false;
  t.after(registerHealthSource(f.context, { id: 'svc', probe: () => { if (failing) throw new Error('probe down'); return items; } }));
  const pending = async () => ((await f.call('GET', '/api/initiative/suggestions?sessionId=bot-1')).body.suggestions as Suggestion[]).map(card => card.fingerprint).sort();
  const history = async () => ((await f.call('GET', '/api/initiative/history')).body.history as InitiativeHistoryEntry[]).reverse().map(entry => `${entry.actor} ${entry.title} ${entry.from}→${entry.to} ${entry.reason}`);

  f.initiative.probe(); f.initiative.probe();
  assert.deepEqual(await pending(), ['svc:a', 'svc:b'], 'one card per problem, shown in every chat');
  assert.equal((await history()).length, 2);
  assert.ok(f.topics.includes('initiative'));

  failing = true; items = [];
  f.initiative.probe();
  assert.deepEqual(await pending(), ['svc:a', 'svc:b'], 'a probe that fails resolves nothing');

  failing = false; items = [broken('b')];
  f.initiative.probe();
  assert.deepEqual(await pending(), ['svc:b']);
  items = [broken('a', 'a 다시 끊김'), broken('b')];
  f.initiative.probe();
  assert.deepEqual(await pending(), ['svc:a', 'svc:b'], 'broken again → offered again');

  const card = ((await f.call('GET', '/api/initiative/suggestions')).body.suggestions as Suggestion[]).find(item => item.fingerprint === 'svc:b')!;
  assert.equal((await f.call('POST', `/api/initiative/suggestions/${card.id}/dismiss`)).status, 200);
  assert.equal((await f.call('POST', `/api/initiative/suggestions/${card.id}/dismiss`)).status, 409);
  items = []; f.initiative.probe(); items = [broken('b')]; f.initiative.probe();
  assert.deepEqual(await pending(), [], '[무시] → never offered again, even after it recovers and breaks again');
  assert.deepEqual(await history(), [
    'auto a 다시 연결 필요 →pending 로그인 만료',
    'auto b 다시 연결 필요 →pending 로그인 만료',
    'auto a 다시 연결 필요 pending→resolved 다시 연결됨',
    'auto a 다시 끊김 resolved→pending 다시 끊김: 로그인 만료',
    'user b 다시 연결 필요 pending→dismissed 무시',
    'auto a 다시 끊김 pending→resolved 다시 연결됨',
  ]);
  assert.equal(((await f.call('GET', '/api/initiative/history?after=5')).body.history as InitiativeHistoryEntry[]).length, 1, 'the app reads only entries after the last it notified');
});
