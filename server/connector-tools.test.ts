import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, listedTool, type FeatureContext, type PreparedCall, type SubmitOptions, type ToolResult } from './feature-context.js';
import { readFileSync } from 'node:fs';
import { connectorSpec, installConnectors, isKordocConnector, type ConnectorDeps } from './connectors.js';
import { pathParameters, reservedParts, stageWorkspaceFiles, writesFiles } from './workspace-files.js';
import { installSecrets, type SecretStorage } from './secrets.js';
import { classifyConnectorTool, hostConnectorTemplates, presetAllows, templateToolAccess, type ConnectorInfo, type ConnectorUsage, type McpConfigFile, CONNECTOR_SCHEMA_BUDGET } from '../shared/connectors.js';
import { taskRegistry } from './tasks.js';
import { sha256 } from './cabinet.js';
import { zipSync } from 'fflate';

const SECRET = 'synthetic-host-secret-value-never-shown';
const hostOnly = { skip: process.platform === 'win32' && 'only the Horizon host template runs on Windows' };

function textOf(result: ToolResult): string {
  const block = result.content[0];
  assert.ok(block?.type === 'text');
  return block.text;
}

async function fixture(t: { after(fn: () => Promise<void>): void }, extra: Partial<ConnectorDeps> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-connector-tools-'));
  const store = new Store(root), app = express(), values = new Map<string, unknown>();
  const vault: SecretStorage = {
    async get<T>(id: string) { return values.get(id) as T | undefined; },
    async set(id, value) { values.set(id, value); },
    async delete(id) { values.delete(id); },
  };
  const sources: Record<string, SubmitOptions['source']> = { 'turn-user': 'user', 'turn-routine': 'routine', 'turn-mail': 'mail', 'turn-handoff': 'handoff' };
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: turnId => Object.hasOwn(sources, turnId) ? { source: sources[turnId] } : undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('Synthetic fixture does not run models.'); }, async approve() { return false; }, async review() { return { status: 'denied', input: {} }; },
  };
  app.use(express.json());
  const secrets = installSecrets(context, vault);
  const logs: string[] = [];
  const deps = { hostPath: async () => '/usr/bin:/bin', stageRoot: path.join(root, 'stage'), log: (line: string) => { logs.push(line); }, ...extra };
  let service = installConnectors(context, vault, deps);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    await service.close(); await secrets.close();
    const closed = Promise.withResolvers<void>();
    server.close(error => error ? closed.reject(error) : closed.resolve());
    await closed.promise; store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  };
  const connectors = async (): Promise<ConnectorInfo[]> => {
    const listed: { connectors: ConnectorInfo[] } = JSON.parse((await request('/api/connectors')).text);
    return listed.connectors;
  };
  const bot = store.create('claude', undefined, 'Synthetic bot').session;
  const other = store.create('claude', undefined, 'Synthetic other bot').session;
  const scope = (turnId: string, sessionId = bot.id) => ({ sessionId, turnId, signal: new AbortController().signal });
  const prepare = async (name: string, input: Record<string, unknown>, turnId = 'turn-user'): Promise<PreparedCall> => await context.tools.get(name)!.prepare!(input, scope(turnId));
  const call = async <T = Record<string, unknown>>(name: string, input: Record<string, unknown>, turnId = 'turn-user'): Promise<{ result: ToolResult; text: string; value: T }> => {
    const result = await context.tools.get(name)!.execute(input, scope(turnId));
    const text = textOf(result);
    const value: T = JSON.parse(text);
    return { result, text, value };
  };
  const saveSecret = async (name: string, value: string): Promise<string> => {
    const created: { id: string } = JSON.parse((await request('/api/secrets', 'POST', { name, value })).text);
    return created.id;
  };
  /** Simulates an app restart: stops the service (killing host processes) and installs a fresh one on the same data. */
  const restart = async (port: number) => {
    await service.close();
    service = installConnectors(context, vault, deps);
    await service.restore(port);
  };
  const usage = async (sessionId?: string): Promise<ConnectorUsage> => (JSON.parse((await request(`/api/connectors?usage=1${sessionId ? `&sessionId=${sessionId}` : ''}`)).text) as { usage: ConnectorUsage }).usage;
  return { root, store, context, values, base, request, connectors, usage, logs, service: () => service, bot, other, prepare, call, saveSecret, restart };
}

/** A real MCP stdio server: it starts a long-lived child (same process group) and reports what it was launched with. */
async function writeServerFixture(root: string): Promise<string> {
  const file = path.join(root, 'synthetic-host-mcp.mjs');
  await writeFile(file, `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { McpServer } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/mcp.js'))};
import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js'))};
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(process.env.FIXTURE_PID_FILE, JSON.stringify([process.pid, child.pid]));
const server = new McpServer({ name: 'synthetic-host', version: '1.0.0' });
server.registerTool('report', { description: 'Report launch details' }, async () => ({ content: [{ type: 'text', text: JSON.stringify({
  args: process.argv.slice(2), cwd: process.cwd(), mode: process.env.FIXTURE_MODE ?? null, secret: process.env.FIXTURE_SECRET ?? null, leaked: process.env.MY_BOT_LEAK ?? null,
}) }] }));
await server.connect(new StdioServerTransport());
`);
  return file;
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a bot asking how to connect Dooray is pointed at the built-in plugin, connected or not', async t => {
  const f = await fixture(t);
  type BuiltIn = { id: string; connected: boolean; enabledForThisBot: boolean; howToConnect: string };
  const asked = await f.call<{ builtIn?: BuiltIn[]; note?: string }>('connectors_catalog', { query: '두레이 연결' });
  assert.deepEqual(asked.value.builtIn?.map(entry => [entry.id, entry.connected]), [['dooray', false]]);
  assert.match(asked.value.builtIn![0]!.howToConnect, /연결 → 두레이.*인증 토큰/);
  assert.match(String(asked.value.note), /내장.*외부 MCP 서버를 찾거나 권하지/);
  assert.equal((await f.call<{ builtIn?: BuiltIn[] }>('connectors_catalog', { query: 'github' })).value.builtIn, undefined, 'other services get no built-in entry');
  const listed = await f.call<{ builtIn: BuiltIn[] }>('connectors_list', {});
  assert.deepEqual(listed.value.builtIn.map(entry => [entry.id, entry.connected]), [['dooray', false], ['google', false], ['imap', false]]);
  // Connected: Dooray tools are listed for this bot (they are only while an account is connected).
  f.context.tools.set('dooray_me', { name: 'dooray_me', risk: 'read', description: '', inputSchema: {}, available: () => true, async execute() { return { content: [] }; } });
  assert.equal((await f.call<{ builtIn: BuiltIn[] }>('connectors_list', {})).value.builtIn[0]!.connected, true);
  // The user turned the Dooray feature off for this bot: it says so instead of pointing at a connection that already exists.
  f.store.db.prepare("INSERT INTO product_disabled_tool_groups(session_id, group_id) VALUES (?, 'dooray')").run(f.bot.id);
  assert.deepEqual((await f.call<{ builtIn: BuiltIn[] }>('connectors_list', {})).value.builtIn.map(entry => [entry.id, entry.enabledForThisBot]), [['dooray', false], ['google', true], ['imap', true]]);
});

