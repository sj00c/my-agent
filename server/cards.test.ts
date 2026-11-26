import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type ReviewResult } from './feature-context.js';
import { installCards, luhn } from './cards.js';
import { createToolBridge } from './tool-bridge.js';
import type { SecretStorage } from './secrets.js';
import type { SecureFillKind } from './computer.js';

const NUMBER = '4111111111111111';
const CVC = '737';
/** A secret printed as a value, not digits that happen to sit inside an id or timestamp (e.g. `…05:37:12.737Z`). */
const shows = (text: string, secret: string) => new RegExp(`(?<![0-9A-Za-z])${secret}(?![0-9A-Za-z])`).test(text);

class MemoryVault implements SecretStorage {
  readonly values = new Map<string, unknown>();
  reads = 0;
  async get<T>(id: string): Promise<T | undefined> { this.reads++; return this.values.get(id) as T | undefined; }
  async set(id: string, value: unknown): Promise<void> { this.values.set(id, structuredClone(value)); }
  async delete(id: string): Promise<void> { this.values.delete(id); }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-cards-'));
  const store = new Store(root), app = express(), vault = new MemoryVault();
  const fills: { origin: string; fields: { kind: SecureFillKind; value: string }[] }[] = [];
  let decision: (input: Record<string, unknown>) => ReviewResult = () => ({ approved: false, input: {} });
  app.use(express.json());
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('Synthetic fixture does not run models.'); }, async approve() { return false; },
    async review(input) { return decision(input.input); },
  };
  const bot = store.create('claude', undefined, 'Synthetic card test').session;
  const service = installCards(context, {
    vault,
    async fill(_context, _sessionId, request) {
      fills.push({ origin: request.origin, fields: request.fields });
      return { filled: request.fields.map(field => field.kind).filter(kind => kind !== 'cc-exp'), missing: ['cc-exp'] };
    },
  });
  const bridge = createToolBridge(context);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = Promise.withResolvers<void>();
    server.close(error => error ? closed.reject(error) : closed.resolve());
    await closed.promise; await bridge.close(); await service.close(); store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  };
  const run = bridge.openRun(bot.id, 'card-turn', new AbortController().signal);
  let calls = 0;
  const call = async (tool: string, input: Record<string, unknown>) => JSON.stringify(await run.handle({ type: 'bridge-request', id: `call-${calls++}`, capability: run.capability, method: 'call', tool, input }));
  return { bot, vault, fills, request, call, review(next: typeof decision) { decision = next; } };
}

test('card numbers and security codes never leave secure storage through API or tools', async t => {
  const f = await fixture(t);
  assert.ok(luhn(NUMBER));
  const created = await f.request('/api/cards', 'POST', { number: '4111 1111 1111 1111', expMonth: 12, expYear: new Date().getFullYear() + 2, cvc: CVC, holder: 'Synthetic Holder', nickname: 'Travel', sessionId: f.bot.id });
  assert.equal(created.status, 201, created.text);
  const listed = await f.request(`/api/cards?sessionId=${f.bot.id}`);
  f.review(() => ({ approved: true, input: {} }));
  const tool = await f.call('list_payment_cards', {});
  for (const output of [created.text, listed.text, tool]) {
    assert.ok(!shows(output, NUMBER) && !shows(output, CVC) && !output.includes('411111'), 'raw card data leaked');
    assert.match(output, /•••• 1111/);
  }
  const card = JSON.parse(created.text).card;
  assert.deepEqual([card.brand, card.last4, card.hasCvc], ['visa', '1111', true]);
  assert.equal((await f.request('/api/cards', 'POST', { number: '4111111111111112', expMonth: 1, expYear: 2099, holder: 'X' })).status, 400, 'Luhn-invalid number accepted');
});

test('card fill resolves secure values only after approval and only for the exact approved card', async t => {
  const f = await fixture(t);
  const created = JSON.parse((await f.request('/api/cards', 'POST', { number: NUMBER, expMonth: 3, expYear: new Date().getFullYear() + 1, cvc: CVC, holder: 'Synthetic Holder', sessionId: f.bot.id })).text).card;
  const input = { cardId: created.id, card: created.label, targetOrigin: 'https://shop.example.com' };
  f.review(() => ({ approved: false, input: {} }));
  const readsBefore = f.vault.reads;
  assert.match(await f.call('fill_payment_card', input), /Permission denied/);
  assert.equal(f.fills.length, 0);
  assert.equal(f.vault.reads, readsBefore, 'secure storage was read before approval');

  f.review(value => ({ approved: true, input: value }));
  assert.match(await f.call('fill_payment_card', { ...input, card: 'Visa •••• 9999' }), /라벨/);
  assert.match(await f.call('fill_payment_card', { ...input, targetOrigin: 'http://shop.example.com' }), /targetOrigin/);
  assert.equal(f.fills.length, 0);

  const result = await f.call('fill_payment_card', input);
  assert.equal(f.fills.length, 1);
  assert.equal(f.fills[0]!.origin, 'https://shop.example.com');
  assert.equal(f.fills[0]!.fields.find(field => field.kind === 'cc-number')?.value, NUMBER);
  assert.equal(f.fills[0]!.fields.find(field => field.kind === 'cc-csc')?.value, CVC);
  assert.ok(!shows(result, NUMBER) && !shows(result, CVC));
  assert.match(result, /cc-number/);
  const uses = await f.request(`/api/cards/uses?sessionId=${f.bot.id}`);
  assert.ok(!shows(uses.text, NUMBER) && !shows(uses.text, CVC));
  assert.match(uses.text, /shop\.example\.com/);
});

test('card scoped to another bot is unavailable', async t => {
  const f = await fixture(t);
  const created = JSON.parse((await f.request('/api/cards', 'POST', { number: NUMBER, expMonth: 3, expYear: new Date().getFullYear() + 1, holder: 'Synthetic Holder', sessionId: f.bot.id })).text).card;
  const other = await f.request('/api/cards', 'GET');
  assert.ok(!other.text.includes(created.id), 'bot-scoped card listed globally');
});
