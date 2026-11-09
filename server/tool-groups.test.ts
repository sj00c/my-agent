import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type FeatureService, type ToolResult } from './feature-context.js';
import type { SecretStorage } from './secrets.js';
import { classifyTool, isConnectorTool, toolGroupSettings } from './tool-groups.js';
import { createToolBridge, type BridgeRequest } from './tool-bridge.js';
import { installApprovals } from './approvals.js';
import { installComputer } from './computer.js';
import { installConnectors } from './connectors.js';
import { installSecrets } from './secrets.js';
import { installAutomation } from './automation.js';
import { installProduct } from './product.js';
import { installVoice } from './voice.js';
import { installPreferences } from './preferences.js';
import { installHostTools } from './host-tools.js';
import { installArtifacts } from './artifacts.js';
import { installThreads } from './threads.js';
import { installListeners } from './listeners.js';
import { installSlack } from './slack.js';
import { installOnePassword } from './onepassword.js';
import { installCards } from './cards.js';
import { installWebLogins } from './logins.js';
import { installMail } from './mail.js';
import { installPlugins } from './plugins.js';
import { installNativeApps } from './native-apps.js';
import { installNaverBooking } from './naver-booking.js';
import { installDaangn } from './daangn.js';
import { installGoogle } from './google.js';
import { installDooray } from './dooray.js';
import { installWebSearch } from './web-search.js';
import { installChatImages } from './chat-images.js';
import { installHwpReport } from './hwp-report.js';
import { installOfficeForm } from './office-form.js';
import { installGoalGuard } from './goal-guard.js';
import type { ToolGroupInfo } from '../shared/product.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-tool-groups-'));
  const store = new Store(root); const app = express(); app.use(express.json());
  const reviews: string[] = [];
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('This fixture does not run an SDK.'); }, async approve() { return false; },
    async review(input) { reviews.push(input.tool); return { approved: true, input: input.input }; },
  };
  const bot = store.create('claude', undefined, 'Scoped bot').session;
  // Services close before the store they use.
  const cleanups: (() => unknown)[] = [];
  t.after(async () => { for (const cleanup of cleanups.toReversed()) await cleanup(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, store, app, context, bot, reviews, defer: (cleanup: () => unknown) => { cleanups.push(cleanup); } };
}

test('every registered built-in tool belongs to a feature group', async t => {
  const { context, defer } = await fixture(t);
  const values = new Map<string, unknown>();
  const vault: SecretStorage = { async get<T>(id: string) { return values.get(id) as T | undefined; }, async set(id, value) { values.set(id, value); }, async delete(id) { values.delete(id); } };
  // Mirrors the service list in server/index.ts.
  const services: FeatureService[] = [installApprovals(context), createToolBridge(context)];
  const connectors = installConnectors(context, vault);
  services.push(installPreferences(context), installSecrets(context, vault), installComputer(context), connectors, installProduct(context), installAutomation(context),
    installListeners(context), installSlack(context), installPlugins(context, connectors), installVoice(context), installHostTools(context), installArtifacts(context), installThreads(context),
    installOnePassword(context), installCards(context), installWebLogins(context), installMail(context), installNativeApps(context), installNaverBooking(context), installDaangn(context), installGoogle(context), installDooray(context),
    installWebSearch(context, { resolve: async () => { throw new Error('No credentials in tests.'); }, codexAccess: () => undefined }), installChatImages(context),
    installGoalGuard(context, { judge: async () => null }), installHwpReport(context, { verify: async () => { throw new Error('No network in tests.'); } }), installOfficeForm(context));
  defer(async () => { for (const service of services.toReversed()) await service.close(); });
  const names = [...context.tools.keys()];
  assert.ok(names.length > 100, `expected the full built-in tool set, got ${names.length}`);
  const unclassified = names.filter(name => !isConnectorTool(name) && classifyTool(name) === undefined);
  assert.deepEqual(unclassified, [], 'add these tools to server/tool-groups.ts');
  assert.equal(classifyTool('browser_navigate'), 'browser');
  assert.equal(classifyTool('gmail_send'), 'google');
  assert.equal(classifyTool('calendar_free_time'), 'naver_booking');
  assert.equal(classifyTool('fill_payment_card'), 'payments');
  assert.equal(classifyTool('list_saved_logins'), 'logins');
  assert.equal(classifyTool('login_fill'), 'logins');
  for (const name of ['hwp_report', 'office_inspect', 'office_fill']) assert.ok(names.includes(name) && classifyTool(name) === 'documents', `${name} is a documents tool`);
  for (const name of ['goal_set', 'goal_check']) assert.ok(names.includes(name) && classifyTool(name) === 'core', `${name} stays core: request work is checked whatever the bot can write`);
  assert.equal(classifyTool('mcp_0123456789abcdef_0123456789abcdef'), undefined);
});

test('disabled groups are hidden from the bridge list and refused on call', async t => {
  const { context, bot, reviews, defer } = await fixture(t);
  let executed = 0;
  const local = (name: string) => ({ name, description: name, risk: 'read' as const, inputSchema: { type: 'object' }, async execute(): Promise<ToolResult> { executed++; return { content: [{ type: 'text', text: 'ok' }] }; } });
  for (const name of ['browser_navigate', 'gmail_search', 'remember', 'goal_set', 'hwp_report', 'office_fill', 'mcp_0123456789abcdef_0123456789abcdef']) context.tools.set(name, local(name));
  const bridge = createToolBridge(context);
  defer(() => bridge.close());
  const groups = toolGroupSettings(context.store.db);
  groups.setEnabled(bot.id, ['google']);
  const run = bridge.openRun(bot.id, 'turn-1', new AbortController().signal);
  let id = 0;
  const call = (request: Partial<BridgeRequest>) => run.handle({ type: 'bridge-request', id: String(++id), capability: run.capability, method: 'call', ...request } as BridgeRequest);
  const listed = (await call({ method: 'list' }) as { tools: { name: string }[] }).tools.map(tool => tool.name);
  assert.ok(listed.includes('gmail_search') && listed.includes('remember') && listed.includes('workspace_read'));
  assert.ok(listed.includes('mcp_0123456789abcdef_0123456789abcdef'), 'connector tools follow their own switches');
  assert.equal(listed.includes('browser_navigate'), false);
  assert.ok(listed.includes('goal_set') && !listed.includes('hwp_report') && !listed.includes('office_fill'), 'the documents group is off, goal tools stay');
  assert.equal((await call({ tool: 'office_fill', input: {} }) as ToolResult).isError, true);
  const refused = await call({ tool: 'browser_navigate', input: {} }) as ToolResult;
  assert.equal(refused.isError, true);
  const notice = refused.content[0];
  assert.ok(notice?.type === 'text');
  assert.match(notice.text, /turned off/);
  assert.deepEqual(reviews, [], 'a refused call never reaches approval');
  assert.equal(executed, 0);
  const allowed = await call({ tool: 'gmail_search', input: {} }) as ToolResult;
  assert.equal(allowed.isError, undefined);
  assert.equal(executed, 1);
  groups.setEnabled(bot.id, ['google', 'browser']);
  assert.ok((await call({ method: 'list' }) as { tools: { name: string }[] }).tools.some(tool => tool.name === 'browser_navigate'));
  run.close();
});

test('tool-group API defaults to all on, validates group IDs and persists the enabled set', async t => {
  const { context, app, bot, defer } = await fixture(t);
  const product = installProduct(context);
  defer(() => product.close());
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  defer(() => { const closed = Promise.withResolvers<void>(); server.close(() => closed.resolve()); return closed.promise; });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/product/bots/${bot.id}/tool-groups`;
  const put = (body: unknown) => fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const initial = (await (await fetch(url)).json()).groups as ToolGroupInfo[];
  assert.ok(initial.every(group => group.enabled));
  assert.equal(initial.find(group => group.id === 'core')?.toggleable, false);
  assert.ok((initial.find(group => group.id === 'core')?.toolCount ?? 0) > 0, 'product registers core memory tools');
  assert.equal((await put({ enabled: ['browser', 'nope'] })).status, 400);
  assert.equal((await put({ enabled: 'browser' })).status, 400);
  const saved = (await (await put({ enabled: ['browser'] })).json()).groups as ToolGroupInfo[];
  assert.deepEqual(saved.filter(group => group.enabled).map(group => group.id), ['core', 'browser']);
  assert.deepEqual(((await (await fetch(url)).json()).groups as ToolGroupInfo[]).filter(group => !group.enabled).length, saved.length - 2);
});