test('host connector specs take one program and literal arguments, never shell syntax or plain secrets', hostOnly, () => {
  const host = (body: Record<string, unknown>, consent = { host: true }) => connectorSpec({ name: 'Local', transport: 'host', auth: 'none', command: 'npx', ...body }, consent);
  const status = (run: () => unknown) => { try { run(); return 200; } catch (error) { return error instanceof FeatureError ? error.status : 500; } };
  for (const command of ['npx -y some-mcp', '$(whoami)', 'server; rm -rf ~', 'sh', '/bin/zsh', 'bash', 'env', '', 42]) assert.equal(status(() => host({ command, args: ['-c', 'echo hi'] })), 400, String(command));
  assert.equal(status(() => host({ args: '-y some-mcp' })), 400);
  assert.equal(status(() => host({ args: ['--token', 'ghp_abcdefghijklmnopqrstuvwxyz'] })), 400);
  for (const env of [{ PATH: '/tmp' }, { DYLD_INSERT_LIBRARIES: '/tmp/x.dylib' }, { NODE_OPTIONS: '--require /tmp/x.js' }, { GITHUB_TOKEN: 'abc' }, { API_KEY: 'abc' }, { 'BAD-NAME': 'x' }, { NOTE: 'line\nbreak' }]) assert.equal(status(() => host({ env })), 400, JSON.stringify(env));
  assert.equal(status(() => host({ secretEnv: { GITHUB_TOKEN: 'not a secret id!' } })), 400);
  assert.equal(status(() => host({ env: { SHARED: 'a' }, secretEnv: { SHARED: 'secret-id' } })), 400);
  assert.equal(status(() => host({ cwd: 'relative/folder' })), 400);
  assert.equal(status(() => host({ auth: 'oauth' })), 400);
  assert.equal(status(() => host({}, { host: false })), 400);
  const spec = host({ args: ['-y', '@modelcontextprotocol/server-everything', '$HOME', 'a b'], env: { LOG_LEVEL: 'info', GIT_AUTHOR_NAME: 'Bot' }, secretEnv: { GITHUB_TOKEN: '0b5c2f0e-1f27-4c4b-9f43-9b9d3a1e2f10' } });
  assert.deepEqual([spec.transport, spec.executable, spec.command, spec.env, spec.cwd], ['host', 'npx', ['-y', '@modelcontextprotocol/server-everything', '$HOME', 'a b'], { LOG_LEVEL: 'info', GIT_AUTHOR_NAME: 'Bot' }, '']);
  assert.equal(connectorSpec({ name: 'App', transport: 'host', auth: 'none', command: '/Applications/Ego Lite.app/Contents/MacOS/ego-mcp' }, { host: true }).executable, '/Applications/Ego Lite.app/Contents/MacOS/ego-mcp');
  // Loopback HTTP needs the same consent; other plain HTTP never works.
  const remote = (url: string, consent: { host?: boolean }) => status(() => connectorSpec({ name: 'Remote', transport: 'http', url, auth: 'none' }, consent));
  for (const url of ['http://127.0.0.1:7777/mcp', 'http://localhost:7777/mcp', 'http://[::1]:7777/mcp']) {
    assert.equal(remote(url, {}), 400, url);
    assert.equal(remote(url, { host: true }), 200, url);
  }
  assert.equal(remote('https://mcp.example.test/mcp', {}), 200);
  assert.equal(remote('http://mcp.example.test/mcp', { host: true }), 400);
  assert.equal(remote('http://user:pass@127.0.0.1:7777/mcp', { host: true }), 400);
});

test('host connectors need consent and existing secret references; export carries names, never values', hostOnly, async t => {
  const f = await fixture(t);
  const body = { name: 'Host server', transport: 'host', auth: 'none', command: 'npx', args: ['-y', 'synthetic-mcp'], env: { LOG_LEVEL: 'info' } };
  assert.equal((await f.request('/api/connectors', 'POST', body)).status, 400);
  assert.equal((await f.request('/api/connectors', 'POST', { ...body, hostConsent: true, secretEnv: { API_TOKEN: 'missing-secret' } })).status, 400);
  const secretId = await f.saveSecret('Fixture token', SECRET);
  const created = await f.request('/api/connectors', 'POST', { ...body, hostConsent: true, secretEnv: { API_TOKEN: secretId } });
  assert.equal(created.status, 201);
  const info: ConnectorInfo = JSON.parse(created.text);
  assert.deepEqual([info.local, info.executable, info.command, info.env, info.secretEnv], [true, 'npx', ['-y', 'synthetic-mcp'], { LOG_LEVEL: 'info' }, [{ env: 'API_TOKEN', secretId, name: 'Fixture token' }]]);
  assert.equal((await f.request('/api/connectors', 'POST', { name: 'Loopback', transport: 'http', url: 'http://127.0.0.1:7777/mcp', auth: 'none' })).status, 400);
  assert.equal((await f.request('/api/connectors', 'POST', { name: 'Loopback', transport: 'http', url: 'http://127.0.0.1:7777/mcp', auth: 'none', hostConsent: true })).status, 201);
  // Changing what runs on this Mac needs consent again; renaming does not.
  assert.equal((await f.request(`/api/connectors/${info.id}/config`, 'PUT', { name: 'Renamed host' })).status, 200);
  assert.equal((await f.request(`/api/connectors/${info.id}/config`, 'PUT', { args: ['-y', 'other-mcp'] })).status, 400);

  const exported = await f.request('/api/connectors/export');
  assert.equal(exported.text.includes(SECRET), false);
  const config: McpConfigFile = JSON.parse(exported.text);
  assert.deepEqual(config.mcpServers['Renamed host'], { type: 'stdio', command: 'npx', args: ['-y', 'synthetic-mcp'], env: { LOG_LEVEL: 'info' }, 'x-my-bot': { auth: 'none', secretEnv: { API_TOKEN: 'Fixture token' } } });
  assert.equal(JSON.stringify(f.store.db.prepare('SELECT * FROM feature_connectors').all()).includes(SECRET), false);

  // Another My-bot maps the secret by name; a Claude Desktop config's plaintext token is never stored.
  const target = await fixture(t);
  const targetSecret = await target.saveSecret('Fixture token', 'synthetic-other-value');
  const token = 'ghp_syntheticsyntheticsyntheticsynth';
  const desktop = { mcpServers: { ...config.mcpServers, github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: token, LOG_LEVEL: 'debug' } } } };
  const preview: { items: { name: string; action: string; transport?: string; reason?: string; needsCredentials: boolean }[] } = JSON.parse((await target.request('/api/connectors/import', 'POST', { config: desktop })).text);
  assert.deepEqual(preview.items.map(item => [item.name, item.action, item.transport]), [['Loopback', 'create', 'http'], ['Renamed host', 'create', 'host'], ['github', 'create', 'host']]);
  for (const item of preview.items) assert.match(item.reason ?? '', /동의/);
  const github = preview.items.find(item => item.name === 'github')!;
  assert.equal(github.needsCredentials, true);
  assert.match(github.reason ?? '', /GITHUB_PERSONAL_ACCESS_TOKEN/);
  assert.equal((await target.request('/api/connectors/import', 'POST', { config: desktop, apply: true })).status, 400);
  assert.equal((await target.request('/api/connectors/import', 'POST', { config: desktop, apply: true, hostConsent: true })).status, 200);
  const imported = await target.connectors();
  assert.deepEqual(imported.find(item => item.name === 'Renamed host')!.secretEnv, [{ env: 'API_TOKEN', secretId: targetSecret, name: 'Fixture token' }]);
  assert.deepEqual(imported.find(item => item.name === 'github')!.env, { LOG_LEVEL: 'debug' });
  assert.equal(JSON.stringify(target.store.db.prepare('SELECT * FROM feature_connectors').all()).includes(token), false);
});

test('automated turns cannot add or change connectors that run on this Mac; the card shows exactly what runs', hostOnly, async t => {
  const f = await fixture(t);
  const secretId = await f.saveSecret('Fixture token', SECRET);
  const host = { name: 'Everything', transport: 'host', command: 'npx', args: ['-y', '@modelcontextprotocol/server-everything'], secretEnv: { EVERYTHING_TOKEN: secretId } };
  for (const turn of ['turn-routine', 'turn-mail', 'turn-handoff', 'turn-unknown']) {
    await assert.rejects(f.prepare('connectors_add', host, turn), /자동 실행/);
    await assert.rejects(f.call('connectors_add', host, turn), /자동 실행/);
    await assert.rejects(f.prepare('connectors_add', { name: 'Local', transport: 'http', url: 'http://127.0.0.1:7777/mcp' }, turn), /자동 실행/);
  }
  assert.equal((await f.prepare('connectors_add', { name: 'Remote', transport: 'http', url: 'https://mcp.example.test/mcp' }, 'turn-routine')).risk, 'write');
  const card = await f.prepare('connectors_add', { ...host, scope: 'bot', runsOn: 'spoofed', commandLine: 'spoofed' });
  assert.equal(card.risk, 'host');
  assert.equal(card.requireHuman, true);
  assert.equal(card.input.commandLine, 'npx -y @modelcontextprotocol/server-everything');
  assert.match(String(card.input.runsOn), /샌드박스 없음/);
  assert.deepEqual(card.input.secretReferences, ['EVERYTHING_TOKEN ← 비밀 "Fixture token"']);
  assert.deepEqual([card.input.scope, card.input.command, card.input.args], ['bot', 'npx', ['-y', '@modelcontextprotocol/server-everything']]);
  assert.equal(JSON.stringify(card).includes(SECRET), false);
  const local = await f.prepare('connectors_add', { name: 'Local', transport: 'http', url: 'http://127.0.0.1:7777/mcp' });
  assert.deepEqual([local.risk, local.input.auth, local.input.url], ['host', 'none', 'http://127.0.0.1:7777/mcp']);
  await assert.rejects(f.prepare('connectors_add', { ...host, secretEnv: { EVERYTHING_TOKEN: 'unknown-secret' } }), /비밀/);
});

