import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import type { ApprovalInput, FeatureContext, ToolResult } from './feature-context.js';
import { blockedReason, installNativeApps, type NativeHelper } from './native-apps.js';

interface FakeApp { bundleId: string; name: string; pid: number; launchedAt: number; running: boolean }
function fakeHelper(apps: FakeApp[]) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const helper: NativeHelper = {
    async request(method, params = {}) {
      calls.push({ method, params });
      if (method === 'apps') return { running: apps.filter(app => app.running), launchable: [] };
      if (method === 'processInfo') { const app = apps.find(item => item.pid === params.pid); return app ? { ...app } : { pid: params.pid, running: false }; }
      if (method === 'permissions') return { accessibility: true, screenRecording: true, attribution: 'helper' };
      return { ok: true };
    },
    status: () => ({ state: 'running', path: '/synthetic', detail: '', buildCommand: 'synthetic' }),
    restart() {}, close() {},
  };
  return { helper, calls, dispatched: () => calls.filter(call => !['apps', 'processInfo', 'permissions'].includes(call.method)) };
}

async function fixture(t: TestContext, apps: FakeApp[], approve: (input: ApprovalInput) => boolean = () => true) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-native-apps-'));
  const store = new Store(root), app = express();
  app.use(express.json());
  const approvals: ApprovalInput[] = [];
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('Synthetic fixture does not run models.'); },
    async approve(input) { approvals.push(input); return approve(input); },
    async review() { return { approved: false, input: {} }; },
  };
  const fake = fakeHelper(apps);
  const service = installNativeApps(context, { helper: fake.helper, platform: 'darwin', async openUrl() {} });
  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.status ?? 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => { service.close(); server.close(); store.db.close(); await rm(root, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, 'Synthetic bot').session.id;
  const other = store.create('claude', undefined, 'Other synthetic bot').session.id;
  const call = (name: string, input: Record<string, unknown>, sessionId = bot): Promise<ToolResult> =>
    context.tools.get(name)!.execute(input, { sessionId, turnId: 'synthetic-turn', signal: new AbortController().signal });
  const http = async (method: string, route: string, body: unknown) => {
    const response = await fetch(`${base}${route}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const targetOf = (result: ToolResult) => {
    const first = result.content[0];
    const line = first?.type === 'text' ? first.text.split('\n').find(item => item.startsWith('target: ')) : undefined;
    assert.ok(line, 'resolve returns a target');
    return JSON.parse(line.slice('target: '.length)) as { pid: number; target_id: string; bundle_id: string };
  };
  return { context, fake, approvals, bot, other, call, http, targetOf };
}

const textEdit: FakeApp = { bundleId: 'com.apple.TextEdit', name: 'TextEdit', pid: 4101, launchedAt: 1_700_000_000_000, running: true };

test('blocklist covers terminals, scripting, password managers, security settings and My-bot itself', () => {
  for (const id of ['com.apple.Terminal', 'com.googlecode.iterm2', 'dev.warp.Warp-Stable', 'net.kovidgoyal.kitty', 'org.alacritty', 'com.github.wez.wezterm', 'com.mitchellh.ghostty', 'co.zeit.hyper',
    'com.apple.ScriptEditor2', 'com.apple.Automator', 'com.apple.shortcuts', 'com.1password.1password', 'com.agilebits.onepassword7', 'com.bitwarden.desktop', 'org.keepassxc.keepassxc',
    'com.apple.keychainaccess', 'com.apple.Passwords', 'com.apple.systempreferences', 'local.my-bot.desktop', 'local.my-bot.computer-use']) assert.ok(blockedReason(id), id);
  for (const id of ['com.apple.TextEdit', 'com.apple.calculator', 'com.apple.finder']) assert.equal(blockedReason(id), undefined, id);
});

test('blocked apps are refused before consent or any helper dispatch', async t => {
  const { call, fake, approvals } = await fixture(t, [{ bundleId: 'com.apple.Terminal', name: 'Terminal', pid: 4100, launchedAt: 1, running: true }, textEdit]);
  await assert.rejects(call('computer_resolve_app', { app: 'Terminal' }), (error: Error & { status?: number }) => error.status === 403 && /blocked/.test(error.message));
  await assert.rejects(call('computer_resolve_app', { app: 'com.apple.terminal' }), /blocked/);
  assert.equal(approvals.length, 0);
  assert.deepEqual(fake.dispatched(), []);
});

test('per-bot consent: refuse blocks, ask requires an approval, allow binds without asking', async t => {
  let allow = false;
  const { call, http, approvals, bot, other, targetOf } = await fixture(t, [textEdit], () => allow);
  assert.equal((await http('PUT', '/api/native-apps/grants', { sessionId: bot, bundleId: 'com.apple.TextEdit', name: 'TextEdit', decision: 'refuse' })).status, 200);
  await assert.rejects(call('computer_resolve_app', { app: 'TextEdit' }), /refused/);
  assert.equal(approvals.length, 0);

  await http('PUT', '/api/native-apps/grants', { sessionId: bot, bundleId: 'com.apple.TextEdit', decision: 'ask' });
  await assert.rejects(call('computer_resolve_app', { app: 'TextEdit' }), /did not allow/);
  assert.equal(approvals.at(-1)?.tool, 'computer_app_consent');
  assert.equal(approvals.at(-1)?.input.bundle_id, 'com.apple.TextEdit');
  allow = true;
  assert.equal(targetOf(await call('computer_resolve_app', { app: 'TextEdit' })).pid, textEdit.pid);

  const asked = approvals.length;
  await http('PUT', '/api/native-apps/grants', { sessionId: other, bundleId: 'com.apple.TextEdit', decision: 'allow' });
  await http('POST', '/api/native-apps/stop', {});
  targetOf(await call('computer_resolve_app', { app: 'textedit' }, other));
  assert.equal(approvals.length, asked, 'pre-allowed app needs no consent prompt');
  assert.equal((await http('PUT', '/api/native-apps/grants', { sessionId: bot, bundleId: 'com.apple.Terminal', decision: 'allow' })).status, 403);
});

test('stale, foreign, stopped, revoked and relaunched targets never reach the helper', async t => {
  const apps = [{ ...textEdit }];
  const { call, http, fake, bot, other, targetOf } = await fixture(t, apps);
  await http('PUT', '/api/native-apps/grants', { sessionId: bot, bundleId: 'com.apple.TextEdit', decision: 'allow' });
  const first = targetOf(await call('computer_resolve_app', { app: 'TextEdit' }));
  await call('computer_click', { ...first, x: 10, y: 20 });
  const click = fake.dispatched().at(-1)!;
  assert.equal(click.method, 'click');
  assert.deepEqual([click.params.pid, click.params.bundleId, click.params.launchedAt, click.params.x], [textEdit.pid, 'com.apple.TextEdit', textEdit.launchedAt, 10]);
  const sent = () => fake.dispatched().length;
  let count = sent();
  const rejected = async (input: Record<string, unknown>, pattern: RegExp, sessionId = bot) => {
    await assert.rejects(call('computer_click', { x: 1, y: 1, ...input }, sessionId), pattern);
    assert.equal(sent(), count, 'nothing dispatched');
  };

  await rejected({ pid: first.pid, target_id: `${first.target_id}x` }, /Stale or unknown target/);
  await rejected({ pid: first.pid + 1, target_id: first.target_id }, /Stale or unknown target/);
  await rejected({ ...first }, /Stale or unknown target/, other);

  const second = targetOf(await call('computer_resolve_app', { app: 'TextEdit' }));
  assert.notEqual(second.target_id, first.target_id);
  await rejected(first, /Stale or unknown target/);

  await http('POST', '/api/native-apps/stop', {});
  await rejected(second, /Stale or unknown target/);

  const third = targetOf(await call('computer_resolve_app', { app: 'TextEdit' }));
  await http('PUT', '/api/native-apps/grants', { sessionId: bot, bundleId: 'com.apple.TextEdit', decision: 'ask' });
  await rejected(third, /Stale or unknown target/);

  await http('PUT', '/api/native-apps/grants', { sessionId: bot, bundleId: 'com.apple.TextEdit', decision: 'allow' });
  const fourth = targetOf(await call('computer_resolve_app', { app: 'TextEdit' }));
  apps[0].launchedAt += 5000; // Same PID number, different process lifetime.
  await rejected(fourth, /exited or was relaunched/);
  await rejected(fourth, /Stale or unknown target/);

  const fifth = targetOf(await call('computer_resolve_app', { app: 'TextEdit' }));
  count = sent();
  await http('POST', '/api/native-apps/stop', { revoke: true });
  await rejected(fifth, /Stale or unknown target/);
  await assert.rejects(call('computer_resolve_app', { app: 'TextEdit' }), /refused/);
});

test('only one bot controls an app at a time', async t => {
  const { call, http, bot, other, targetOf } = await fixture(t, [textEdit]);
  for (const sessionId of [bot, other]) await http('PUT', '/api/native-apps/grants', { sessionId, bundleId: 'com.apple.TextEdit', decision: 'allow' });
  const mine = targetOf(await call('computer_resolve_app', { app: 'TextEdit' }));
  await assert.rejects(call('computer_resolve_app', { app: 'TextEdit' }, other), /Another bot/);
  await call('computer_click', { ...mine, x: 1, y: 1 });
});
