import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type ReviewResult } from './feature-context.js';
import { installOnePassword, type OnePasswordCli } from './onepassword.js';
import { createToolBridge } from './tool-bridge.js';
import { resolveSecret } from './secrets.js';
import type { SecureFillKind } from './computer.js';
import type { OnePasswordMove } from '../shared/credentials.js';

const PASSWORD = 'SYNTHETIC-OP-PASSWORD-VALUE';
const USERNAME = 'synthetic-octo-user';

/** Synthetic `op` boundary; records every command so tests can prove when values are revealed. */
class FakeCli implements OnePasswordCli {
  commands: string[][] = [];
  failMove = new Set(['broken']);
  vaultOf = new Map([['github', 'v1'], ['broken', 'v1']]);
  async locate() { return { path: '/opt/homebrew/bin/op', version: '2.30.0', verified: true }; }
  async run(args: string[]) {
    this.commands.push(args);
    const [noun, verb] = args;
    if (noun === 'account' && verb === 'list') return JSON.stringify([{ account_uuid: 'ACC1', email: 'me@example.com', url: 'my.1password.com' }]);
    if (noun === 'vault' && verb === 'list') return JSON.stringify([{ id: 'v1', name: 'Bots' }, { id: 'v2', name: 'Old' }]);
    if (noun === 'item' && verb === 'list') {
      const vault = args[args.indexOf('--vault') + 1];
      return JSON.stringify([...this.vaultOf].filter(([, owner]) => owner === vault).map(([id]) => ({ id, title: id === 'github' ? 'GitHub' : 'Broken', category: 'LOGIN', vault: { id: vault }, additional_information: USERNAME, urls: [{ href: 'https://github.com/login' }] })));
    }
    if (noun === 'item' && verb === 'get') return JSON.stringify({ id: args[2], title: 'GitHub', vault: { id: this.vaultOf.get(args[2]!) }, urls: [{ href: 'https://github.com/login' }], fields: [{ purpose: 'USERNAME', value: USERNAME }, { purpose: 'PASSWORD', type: 'CONCEALED', value: PASSWORD }] });
    if (noun === 'item' && verb === 'move') {
      if (this.failMove.has(args[2]!)) throw new FeatureError(502, '1Password CLI 작업에 실패했습니다.');
      this.vaultOf.set(args[2]!, args[args.indexOf('--destination-vault') + 1]!);
      return '';
    }
    throw new Error(`unexpected op ${args.join(' ')}`);
  }
  reveals() { return this.commands.filter(args => args[0] === 'item' && args[1] === 'get').length; }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-op-'));
  const store = new Store(root), app = express(), cli = new FakeCli();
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
  const bot = store.create('claude', undefined, 'Synthetic 1Password bot').session;
  const other = store.create('claude', undefined, 'Other bot').session;
  const service = installOnePassword(context, { cli, async fill(_context, _sessionId, request) { fills.push(request); return { filled: request.fields.map(field => field.kind), missing: [] }; } });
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
  assert.equal((await request('/api/onepassword/connect', 'POST', { accountUuid: 'ACC1' })).status, 200);
  assert.equal((await request(`/api/onepassword/bots/${bot.id}/vaults`, 'PUT', { vaultIds: ['v1'] })).status, 200);
  const run = bridge.openRun(bot.id, 'op-turn', new AbortController().signal);
  let calls = 0;
  const call = async (tool: string, input: Record<string, unknown>) => JSON.stringify(await run.handle({ type: 'bridge-request', id: `call-${calls++}`, capability: run.capability, method: 'call', tool, input }));
  return { context, cli, bot, other, fills, request, call, review(next: typeof decision) { decision = next; } };
}