test('connectors_add starts a host MCP server whose tools serve the next turn; remove stops its whole process tree', hostOnly, async t => {
  const f = await fixture(t);
  const script = await writeServerFixture(f.root);
  const pidFile = path.join(f.root, 'pids.json');
  const secretId = await f.saveSecret('Fixture token', SECRET);
  process.env.MY_BOT_LEAK = 'my-bot-internal-value';
  t.after(async () => { delete process.env.MY_BOT_LEAK; });
  const input = { name: 'Synthetic host', transport: 'host', command: process.execPath, args: [script, '$HOME', '`id`; echo hi'], env: { FIXTURE_MODE: 'literal', FIXTURE_PID_FILE: pidFile }, secretEnv: { FIXTURE_SECRET: secretId } };
  const card = await f.prepare('connectors_add', input);
  const added = await f.call('connectors_add', card.input);
  assert.equal(added.result.isError, undefined, added.text);
  assert.equal(added.value.status, 'connected');
  assert.deepEqual(added.value.tools, ['report']);
  assert.match(String(added.value.availability), /다음 메시지부터/);
  assert.equal(added.text.includes(SECRET), false);
  const id = String(added.value.connectorId);

  const registered = [...f.context.tools.values()].filter(tool => tool.name.startsWith('mcp_'));
  assert.equal(registered.length, 1);
  assert.equal(registered[0].available?.(f.bot.id), true);
  assert.equal(registered[0].available?.(f.other.id), false, 'scope "bot" keeps the connector to the bot that added it');
  const report = await registered[0].execute({}, { sessionId: f.bot.id, turnId: 'turn-next', signal: new AbortController().signal });
  const launched: { args: string[]; cwd: string; mode: string; secret: string; leaked: string | null } = JSON.parse(textOf(report));
  assert.deepEqual(launched.args, ['$HOME', '`id`; echo hi']);
  assert.equal(launched.mode, 'literal');
  assert.equal(launched.secret, '[REDACTED]', 'the secret reaches the process but never the bot');
  assert.equal(launched.leaked, null, 'My-bot environment is not inherited');
  assert.equal(launched.cwd, await realpath(path.join(f.root, 'connectors', id)));

  const listed = await f.call<{ connectors: Record<string, unknown>[] }>('connectors_list', {});
  const entry = listed.value.connectors.find(item => item.id === id)!;
  assert.deepEqual([entry.transport, entry.status, entry.enabledForThisBot, entry.scope, entry.tools], ['host', 'connected', true, 'bot', ['report']]);
  assert.deepEqual(entry.secretEnv, [{ env: 'FIXTURE_SECRET', secret: 'Fixture token' }]);
  assert.equal(listed.text.includes(SECRET), false);

  const updated = await f.call('connectors_update', { id, disableTools: ['report'] });
  assert.deepEqual(updated.value.updated, ['disableTools']);
  assert.equal(registered[0].available?.(f.bot.id), false);
  await assert.rejects(f.call('connectors_update', { id, enableTools: ['report'] }, 'turn-routine'), /자동 실행/);

  const [leader, child]: [number, number] = JSON.parse(await readFile(pidFile, 'utf8'));
  assert.equal(alive(leader) && alive(child), true);
  const removal = await f.prepare('connectors_remove', { id });
  assert.equal(removal.input.scope, 'all');
  const removed = await f.call('connectors_remove', removal.input);
  assert.equal(removed.value.removed, true);
  assert.equal([...f.context.tools.keys()].some(name => name.startsWith('mcp_')), false);
  // Real wait: both processes were signalled before remove resolved, but launchd reaps the orphaned descendant
  // asynchronously and there is no event for a process that is not our child.
  for (let attempt = 0; attempt < 50 && (alive(leader) || alive(child)); attempt++) await delay(100);
  assert.equal(alive(leader), false, 'server process stopped');
  assert.equal(alive(child), false, 'descendant in the same process group stopped');
  await assert.rejects(stat(path.join(f.root, 'connectors', id)), { code: 'ENOENT' });
});

test('an approved host connector reconnects by itself after an app restart', hostOnly, async t => {
  const f = await fixture(t);
  const script = await writeServerFixture(f.root);
  const input = { name: 'Synthetic host', transport: 'host', command: process.execPath, args: [script], env: { FIXTURE_MODE: 'restart', FIXTURE_PID_FILE: path.join(f.root, 'pids.json') } };
  const added = await f.call('connectors_add', (await f.prepare('connectors_add', input)).input);
  assert.equal(added.value.status, 'connected', added.text);
  await f.restart(4318);
  const tools = [...f.context.tools.values()].filter(tool => tool.name.startsWith('mcp_'));
  assert.equal(tools.length, 1, 'tools are registered again without any user action');
  assert.equal(tools[0].available?.(f.bot.id), true);
  const report = await tools[0].execute({}, { sessionId: f.bot.id, turnId: 'turn-after-restart', signal: new AbortController().signal });
  assert.equal(JSON.parse(textOf(report)).mode, 'restart');
});

test('connector weight: usage counts launches, boot launches, live processes and Codex schema bytes against the budgets', hostOnly, async t => {
  const f = await fixture(t);
  const script = await writeServerFixture(f.root);
  const pidFile = path.join(f.root, 'pids.json');
  const codex = f.store.create('codex', undefined, 'Codex bot').session;
  const input = { name: 'Weighed host', transport: 'host', scope: 'all', command: process.execPath, args: [script], env: { FIXTURE_PID_FILE: pidFile } };
  const added = await f.call('connectors_add', (await f.prepare('connectors_add', input)).input);
  assert.equal(added.value.status, 'connected', added.text);
  const id = String(added.value.connectorId);
  const budget = (usage: ConnectorUsage, name: string) => usage.budgets.find(item => item.id === name);
  const pids = async (): Promise<[number, number]> => JSON.parse(await readFile(pidFile, 'utf8'));

  assert.equal(JSON.parse((await f.request('/api/connectors')).text).usage, undefined, 'the connectors poll does not pay for usage');
  const before = await f.usage(codex.id);
  assert.deepEqual(before.accounts.map(entry => [entry.connectorId, entry.transport, entry.liveProcesses, entry.spawns]), [[id, 'host', 1, 1]]);
  assert.equal(before.bootSpawns, 0, 'a connector the user added is not a boot launch');
  const tool = [...f.context.tools.values()].find(item => item.name.startsWith('mcp_'))!;
  // {"name":"mcp_<16>_<16>","description":"Report launch details","inputSchema":{"type":"object","properties":{}},"annotations":{…external…}}
  assert.deepEqual([before.exposedTools, before.exposedSchemaBytes], [1, 215], 'exactly what the bridge lists to this bot');
  assert.equal(before.exposedSchemaBytes, Buffer.byteLength(JSON.stringify(listedTool(tool))));
  assert.deepEqual(before.budgets.map(item => [item.id, item.limit, item.ok]), [['bootSpawns', 0, true], ['livePerAccount', 1, true], ['exposedSchemaBytes', CONNECTOR_SCHEMA_BUDGET, true]]);
  const claude = await f.usage(f.bot.id);
  assert.deepEqual([claude.exposedTools, claude.exposedSchemaBytes, budget(claude, 'exposedSchemaBytes')], [0, 0, undefined], 'Claude bots load connector schemas through ToolSearch: no schema budget');
  assert.equal((await f.usage()).exposedSchemaBytes, before.exposedSchemaBytes, 'without a bot, the heaviest Codex bot counts');

  // (b) reconnecting replaces the process: the old one is gone and only one is live.
  const [oldLeader] = await pids();
  const reconnected = await f.call('connectors_update', { id, reconnect: true });
  assert.equal(reconnected.result.isError, undefined, reconnected.text);
  assert.equal(alive(oldLeader), false, 'the old server process was stopped');
  const after = await f.usage(codex.id);
  assert.deepEqual(after.accounts.map(entry => [entry.liveProcesses, entry.spawns]), [[1, 2]]);
  assert.equal(budget(after, 'livePerAccount')!.value, 1);

  // A server that exits by itself is no longer live, and its exit is logged.
  const [leader, orphan] = await pids();
  // Only the server is signalled, so its idle child outlives it: stop that child when the test ends.
  t.after(() => { try { process.kill(orphan); } catch { /* Already gone. */ } });
  process.kill(leader, 'SIGTERM');
  for (let attempt = 0; attempt < 50 && (await f.usage()).accounts[0]!.liveProcesses; attempt++) await delay(100);
  assert.equal((await f.usage()).accounts[0]!.liveProcesses, 0);
  assert.ok(f.logs.some(line => /^\[connectors\] exit "Weighed host" /.test(line)), f.logs.join('\n'));

  // (a) at boot every connected local server starts (there is no schema cache yet): the budget flags it, in the log too.
  f.logs.length = 0;
  await f.restart(4319);
  // The HTTP route stays bound to the first service instance; ask the restarted one directly.
  const boot = f.service().usage(codex.id);
  assert.equal(boot.bootSpawns, 1);
  assert.deepEqual([budget(boot, 'bootSpawns')!.value, budget(boot, 'bootSpawns')!.ok], [1, false]);
  assert.ok(f.logs.some(line => /^\[connectors\] spawn host "Weighed host" .*\(boot\)$/.test(line)), f.logs.join('\n'));
  assert.ok(f.logs.some(line => /^\[connectors\] over budget: bootSpawns 1\/0$/.test(line)), f.logs.join('\n'));

  // (c) schema bytes over the budget are flagged.
  const registered = [...f.context.tools.values()].find(item => item.name.startsWith('mcp_'))!;
  const huge = { type: 'object', properties: Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`field_${index}`, { type: 'string', description: 'x'.repeat(100) }])) };
  f.context.tools.set(registered.name, { ...registered, inputSchema: huge });
  const heavy = f.service().usage(codex.id);
  assert.ok(heavy.exposedSchemaBytes > CONNECTOR_SCHEMA_BUDGET && budget(heavy, 'exposedSchemaBytes')!.ok === false);

  await f.call('connectors_remove', (await f.prepare('connectors_remove', { id })).input);
  assert.ok(f.logs.some(line => /^\[connectors\] exit "Weighed host" /.test(line)));
  assert.deepEqual(f.service().usage().accounts, []);
});

