import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type PreparedCall, type SubmitOptions, type ToolResult } from './feature-context.js';
import { connectorSpec, installConnectors } from './connectors.js';
import { pathParameters, stageWorkspaceFiles } from './workspace-files.js';
import { installSecrets, type SecretStorage } from './secrets.js';
import type { ConnectorInfo, McpConfigFile } from '../shared/connectors.js';

const SECRET = 'synthetic-host-secret-value-never-shown';

function textOf(result: ToolResult): string {
  const block = result.content[0];
  assert.ok(block?.type === 'text');
  return block.text;
}

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-connector-tools-'));
  const store = new Store(root), app = express(), values = new Map<string, unknown>();
  const vault: SecretStorage = {
    async get<T>(id: string) { return values.get(id) as T | undefined; },
    async set(id, value) { values.set(id, value); },
    async delete(id) { values.delete(id); },
  };
  const sources: Record<string, SubmitOptions['source']> = { 'turn-user': 'user', 'turn-routine': 'routine', 'turn-mail': 'mail', 'turn-voice': 'voice', 'turn-handoff': 'handoff' };
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: turnId => Object.hasOwn(sources, turnId) ? { source: sources[turnId] } : undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('Synthetic fixture does not run models.'); }, async approve() { return false; }, async review() { return { approved: false, input: {} }; },
  };
  app.use(express.json());
  const secrets = installSecrets(context, vault);
  const deps = { hostPath: async () => '/usr/bin:/bin', stageRoot: path.join(root, 'stage') };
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
  return { root, store, context, values, base, request, connectors, bot, other, prepare, call, saveSecret, restart };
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

test('host connector specs take one program and literal arguments, never shell syntax or plain secrets', () => {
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

test('host connectors need consent and existing secret references; export carries names, never values', async t => {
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

test('automated turns cannot add or change connectors that run on this Mac; the card shows exactly what runs', async t => {
  const f = await fixture(t);
  const secretId = await f.saveSecret('Fixture token', SECRET);
  const host = { name: 'Everything', transport: 'host', command: 'npx', args: ['-y', '@modelcontextprotocol/server-everything'], secretEnv: { EVERYTHING_TOKEN: secretId } };
  for (const turn of ['turn-routine', 'turn-mail', 'turn-voice', 'turn-handoff', 'turn-unknown']) {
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

test('connectors_add starts a host MCP server whose tools serve the next turn; remove stops its whole process tree', async t => {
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

test('an approved host connector reconnects by itself after an app restart', async t => {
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

test('a host server that fails to start is rolled back with a bounded, redacted error', async t => {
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
  { name: 'write_document', description: 'Copy a document', inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, output_path: { type: 'string' }, touch_input: { type: 'boolean' } } } },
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
  writeFileSync(args.output_path, content + ' edited');
  return text('saved → ' + args.output_path);
});
await server.connect(new StdioServerTransport());
`);
  return file;
}

test('path detection finds every file and folder parameter of kordoc 4.24.38 and nothing else', async () => {
  const fixture: { tools: Record<string, unknown> } = JSON.parse(await readFile(new URL('./fixtures/kordoc-4.24.38-tools.json', import.meta.url), 'utf8'));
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

test('workspace-file connectors confine path arguments to the calling bot and run each call on staged copies', async t => {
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
  assert.deepEqual(Object.fromEntries(installed.tools.map(tool => [tool.name, [tool.access, tool.enabled]])), { read_document: ['read', true], report_root: ['write', true], write_document: ['write', true] });
  const exported: McpConfigFile = JSON.parse((await f.request('/api/connectors/export')).text);
  assert.equal(exported.mcpServers['Synthetic files']['x-my-bot']?.workspaceFiles, true);

  const tool = (name: string) => [...f.context.tools.values()].find(entry => entry.title?.endsWith(` · ${name}`))!;
  assert.match(tool('read_document').description, /\/workspace/);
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
  await assert.rejects(run('write_document', { file_path: 'forms/a.hwpx', output_path: 'elsewhere/stolen.hwpx' }), /바로가기/);
  assert.equal((await calls()).length, before, 'refused paths never reach the server');

  const saved = await run('write_document', { file_path: '/workspace/forms/a.hwpx', output_path: '/workspace/out/b.hwpx', touch_input: true });
  assert.match(saved, /saved → \/workspace\/out\/b\.hwpx/);
  assert.match(saved, /작업 폴더에 저장한 파일: \/workspace\/out\/b\.hwpx/);
  assert.equal(saved.includes(f.root) || saved.includes(stage), false, 'no host path reaches the bot');
  assert.equal(await readFile(path.join(workspace, 'out', 'b.hwpx'), 'utf8'), 'A edited');
  assert.equal(await readFile(path.join(workspace, 'forms', 'a.hwpx'), 'utf8'), 'A', 'an input the server changed is not an output and stays as it was');
  assert.equal(JSON.parse(await run('read_document', { file_path: 'secret.hwpx' }, f.other.id)).content, 'other bot', 'paths follow the calling bot');
  assert.deepEqual(JSON.parse(await run('report_root', {})), { root: '[My-bot 임시 폴더]' }, 'KORDOC_ROOT is the staging root, shown without its host path');
  assert.deepEqual(await readdir(stage), [], 'every call removes its staging folder');
});

test('the kordoc template adds a pinned, workspace-confined connector for every bot', async t => {
  const f = await fixture(t);
  const card = await f.prepare('connectors_add', { template: 'kordoc', scope: 'all' });
  assert.deepEqual([card.risk, card.requireHuman, card.input.commandLine, card.input.workspaceFiles, card.input.preset, card.input.scope], ['host', true, 'npx -y kordoc@4.24.38 mcp', true, 'write', 'all']);
  await assert.rejects(f.prepare('connectors_add', { template: 'unknown' }), /template/);
  await assert.rejects(f.prepare('connectors_add', { template: 'kordoc' }, 'turn-mail'), /자동 실행/);
});