test('1Password item listing is metadata only and credential grants resolve only after approval', async t => {
  const f = await fixture(t);
  f.review(value => ({ approved: true, input: value }));
  const listed = await f.call('onepassword_list_items', {});
  assert.match(listed, /GitHub/);
  assert.ok(!listed.includes(USERNAME) && !listed.includes(PASSWORD));
  assert.equal(f.cli.reveals(), 0);

  const input = { itemId: 'github', vaultId: 'v1', item: 'GitHub', field: 'password', target: 'staging deploy', delivery: 'host-env' };
  f.review(() => ({ approved: false, input: {} }));
  assert.match(await f.call('onepassword_use_credential', input), /Permission denied/);
  f.review(value => ({ approved: true, input: value }));
  assert.match(await f.call('onepassword_use_credential', { ...input, item: 'Look-alike' }), /제목/);
  assert.equal(JSON.parse((await f.request(`/api/onepassword/grants?sessionId=${f.bot.id}`)).text).grants.length, 0);

  const granted = await f.call('onepassword_use_credential', input);
  assert.ok(!granted.includes(PASSWORD));
  const secretId = /op_[a-f0-9]{32}/.exec(granted)?.[0];
  assert.ok(secretId, granted);
  assert.equal(f.cli.reveals(), 0, 'a grant must not reveal the value');
  await assert.rejects(resolveSecret(f.context, secretId, f.other.id), /승인/);
  assert.equal(await resolveSecret(f.context, secretId, f.bot.id), PASSWORD);
  assert.equal(f.cli.reveals(), 1);
  const uses = await f.request(`/api/onepassword/uses?sessionId=${f.bot.id}`);
  assert.ok(!uses.text.includes(PASSWORD));
});

test('1Password browser fill requires the item website and never returns values', async t => {
  const f = await fixture(t);
  f.review(value => ({ approved: true, input: value }));
  const input = { itemId: 'github', vaultId: 'v1', item: 'GitHub', field: 'login', delivery: 'browser-fill' };
  assert.match(await f.call('onepassword_use_credential', { ...input, target: 'https://github.com.evil.example' }), /일치하지 않/);
  assert.equal(f.fills.length, 0);
  assert.equal(f.cli.reveals(), 0, 'a mismatched site must not reveal the item');
  assert.match(await f.call('onepassword_use_credential', { ...input, vaultId: 'v2' }), /허용되지 않은/);
  const result = await f.call('onepassword_use_credential', { ...input, target: 'https://github.com' });
  assert.ok(!result.includes(PASSWORD) && !result.includes(USERNAME));
  assert.deepEqual(f.fills[0]!.fields.map(field => [field.kind, field.value]), [['username', USERNAME], ['current-password', PASSWORD]]);
  assert.equal(f.fills[0]!.origin, 'https://github.com');
});

test('vault move shows per-item progress, keeps partial failures and retries only failed items', async t => {
  const f = await fixture(t);
  const preview = await f.request('/api/onepassword/moves/preview', 'POST', { fromVaultId: 'v1', toVaultId: 'v2' });
  assert.equal(preview.status, 201, preview.text);
  const move = JSON.parse(preview.text).move as OnePasswordMove;
  assert.deepEqual(move.items.map(item => [item.itemId, item.status]), [['github', 'pending'], ['broken', 'pending']]);
  assert.equal(f.cli.commands.filter(args => args[1] === 'move').length, 0, 'preview must not move anything');
  const settled = async () => {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const current = (JSON.parse((await f.request('/api/onepassword/moves')).text).moves as OnePasswordMove[]).find(item => item.id === move.id)!;
      if (current.state !== 'running') return current;
      await yieldLoop();
    }
    throw new Error('move did not settle');
  };
  assert.equal((await f.request(`/api/onepassword/moves/${move.id}/start`, 'POST', {})).status, 202);
  const partial = await settled();
  assert.equal(partial.state, 'partial');
  assert.deepEqual(partial.items.map(item => item.status), ['moved', 'failed']);
  assert.ok(partial.items[1]!.error);
  f.cli.failMove.clear();
  assert.equal((await f.request(`/api/onepassword/moves/${move.id}/retry`, 'POST', {})).status, 202);
  const completed = await settled();
  assert.equal(completed.state, 'completed');
  assert.deepEqual(f.cli.commands.filter(args => args[1] === 'move').map(args => args[2]), ['github', 'broken', 'broken']);
});