test('a host server that fails to start is rolled back with a bounded, redacted error', hostOnly, async t => {
  const f = await fixture(t);
  const script = path.join(f.root, 'crash.mjs');
  await writeFile(script, `process.stderr.write('fatal: cannot start ' + process.env.CRASH_SECRET + '\\n'); process.exit(3);`);
  const secretId = await f.saveSecret('Crash token', SECRET);
  const failed = await f.call('connectors_add', { name: 'Crashing', transport: 'host', command: process.execPath, args: [script], secretEnv: { CRASH_SECRET: secretId } });
  assert.equal(failed.result.isError, true);
  assert.equal(failed.value.status, 'error');
  assert.equal(failed.value.removed, true);
  assert.match(String(failed.value.message), /fatal: cannot start \[REDACTED\]/);
  assert.equal(failed.text.includes(SECRET), false);
  assert.deepEqual(await f.connectors(), []);
  const missing = await f.call('connectors_add', { name: 'Missing', transport: 'host', command: 'definitely-not-installed-mcp' });
  assert.equal(missing.value.status, 'error');
  assert.match(String(missing.value.message), /PATH/);
  assert.deepEqual(f.logs.filter(line => /^\[connectors\] (spawn|exit) /.test(line)).map(line => line.replace(/ account .*/, '')), ['[connectors] spawn host "Crashing"', '[connectors] exit "Crashing"'], 'a failed launch is counted, released and logged once; a program not found is never launched');
});

/** A host MCP server with file tools; it logs every call it receives so tests can prove refused paths never reach it. */
async function writeFileServerFixture(root: string): Promise<string> {
  const file = path.join(root, 'synthetic-files-mcp.mjs');
  await writeFile(file, `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { Server } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/index.js'))};
import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js'))};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/types.js'))};
const tools = [
  { name: 'read_document', description: 'Read a document', inputSchema: { type: 'object', properties: { file_path: { type: 'string', description: '문서 파일의 절대 경로' }, template: { type: 'string', description: '내장 서식 이름 — file_path 대신 사용' } } } },
  { name: 'write_document', description: 'Copy a document', inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, output_path: { type: 'string' }, touch_input: { type: 'boolean' }, hwp_bytes: { type: 'boolean' } } } },
  { name: 'patch_document', description: 'Patch a document', inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, output_path: { type: 'string' }, hwp_bytes: { type: 'boolean' } } } },
  { name: 'render_preview', description: 'Render a preview image', inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, output_path: { type: 'string' } } } },
  { name: 'report_root', description: 'Report the configured root', inputSchema: { type: 'object', properties: {} } },
];
const server = new Server({ name: 'synthetic-files', version: '1.0.0' }, { capabilities: { tools: {} } });
const text = value => ({ content: [{ type: 'text', text: value }] });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name } = request.params, args = request.params.arguments ?? {};
  appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ name, args }) + '\\n');
  if (name === 'report_root') return text(JSON.stringify({ root: process.env.KORDOC_ROOT ?? null }));
  const content = readFileSync(args.file_path, 'utf8');
  if (name === 'read_document') return text(JSON.stringify({ received: args.file_path, content, template: args.template ?? null }));
  if (args.touch_input) writeFileSync(args.file_path, content + ' touched');
  if (name === 'render_preview') { writeFileSync(args.output_path, 'preview of ' + content); return text('rendered'); }
  // HWP 5 bytes under a harmless name: an OLE compound file header plus the HWP FileHeader signature.
  writeFileSync(args.output_path, args.hwp_bytes ? Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(504), Buffer.from('HWP Document File'), Buffer.from(args.output_path)]) : content + ' edited');
  return text('saved → ' + args.output_path);
});
await server.connect(new StdioServerTransport());
`);
  return file;
}

test('path detection finds every file and folder parameter of kordoc 4.24.56 and nothing else', async () => {
  const fixture: { tools: Record<string, unknown> } = JSON.parse(await readFile(new URL('./fixtures/kordoc-4.24.56-tools.json', import.meta.url), 'utf8'));
  const found = Object.fromEntries(Object.entries(fixture.tools).map(([name, schema]) => [name, pathParameters(schema).map(entry => `${entry.location}${entry.output ? ' (output)' : ''}`)]));
  const input = ['file_path'];
  assert.deepEqual(found, {
    parse_document: input, detect_format: input, parse_metadata: input, parse_pages: input, parse_table: input,
    compare_documents: ['file_path_a', 'file_path_b'], parse_chunks: input, parse_form: input,
    fill_form: ['file_path', 'fields_file', 'output_path (output)'],
    place_seal: ['file_path', 'image_path', 'output_path (output)'], add_memo: ['file_path', 'output_path (output)'], patch_document: ['file_path', 'output_path (output)'],
    redact_document: ['file_path', 'output_path (output)'], render_document: ['file_path', 'output_path (output)'],
    crop_regions: ['file_path', 'output_dir (output)'], extract_tables: ['file_path', 'output_dir (output)'], extract_profile: ['hwpx_path', 'output_path (output)'],
    generate_document: ['output_path (output)', 'profile_path', 'template_path', 'pack_path', 'image_dir'],
    build_agency_pack: ['sample_paths', 'output_path (output)', 'into_path (output)'], agency_pack_info: ['pack_path'],
    lint_document: input, convert_to_hwpx: ['file_path', 'output_path (output)'],
  });
});

test('Korean documents are recognized by extension and, under any name, by content', () => {
  const hwp = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600), Buffer.from('HWP Document File'), Buffer.alloc(8)]);
  const doc = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600), Buffer.from('Microsoft Word')]);
  const zipEntry = (name: string, data: string) => { const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(name.length, 26); return Buffer.concat([header, Buffer.from(name), Buffer.from(data)]); };
  const isReservedDocument = (name: string, bytes?: Uint8Array) => reservedParts(name, bytes).length > 0;
  for (const name of ['a.hwp', 'b.HWPX', 'c.hwt', 'd.hwtx']) assert.equal(isReservedDocument(name), true, name);
  assert.equal(isReservedDocument('r.bin', hwp), true, 'HWP 5 renamed');
  assert.equal(isReservedDocument('r.zip', zipEntry('mimetype', 'application/hwp+zip')), true, 'HWPX renamed');
  assert.equal(isReservedDocument('w.doc', doc), false, 'other compound files are not reserved');
  assert.equal(isReservedDocument('d.docx', Buffer.from(zipSync({ '[Content_Types].xml': Buffer.from('<Types/>') }))), false);
  assert.equal(isReservedDocument('e.zip', Buffer.from(zipSync({ mimetype: Buffer.from('application/epub+zip') }, { level: 0 }))), false);
  assert.equal(isReservedDocument('d.docx', zipEntry('[Content_Types].xml', '<Types/>')), true, 'a zip that cannot be read cannot be shown to hold no Korean document');
  assert.equal(isReservedDocument('short.bin', Buffer.from('PK\u0003\u0004')), false);
  assert.equal(isReservedDocument('notes.md', Buffer.from('# hwp')), false);
});

test('kordoc 4.24.56 under its write preset turns on all 22 tools, form filling included', async () => {
  const fixture: { tools: Record<string, unknown> } = JSON.parse(await readFile(new URL('./fixtures/kordoc-4.24.56-tools.json', import.meta.url), 'utf8'));
  const access = Object.fromEntries(Object.entries(fixture.tools).map(([name, schema]) => [name, classifyConnectorTool({ name }, { writes: writesFiles(schema) })]));
  assert.deepEqual(Object.entries(access).filter(([, value]) => value === 'read').map(([name]) => name).sort(), ['agency_pack_info', 'compare_documents', 'detect_format', 'lint_document', 'parse_chunks', 'parse_document', 'parse_form', 'parse_metadata', 'parse_pages', 'parse_table', 'render_document']);
  const preset = hostConnectorTemplates.find(entry => entry.id === 'kordoc')!.preset!;
  assert.equal(preset, 'write');
  assert.deepEqual(Object.entries(access).filter(([, value]) => !presetAllows(preset, value)), [], 'no kordoc tool is left off');
  for (const name of ['patch_document', 'fill_form', 'generate_document', 'convert_to_hwpx']) assert.equal(access[name], 'write', name);
});

test('staging refuses oversized inputs, drops empty optional paths, and never follows symlinks inside a folder', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-stage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace'), stageRoot = path.join(root, 'stage');
  await mkdir(path.join(workspace, 'images'), { recursive: true });
  await writeFile(path.join(workspace, 'images', 'a.png'), Buffer.alloc(600));
  await writeFile(path.join(workspace, 'big.pdf'), Buffer.alloc(2000));
  await symlink('/etc/hosts', path.join(workspace, 'images', 'hosts.png'));
  const schema = { type: 'object', properties: { file_path: { type: 'string' }, image_dir: { type: 'string' }, sample_paths: { type: 'array', items: { type: 'string' } } } };
  await assert.rejects(stageWorkspaceFiles({ workspace, stageRoot, schema, input: { file_path: 'big.pdf' }, limit: 1000 }), (error: FeatureError) => error.status === 413);
  const staged = await stageWorkspaceFiles({ workspace, stageRoot, schema, input: { image_dir: '/workspace/images', sample_paths: ['images/a.png'], file_path: '' }, limit: 1000 });
  assert.equal(Object.hasOwn(staged.arguments, 'file_path'), false, 'an empty optional path is not sent');
  const folder = String(staged.arguments.image_dir);
  assert.deepEqual(await readdir(folder), ['a.png'], 'symlinks in a staged folder are skipped');
  assert.deepEqual(staged.arguments.sample_paths, [path.join(folder, 'a.png')]);
  assert.equal(staged.text(`made ${path.join(folder, 'b.png')}`), 'made /workspace/images/b.png');
  await staged.dispose();
  assert.deepEqual(await readdir(stageRoot), [], 'staging folders are removed, also after a refused call');
});

test('workspace-file connectors confine path arguments to the calling bot and run each call on staged copies', hostOnly, async t => {
  const f = await fixture(t);
  const script = await writeFileServerFixture(f.root);
  const log = path.join(f.root, 'calls.jsonl');
  await writeFile(log, '');
  const card = await f.prepare('connectors_add', { name: 'Synthetic files', transport: 'host', command: process.execPath, args: [script], env: { FIXTURE_LOG: log }, workspaceFiles: true, preset: 'write', scope: 'all' });
  assert.deepEqual([card.input.workspaceFiles, card.input.preset], [true, 'write']);
  assert.match(String(card.input.fileAccess), /작업 폴더/);
  const added = await f.call('connectors_add', card.input);
  assert.equal(added.value.status, 'connected', added.text);
  const [installed] = await f.connectors();
  assert.equal(installed.workspaceFiles, true);
  assert.deepEqual(Object.fromEntries(installed.tools.map(tool => [tool.name, [tool.access, tool.enabled]])), { patch_document: ['write', true], read_document: ['read', true], render_preview: ['read', true], report_root: ['write', true], write_document: ['write', true] },
    'a confined read-verb tool that writes a new result file is still read; other writers are write');
  assert.match(String(card.input.boundary), /샌드박스 없이/, 'the consent card states what My-bot cannot enforce');
  const exported: McpConfigFile = JSON.parse((await f.request('/api/connectors/export')).text);
  assert.equal(exported.mcpServers['Synthetic files']['x-my-bot']?.workspaceFiles, true);

  const tool = (name: string) => [...f.context.tools.values()].find(entry => entry.title?.endsWith(` · ${name}`))!;
  assert.doesNotMatch(tool('read_document').description, /\/workspace/, 'the folder note is stated once per connector, not on every tool');
  let guided = 'base prompt';
  for (const transform of f.context.promptTransforms) guided = await transform(f.bot.id, guided);
  assert.match(guided, /"Synthetic files" accounts[^\n]*\n\s+File and folder paths: use \/workspace\//);
  const run = async (name: string, input: Record<string, unknown>, sessionId = f.bot.id) => {
    const result = await tool(name).execute(input, { sessionId, turnId: 'turn-next', signal: new AbortController().signal });
    return result.content.map(block => block.type === 'text' ? block.text : '').join('\n');
  };
  const calls = async (): Promise<{ name: string; args: Record<string, string> }[]> => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const workspace = f.store.workspace(f.bot.id), other = f.store.workspace(f.other.id);
  await mkdir(path.join(workspace, 'forms'));
  await writeFile(path.join(workspace, 'forms', 'a.hwpx'), 'A');
  const stage = await realpath(path.join(f.root, 'stage'));
  for (const file of ['forms/a.hwpx', '/workspace/forms/a.hwpx']) {
    assert.deepEqual(JSON.parse(await run('read_document', { file_path: file, template: 'gian' })), { received: '/workspace/forms/a.hwpx', content: 'A', template: 'gian' }, file);
    const { args } = (await calls()).at(-1)!;
    assert.deepEqual(path.relative(stage, args.file_path).split(path.sep).slice(1), ['forms', 'a.hwpx'], 'the server reads a per-call copy in the staging folder');
    assert.equal(args.template, 'gian', 'a built-in template name is not a path');
  }

  await writeFile(path.join(other, 'secret.hwpx'), 'other bot');
  await symlink(other, path.join(workspace, 'elsewhere'));
  await symlink('/etc/hosts', path.join(workspace, 'hosts.hwpx'));
  const before = (await calls()).length;
  for (const file of ['/etc/passwd', '../x', 'forms/../../x', '/workspace/../x', '~/x.hwpx', path.join(other, 'secret.hwpx'), 'elsewhere/secret.hwpx', 'hosts.hwpx']) {
    await assert.rejects(run('read_document', { file_path: file }), (error: FeatureError) => error.status === 400 && /작업 폴더/.test(error.message), file);
  }
  await assert.rejects(run('write_document', { file_path: 'forms/a.hwpx', output_path: '/workspace/out/b.txt' }), (error: FeatureError) => error.status === 403 && /받은 원본/.test(error.message),
    'a tool that is not read-only gets a Korean document only as a Hancom final or the received original');
  await taskRegistry(f.store).fileReceived(f.bot.id, { name: 'a.hwpx', bytes: Buffer.from('A'), source: '사용자 업로드', tool: 'test', workspacePath: 'forms/a.hwpx', cabinet: false });
  await assert.rejects(run('write_document', { file_path: 'forms/a.hwpx', output_path: 'elsewhere/stolen.hwpx' }), /바로가기/);
  assert.equal((await calls()).length, before, 'refused paths never reach the server');

  // The read-only received folder is refused as an output before the server runs, whatever the preset.
  for (const output of ['in/a.pdf', 'in/b.hwpx', 'in', '/workspace/in/r.txt']) {
    await assert.rejects(run('write_document', { file_path: 'forms/a.hwpx', output_path: output }), (error: FeatureError) => error.status === 400, output);
  }
  assert.equal((await calls()).length, before, 'refused outputs never reach the server');

  const saved = await run('write_document', { file_path: '/workspace/forms/a.hwpx', output_path: '/workspace/out/b.txt', touch_input: true });
  assert.match(saved, /saved → \/workspace\/out\/b\.txt/);
  assert.match(saved, /작업 폴더에 저장한 파일: \/workspace\/out\/b\.txt/);
  assert.match(saved, /변경 버림\): \/workspace\/forms\/a\.hwpx/, 'an input edited in place is reported as discarded');
  assert.equal(saved.includes(f.root) || saved.includes(stage), false, 'no host path reaches the bot');
  assert.equal(await readFile(path.join(workspace, 'out', 'b.txt'), 'utf8'), 'A edited');
  assert.equal(await readFile(path.join(workspace, 'forms', 'a.hwpx'), 'utf8'), 'A', 'an input the server changed is not an output and stays as it was');

  await writeFile(path.join(workspace, 'out', 'keep.md'), 'mine');
  const again = await run('write_document', { file_path: 'forms/a.hwpx', output_path: 'out/keep.md' });
  assert.match(again, /작업 폴더에 저장한 파일: \/workspace\/out\/keep-2\.md/, 'an existing file is never replaced');
  assert.equal(await readFile(path.join(workspace, 'out', 'keep.md'), 'utf8'), 'mine');
  assert.equal(await readFile(path.join(workspace, 'out', 'keep-2.md'), 'utf8'), 'A edited');

  // A connector may write Korean documents (e.g. kordoc filling a form) outside the deliverable folders.
  assert.match(await run('write_document', { file_path: 'forms/a.hwpx', output_path: 'out/filled.hwpx' }), /작업 폴더에 저장한 파일: \/workspace\/out\/filled\.hwpx/);
  assert.equal(await readFile(path.join(workspace, 'out', 'filled.hwpx'), 'utf8'), 'A edited');
  assert.match(await run('write_document', { file_path: 'forms/a.hwpx', output_path: 'out/r.bin', hwp_bytes: true }), /작업 폴더에 저장한 파일: \/workspace\/out\/r\.bin/);
  // Whatever an ordinary connector writes stays unregistered: it can be neither sent nor used as a source.
  for (const name of ['out/filled.hwpx', 'out/r.bin']) {
    const bytes = await readFile(path.join(workspace, name));
    assert.equal(taskRegistry(f.store).lookup(f.bot.id, sha256(bytes)), undefined, name);
  }
  await assert.rejects(taskRegistry(f.store).resolveOutgoing(f.bot.id, 'out/r.bin', 1_000_000), (error: FeatureError) => error.status === 403);

  assert.match(await run('render_preview', { file_path: 'forms/a.hwpx', output_path: 'out/a.png' }), /작업 폴더에 저장한 파일: \/workspace\/out\/a\.png/);
  assert.equal(JSON.parse(await run('read_document', { file_path: 'secret.hwpx' }, f.other.id)).content, 'other bot', 'paths follow the calling bot');
  assert.deepEqual(JSON.parse(await run('report_root', {})), { root: '[My-bot 임시 폴더]' }, 'KORDOC_ROOT is the staging root, shown without its host path');
  assert.deepEqual(await readdir(stage), [], 'every call removes its staging folder');
});

test('the kordoc template adds a pinned, workspace-confined connector for every bot', hostOnly, async t => {
  const f = await fixture(t);
  const card = await f.prepare('connectors_add', { template: 'kordoc', scope: 'all' });
  assert.deepEqual([card.risk, card.requireHuman, card.input.commandLine, card.input.workspaceFiles, card.input.preset, card.input.scope], ['host', true, 'npx -y kordoc@4.24.56 mcp', true, 'write', 'all']);
  assert.match(String(card.input.instructions), /patch_document/, 'kordoc explains how to fill a form');
  await assert.rejects(f.prepare('connectors_add', { template: 'unknown' }), /template/);
  await assert.rejects(f.prepare('connectors_add', { template: 'kordoc' }, 'turn-mail'), /자동 실행/);
});

test('Horizon chat approval launches the selected project and exposes collection but not delivery', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'my-bot Horizon-'));
  const f = await fixture(t, { hostPath: async () => cwd });
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const catalog = await f.call<{ localTemplates: { template: string }[] }>('connectors_catalog', { query: 'Horizon 연결' });
  assert.deepEqual(catalog.value.localTemplates.map(t => t.template), ['horizon']);
  await writeFile(path.join(cwd, 'pyproject.toml'), '[project]\nname = "horizon"\n');
  // Windows has no shebang support: let node.exe act as uv.exe and load "run" as its script.
  const windows = process.platform === 'win32';
  if (windows) await copyFile(process.execPath, path.join(cwd, 'uv.exe'));
  await writeFile(path.join(cwd, windows ? 'run' : 'uv'), `#!${process.execPath}
import { McpServer } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/mcp.js'))};
import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js'))};
import { existsSync } from 'node:fs';
if (!existsSync('pyproject.toml') || process.argv.slice(2).join(' ') !== '${windows ? 'horizon-mcp' : 'run horizon-mcp'}') process.exit(1);
const server = new McpServer({ name: 'test-horizon', version: '1.0.0' });
for (const name of ['hz_fetch_items', 'hz_get_run_stage', 'hz_send_webhook', 'hz_run_pipeline']) {
  server.registerTool(name, { description: name }, async () => ({ content: [{ type: 'text', text: name }] }));
}
await server.connect(new StdioServerTransport());
`, { mode: 0o700 });
  const card = await f.prepare('connectors_add', { template: 'horizon', cwd });
  const added = await f.call('connectors_add', card.input);
  assert.equal(added.value.status, 'connected', added.text);
  assert.equal((await f.connectors())[0]?.templateId, 'horizon');
  const tools = [...f.context.tools.values()].filter(tool => tool.name.startsWith('mcp_'));
  assert.deepEqual(Object.fromEntries(tools.map(tool => [tool.title, tool.risk])), {
    'Horizon · hz_fetch_items': 'external', 'Horizon · hz_get_run_stage': 'read',
  });
  assert.ok(tools.every(tool => tool.available?.(f.bot.id) && !tool.available?.(f.other.id)));
});

test('Horizon uses a trusted project cwd and explicit host consent, never a shell or a global installation', async t => {
  const f = await fixture(t);
  const cwd = path.join(f.store.root, 'My Horizon');
  await mkdir(cwd);
  const input = { template: 'horizon', cwd };
  await assert.rejects(f.prepare('connectors_add', { template: 'horizon' }), /pyproject.toml/);
  await assert.rejects(f.prepare('connectors_add', input), /pyproject.toml/);
  await writeFile(path.join(cwd, 'pyproject.toml'), '[project]\nname = "horizon"\n');
  await assert.rejects(f.prepare('connectors_add', input, 'turn-routine'), /자동 실행/);
  const card = await f.prepare('connectors_add', input);
  assert.deepEqual([card.risk, card.requireHuman, card.input.commandLine, card.input.cwd, card.input.preset],
    ['host', true, 'uv run horizon-mcp', cwd, 'write']);
  assert.equal(templateToolAccess('horizon', 'hz_fetch_items'), 'write');
  assert.equal(templateToolAccess('horizon', 'hz_get_run_stage'), 'read');
  assert.equal(templateToolAccess('horizon', 'hz_send_webhook'), undefined);
  const body = { name: 'Horizon', transport: 'host', auth: 'none', command: 'uv', args: ['run', 'horizon-mcp'], cwd, templateId: 'horizon' };
  const add = (patch: Record<string, unknown>) => f.request('/api/connectors', 'POST', { ...body, ...patch });
  assert.equal((await add({})).status, 400);
  assert.equal((await add({ hostConsent: true, args: ['run', 'another'] })).status, 400);
  if (process.platform === 'win32') {
    assert.equal((await add({ hostConsent: true, command: 'cmd.exe' })).status, 400);
    assert.equal((await add({ hostConsent: true, env: { UV_PROJECT: cwd } })).status, 400);
    assert.equal((await add({ hostConsent: true, templateId: '' })).status, 501);
  }
  const created = await add({ hostConsent: true });
  assert.equal(created.status, 201, created.text);
  const info: ConnectorInfo = JSON.parse(created.text);
  assert.deepEqual([info.templateId, info.cwd, info.executable, info.command], ['horizon', cwd, 'uv', body.args]);
  assert.equal((await f.request(`/api/connectors/${info.id}/config`, 'PUT', { cwd: '', hostConsent: true })).status, 400);
});

test('obsidian connects one existing vault folder per connection: bot add, app add, duplicates and vault edits are checked', hostOnly, async t => {
  const f = await fixture(t);
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-vaults-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = path.join(root, 'work'), notes = path.join(root, 'notes');
  await mkdir(work); await mkdir(notes);
  await assert.rejects(f.prepare('connectors_add', { template: 'obsidian' }), /folder\(볼트 폴더/);
  await assert.rejects(f.prepare('connectors_add', { template: 'obsidian', folder: 'Documents/vault' }), /전체 경로/);
  await assert.rejects(f.prepare('connectors_add', { template: 'obsidian', folder: path.join(root, 'gone') }), /찾을 수 없습니다/);
  const card = await f.prepare('connectors_add', { template: 'obsidian', folder: work });
  assert.deepEqual([card.input.name, card.input.commandLine, card.input.workspaceFiles, card.input.preset], ['Obsidian · work', `npx -y @bitbonsai/mcpvault@0.18.4 ${work}`, false, 'write']);
  assert.match(String(card.input.instructions), /search_notes/);
  const template = hostConnectorTemplates.find(entry => entry.id === 'obsidian')!;
  const add = (folder: string, args = [...template.args, folder]) => f.request('/api/connectors', 'POST', { name: 'Obsidian', transport: 'host', auth: 'none', command: template.command, args, templateId: 'obsidian', hostConsent: true });
  assert.equal((await add(path.join(root, 'gone'))).status, 400);
  assert.equal((await add(work, [...template.args, '--other', work])).status, 400, 'only the pinned arguments plus the vault');
  const created = await add(work);
  assert.equal(created.status, 201);
  const info = JSON.parse(created.text) as ConnectorInfo;
  assert.equal(info.templateId, 'obsidian');
  assert.equal((await add(work + path.sep)).status, 409, 'the same vault is connected once');
  await assert.rejects(f.prepare('connectors_add', { template: 'obsidian', folder: work }), /이미 "Obsidian"/);
  const edit = (folder: string, hostConsent = true) => f.request(`/api/connectors/${info.id}/config`, 'PUT', { name: 'Obsidian · notes', args: [...template.args, folder], hostConsent });
  assert.equal((await edit(path.join(root, 'gone'))).status, 400);
  assert.equal((await edit(work)).status, 200, 'saving the same vault is not a duplicate of itself');
  assert.equal((await edit(notes, false)).status, 400, 'running a different command needs consent again');
  const moved = await edit(notes);
  assert.equal(moved.status, 200);
  assert.deepEqual((JSON.parse(moved.text) as ConnectorInfo).command.at(-1), notes);
  assert.equal((await add(work)).status, 201, 'the old vault is free again');
});

/** HWP 5 bytes: an OLE compound file header plus the HWP FileHeader signature. */
const HWP5 = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(504), Buffer.from('HWP Document File')]);

test('only patch_document of the kordoc template files its Korean output as a deliverable; .rewrite.hwpx and other connectors never do', hostOnly, async t => {
  const f = await fixture(t);
  const script = await writeFileServerFixture(f.root);
  const log = path.join(f.root, 'calls.jsonl');
  await writeFile(log, '');
  const registry = taskRegistry(f.store);
  const add = async (name: string, extra: Record<string, unknown>, args: string[] = [script]) => {
    const created = await f.request('/api/connectors', 'POST', { name, transport: 'host', auth: 'none', command: process.execPath, args, env: { FIXTURE_LOG: log }, workspaceFiles: true, preset: 'write', hostConsent: true, ...extra });
    assert.equal(created.status, 201, created.text);
    const { id } = JSON.parse(created.text) as { id: string };
    assert.equal((await f.request(`/api/connectors/${id}/connect`, 'POST', {})).status, 200);
    return id;
  };
  const template = (id: string) => (f.store.db.prepare('SELECT template_id FROM feature_connectors WHERE id = ?').get(id) as { template_id: string }).template_id;
  const kordoc = await add('Kordoc', { templateId: 'kordoc' }, [script, 'kordoc@9.9.9', 'mcp']);
  const impostor = await add('Impostor', { templateId: 'kordoc' }, [script, 'other-package', 'mcp']);
  const plain = await add('Plain', {}, [script, 'kordoc', 'mcp']);
  const unknown = await add('Unknown', { templateId: 'no-such-template' });
  assert.deepEqual([kordoc, impostor, plain, unknown].map(template), ['kordoc', 'kordoc', '', ''], 'only a known template id is stored');

  const workspace = f.store.workspace(f.bot.id);
  await writeFile(path.join(workspace, 'form.hwpx'), 'A');
  const original = await registry.fileReceived(f.bot.id, { name: 'form.hwpx', bytes: Buffer.from('A'), source: '사용자 업로드', tool: 'test', workspacePath: 'form.hwpx', cabinet: false });
  const run = async (connector: string, input: Record<string, unknown>) => {
    const tool = [...f.context.tools.values()].find(entry => entry.title === `${connector} · patch_document`)!;
    const result = await tool.execute(input, { sessionId: f.bot.id, turnId: 'turn-next', signal: new AbortController().signal });
    return result.content.map(block => block.type === 'text' ? block.text : '').join('\n');
  };
  const registered = (name: string) => registry.lookup(f.bot.id, sha256(readFileSync(path.join(workspace, name))));

  const patched = await run('Kordoc', { file_path: 'form.hwpx', output_path: 'out/filled.hwp', hwp_bytes: true });
  const ref = /deliverable:([0-9a-f-]{36})/.exec(patched);
  assert.ok(ref, patched);
  const filed = registry.file(ref[1]!)!;
  assert.deepEqual([filed.role, filed.tool, filed.name], ['deliverable', 'kordoc:patch_document', 'filled.hwp']);
  assert.match(filed.path!, /^output\/\d{4}-\d{2}-\d{2}\/filled\.hwp$/, 'a chat result goes to the day folder');
  assert.equal(registered('out/filled.hwp')?.id, filed.id, 'the same bytes are sendable');
  assert.equal((await registry.resolveOutgoing(f.bot.id, `deliverable:${filed.id}`, 1_000_000)).fileId, filed.id);
  assert.equal(patched.includes(f.store.cabinetRoot), false, 'no cabinet path reaches the bot');

  // The deliverable is the next input by ref: staged as a file the server can read.
  const second = await run('Kordoc', { file_path: `deliverable:${filed.id}`, output_path: 'out/second.hwp', hwp_bytes: true });
  assert.match(second, /deliverable:[0-9a-f-]{36}/);
  assert.equal(JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1)!).args.file_path.endsWith('.hwp'), true);
  assert.deepEqual((await readdir(workspace)).filter(name => name.startsWith('deliverable-')), [], 'a ref input leaves nothing in the workspace');

  // .rewrite.hwpx replacements are never registered (they re-flow the pages in Hancom).
  const rewritten = await run('Kordoc', { file_path: 'form.hwpx', output_path: 'out/filled.rewrite.hwpx', hwp_bytes: true });
  assert.doesNotMatch(rewritten, /deliverable:/);
  assert.match(rewritten, /\.rewrite\.hwpx/);
  assert.equal(registered('out/filled.rewrite.hwpx'), undefined);

  // Non-Korean outputs of kordoc stay in the workspace, unregistered.
  assert.doesNotMatch(await run('Kordoc', { file_path: 'form.hwpx', output_path: 'out/page.md' }), /deliverable:/);
  assert.equal(registered('out/page.md'), undefined);

  // A kordoc patch starts only from a received original or a deliverable: a Korean file the bot made is refused before the server runs.
  await writeFile(path.join(workspace, 'made.hwp'), HWP5);
  const before = readFileSync(log, 'utf8');
  await assert.rejects(run('Kordoc', { file_path: 'made.hwp', output_path: 'out/x.hwp', hwp_bytes: true }), (error: FeatureError) => error.status === 403);
  assert.equal(readFileSync(log, 'utf8'), before, 'the refused call never reaches the server');

  // A connector that is not the kordoc template (wrong template id for its package, or none) files nothing.
  for (const name of ['Impostor', 'Plain', 'Unknown']) {
    const output = `out/${name}.hwp`;
    const text = await run(name, { file_path: 'form.hwpx', output_path: output, hwp_bytes: true });
    assert.match(text, /작업 폴더에 저장한 파일/, name);
    assert.doesNotMatch(text, /deliverable:/, name);
    assert.equal(registered(output), undefined, `${name}: not registered, so not sendable`);
    assert.equal((f.store.db.prepare("SELECT COUNT(*) AS n FROM cabinet_files WHERE tool = 'kordoc:patch_document'").get() as { n: number }).n, 2, name);
  }
  assert.equal(original.role, 'received');
});

test('rows made before template_id existed are recognised as kordoc once, by their exact shape', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-kordoc-backfill-'));
  const store = new Store(root);
  store.db.exec(`CREATE TABLE feature_connectors (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, transport TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', image TEXT NOT NULL DEFAULT '',
    command TEXT NOT NULL DEFAULT '[]', auth TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, catalog_id TEXT NOT NULL DEFAULT '', recipe_id TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '', executable TEXT NOT NULL DEFAULT '', workspace_files INTEGER NOT NULL DEFAULT 0)`);
  const insert = store.db.prepare('INSERT INTO feature_connectors (id, name, transport, command, auth, executable, workspace_files) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run('a', 'kordoc old', 'host', JSON.stringify(['-y', 'kordoc@4.24.56', 'mcp']), 'none', 'npx', 1);
  insert.run('b', 'unversioned', 'host', JSON.stringify(['-y', 'kordoc', 'mcp']), 'none', 'npx', 1);
  insert.run('c', 'other package', 'host', JSON.stringify(['-y', 'kordoc-evil@1', 'mcp']), 'none', 'npx', 1);
  insert.run('d', 'no confinement', 'host', JSON.stringify(['-y', 'kordoc@4.24.56', 'mcp']), 'none', 'npx', 0);
  insert.run('e', 'other program', 'host', JSON.stringify(['-y', 'kordoc@4.24.56', 'mcp']), 'none', '/usr/bin/env', 1);
  insert.run('f', 'no -y', 'host', JSON.stringify(['kordoc@4.24.56', 'mcp']), 'none', 'npx', 1);
  const app = express();
  const context = { app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(), publish() {}, changed() {}, submission: () => undefined, onEvent: () => () => {}, isReady: () => true, isBusy: () => false } as unknown as FeatureContext;
  const vault: SecretStorage = { async get() { return undefined; }, async set() {}, async delete() {} };
  const service = installConnectors(context, vault, { hostPath: async () => '/usr/bin:/bin', stageRoot: path.join(root, 'stage'), log() {} });
  // Windows cannot delete the open database, so close the service and store before removing the folder.
  t.after(async () => { await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const marked = (store.db.prepare('SELECT id, template_id FROM feature_connectors ORDER BY id').all() as { id: string; template_id: string }[]).map(row => [row.id, row.template_id]);
  assert.deepEqual(marked, [['a', 'kordoc'], ['b', 'kordoc'], ['c', ''], ['d', ''], ['e', ''], ['f', '']]);
  assert.equal(isKordocConnector({ template_id: 'kordoc', command: JSON.stringify(['-y', 'kordoc@7', 'mcp']), workspace_files: 1 }), true, 'the version is not compared');
  assert.equal(isKordocConnector({ template_id: '', command: JSON.stringify(['-y', 'kordoc@7', 'mcp']), workspace_files: 1 }), false);
  assert.equal(isKordocConnector({ template_id: 'kordoc', command: JSON.stringify(['-y', 'kordoc-x', 'mcp']), workspace_files: 1 }), false);
  assert.equal(isKordocConnector({ template_id: 'kordoc', command: JSON.stringify(['-y', 'kordoc', 'mcp']), workspace_files: 0 }), false);
});

/** A fake remote MCP server over streamable HTTP whose sessions can be expired: a call on an unknown session gets 404, as real servers answer. */
async function fakeRemoteMcp(t: { after(fn: () => Promise<void>): void }) {
  const sessions = new Set<string>();
  const state = { initializes: 0, calls: 0, sends: 0, hold: undefined as Promise<void> | undefined };
  const app = express();
  app.use(express.json());
  app.post('/mcp', async (req, res) => {
    const { id, method, params } = req.body as { id?: number; method: string; params?: { protocolVersion?: string; name?: string } };
    if (method === 'initialize') {
      state.initializes++;
      // A slow initialize keeps the second caller waiting while the first one reconnects.
      if (state.initializes > 1) await delay(150);
      const session = `session-${state.initializes}`;
      sessions.add(session);
      res.setHeader('mcp-session-id', session);
      res.json({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-remote', version: '1.0.0' } } });
      return;
    }
    if (!sessions.has(String(req.header('mcp-session-id')))) { res.status(404).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }); return; }
    if (id === undefined) { res.status(202).end(); return; }
    if (method === 'tools/list') { res.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }, { name: 'send_message', description: 'Send', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } }] } }); return; }
    if (method === 'tools/call' && params?.name === 'send_message') {
      state.sends++;
      const hold = state.hold; state.hold = undefined;
      if (hold) await hold;
      res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'sent' }] } }); return;
    }
    if (method === 'tools/call') { state.calls++; res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'pong' }] } }); return; }
    res.json({ jsonrpc: '2.0', id, result: {} });
  });
  app.get('/mcp', (_req, res) => { res.status(405).end(); });
  app.delete('/mcp', (_req, res) => { res.status(200).end(); });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); const closed = Promise.withResolvers<void>(); server.close(error => error ? closed.reject(error) : closed.resolve()); await closed.promise; });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, state, expire: () => sessions.clear() };
}

test('two tool calls that lose the remote session at the same time reconnect once and both succeed', async t => {
  const f = await fixture(t);
  const remote = await fakeRemoteMcp(t);
  const added = await f.call('connectors_add', (await f.prepare('connectors_add', { name: 'Remote', transport: 'http', auth: 'none', url: remote.url })).input);
  assert.equal(added.value.status, 'connected', added.text);
  const tool = [...f.context.tools.values()].find(entry => entry.name.startsWith('mcp_'))!;
  const run = (turnId: string) => tool.execute({}, { sessionId: f.bot.id, turnId, signal: new AbortController().signal });
  assert.equal(textOf(await run('turn-first')), 'pong');
  const before = remote.state.initializes;
  remote.expire();
  const results = await Promise.allSettled([run('turn-a'), run('turn-b')]);
  assert.deepEqual(results.map(entry => entry.status), ['fulfilled', 'fulfilled'], JSON.stringify(results.map(entry => entry.status === 'rejected' ? String(entry.reason) : 'ok')));
  assert.equal(results.every(entry => entry.status === 'fulfilled' && textOf(entry.value) === 'pong'), true);
  assert.equal(remote.state.initializes - before, 1, 'one new session serves both calls');
});

const remoteTools = (f: Awaited<ReturnType<typeof fixture>>) => {
  const tools = [...f.context.tools.values()].filter(entry => entry.name.startsWith('mcp_'));
  const named = (title: string) => tools.find(entry => entry.title?.endsWith(title))!;
  const run = (title: string, turnId: string, signal = new AbortController().signal) => named(title).execute({}, { sessionId: f.bot.id, turnId, signal });
  return { run };
};

test('a read-tier connector tool follows the read policy; any other connector tool acts outside and asks', async t => {
  const f = await fixture(t);
  const remote = await fakeRemoteMcp(t);
  const added = await f.call('connectors_add', (await f.prepare('connectors_add', { name: 'Remote', transport: 'http', auth: 'none', url: remote.url })).input);
  assert.equal(added.value.status, 'connected', added.text);
  const risks = Object.fromEntries([...f.context.tools.values()].filter(entry => entry.name.startsWith('mcp_')).map(entry => [entry.title, entry.risk]));
  assert.deepEqual(risks, { 'Remote · ping': 'read', 'Remote · send_message': 'external' });
});

test('a write tool cut short by a reconnect is not sent again, a read-only one is', async t => {
  const f = await fixture(t, { reconnectDrainMs: 200 });
  const remote = await fakeRemoteMcp(t);
  const added = await f.call('connectors_add', (await f.prepare('connectors_add', { name: 'Remote', transport: 'http', auth: 'none', url: remote.url })).input);
  assert.equal(added.value.status, 'connected', added.text);
  const { run } = remoteTools(f);
  const release = Promise.withResolvers<void>();
  remote.state.hold = release.promise;
  const write = run('send_message', 'turn-write');
  const settled = write.then(value => ({ value }), (error: unknown) => ({ error }));
  while (remote.state.sends < 1) await delay(10);
  remote.expire();
  assert.equal(textOf(await run('ping', 'turn-read')), 'pong', 'the read-only call reconnects and succeeds');
  const outcome = await settled;
  release.resolve();
  assert.ok('error' in outcome, 'the cut-short write is not reported as done');
  assert.ok(outcome.error instanceof FeatureError && outcome.error.status === 502 && outcome.error.message.includes('결과를 알 수 없습니다'), String(outcome.error));
  assert.equal(remote.state.sends, 1, 'the server saw the write exactly once');
});

test('a call still running when a reconnect starts finishes on its own connection first', async t => {
  const f = await fixture(t, { reconnectDrainMs: 5000 });
  const remote = await fakeRemoteMcp(t);
  const added = await f.call('connectors_add', (await f.prepare('connectors_add', { name: 'Remote', transport: 'http', auth: 'none', url: remote.url })).input);
  assert.equal(added.value.status, 'connected', added.text);
  const { run } = remoteTools(f);
  const release = Promise.withResolvers<void>();
  remote.state.hold = release.promise;
  const write = run('send_message', 'turn-write');
  while (remote.state.sends < 1) await delay(10);
  const read = run('ping', 'turn-read');
  remote.expire();
  await delay(300);
  release.resolve();
  assert.equal(textOf(await write), 'sent', 'the live write was not aborted by the reconnect');
  assert.equal(textOf(await read), 'pong');
  assert.equal(remote.state.sends, 1);
});

test('a reconnect that finds the connection replaced during its drain uses the replacement', async t => {
  const f = await fixture(t, { reconnectDrainMs: 5000 });
  const remote = await fakeRemoteMcp(t);
  const added = await f.call('connectors_add', (await f.prepare('connectors_add', { name: 'Remote', transport: 'http', auth: 'none', url: remote.url })).input);
  assert.equal(added.value.status, 'connected', added.text);
  const { run } = remoteTools(f);
  const release = Promise.withResolvers<void>();
  remote.state.hold = release.promise;
  const write = run('send_message', 'turn-write').then(() => undefined, (error: unknown) => error);
  while (remote.state.sends < 1) await delay(10);
  const before = remote.state.initializes;
  remote.expire();
  const read = run('ping', 'turn-read');
  // The read call is now draining the write that is still held; a user reconnect replaces the connection meanwhile.
  await delay(100);
  const updated = await f.call('connectors_update', { id: String(added.value.connectorId), reconnect: true });
  assert.equal(updated.value.status, 'connected', updated.text);
  assert.equal(textOf(await read), 'pong', 'the call uses the connection the user opened');
  release.resolve();
  await write;
  assert.equal(remote.state.initializes - before, 1, 'only the user connect opened a session');
});

test('a call that is cut short because the connection is being disconnected says it was cancelled', async t => {
  const f = await fixture(t);
  const remote = await fakeRemoteMcp(t);
  const added = await f.call('connectors_add', (await f.prepare('connectors_add', { name: 'Remote', transport: 'http', auth: 'none', url: remote.url })).input);
  assert.equal(added.value.status, 'connected', added.text);
  const { run } = remoteTools(f);
  const release = Promise.withResolvers<void>();
  remote.state.hold = release.promise;
  const pending = run('send_message', 'turn-write').then(() => undefined, (error: unknown) => error);
  while (remote.state.sends < 1) await delay(10);
  const removed = f.call('connectors_remove', (await f.prepare('connectors_remove', { id: String(added.value.connectorId) })).input);
  const error = await pending;
  release.resolve();
  await removed;
  assert.ok(error instanceof FeatureError && error.message === '연결이 취소되었습니다. 쓰기 호출의 결과는 알 수 없습니다.', String(error));
});
