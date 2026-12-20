import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { Store } from './store.js';
import { createToolBridge } from './tool-bridge.js';
import type { FeatureContext, LocalTool, SubmitOptions } from './feature-context.js';
import { MAIL_TURN_REFUSAL, mailTurnFlags } from './mail-turn.js';
import { taskRegistry } from './tasks.js';

test('a turn started by a received message ends at a draft: it has no mail-sending tool, other tools stay', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-mail-turn-'));
  const store = new Store(root);
  const routineMail: SubmitOptions = { source: 'routine', untrustedInput: true, receivedMail: { source: 'gmail', account: 'acct', address: 'me@example.invalid', mailKey: 'gmail:m1', taskId: 't1' } };
  const turns: Record<string, SubmitOptions> = { 'mail-turn': { source: 'mail' }, 'routine-mail-turn': routineMail, 'user-turn': { source: 'user' } };
  const executed: string[] = [];
  const context: FeatureContext = {
    app: express(), store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    isReady: () => true, publish: (sessionId, turnId, payload) => store.append(sessionId, turnId, payload), onEvent: () => () => undefined,
    changed() {}, submission: turnId => turns[turnId], isBusy: () => false, async submit() { throw new Error('unused'); },
    async approve() { return true; }, async review(input) { return { status: 'allowed', input: input.input }; },
  };
  const tool = (name: string, extra: Partial<LocalTool> = {}): LocalTool => ({
    name, description: name, inputSchema: { type: 'object', properties: {} }, risk: 'external', ...extra,
    async execute() { executed.push(name); return { content: [{ type: 'text', text: 'ok' }] }; },
  });
  for (const entry of [tool('dooray_mail_send', { sendsMail: true }), tool('dooray_mail_draft', { risk: 'write' }), tool('host_command', { risk: 'host' }), tool('send_to_bot', { risk: 'write' })]) context.tools.set(entry.name, entry);
  const bridge = createToolBridge(context);
  const sessionId = store.create('claude').session.id;
  try {
    let id = 0;
    const handle = (turnId: string, request: { method: 'list' | 'call'; tool?: string; input?: Record<string, unknown> }) => {
      const run = bridge.openRun(sessionId, turnId, new AbortController().signal);
      return run.handle({ type: 'bridge-request', capability: run.capability, id: `r${++id}`, ...request }).finally(() => run.close());
    };
    const mine = new Set(['dooray_mail_send', 'dooray_mail_draft', 'host_command', 'send_to_bot']);
    const names = async (turnId: string) => ((await handle(turnId, { method: 'list' })) as { tools: { name: string }[] }).tools.map(entry => entry.name).filter(name => mine.has(name));
    assert.deepEqual(await names('mail-turn'), ['dooray_mail_draft', 'host_command', 'send_to_bot'], 'only sending is left out');
    const refused = await handle('mail-turn', { method: 'call', tool: 'dooray_mail_send', input: {} }) as { isError?: boolean; content: { text: string }[] };
    assert.equal(refused.isError, true);
    assert.equal(refused.content[0]!.text, MAIL_TURN_REFUSAL);
    await handle('mail-turn', { method: 'call', tool: 'dooray_mail_draft', input: {} });
    assert.deepEqual(executed, ['dooray_mail_draft'], 'the draft is saved, nothing is sent');
    // A routine run working on a received mail it owns is a mail turn as well.
    assert.deepEqual(await names('routine-mail-turn'), ['dooray_mail_draft', 'host_command', 'send_to_bot']);
    assert.equal(((await handle('routine-mail-turn', { method: 'call', tool: 'dooray_mail_send', input: {} })) as { content: { text: string }[] }).content[0]!.text, MAIL_TURN_REFUSAL);
    assert.deepEqual(executed, ['dooray_mail_draft']);

    assert.equal((await names('user-turn')).length, 4, 'the user\'s own turns keep every tool');
    await handle('user-turn', { method: 'call', tool: 'dooray_mail_send', input: {} });
    assert.deepEqual(executed, ['dooray_mail_draft', 'dooray_mail_send']);
  } finally { await bridge.close(); store.db.close(); await rm(root, { recursive: true, force: true }); }
});

test('a turn carrying an event or webhook payload needs a human for every outbound call, a trusted turn does not', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-untrusted-turn-'));
  const store = new Store(root);
  const turns: Record<string, SubmitOptions> = { payload: { source: 'routine', untrustedInput: true }, scheduled: { source: 'routine' } };
  const reviews: { tool: string; requireHuman?: boolean }[] = [];
  const context: FeatureContext = {
    app: express(), store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    isReady: () => true, publish: (sessionId, turnId, payload) => store.append(sessionId, turnId, payload), onEvent: () => () => undefined,
    changed() {}, submission: turnId => turns[turnId], isBusy: () => false, async submit() { throw new Error('unused'); },
    async approve() { return true; }, async review(input) { reviews.push({ tool: input.tool, requireHuman: input.requireHuman }); return { status: 'allowed', input: input.input }; },
  };
  const tools: LocalTool[] = [
    { name: 'probe_external', risk: 'external' }, { name: 'probe_host', risk: 'host' }, { name: 'probe_mail', risk: 'write', sendsMail: true },
    { name: 'probe_files', risk: 'write', sends: ['attachments'] }, { name: 'probe_write', risk: 'write' }, { name: 'probe_read', risk: 'read' },
  ].map(entry => ({ description: entry.name, inputSchema: { type: 'object', properties: {} }, ...entry, async execute() { return { content: [{ type: 'text' as const, text: 'ok' }] }; } }) as LocalTool);
  for (const entry of tools) context.tools.set(entry.name, entry);
  const bridge = createToolBridge(context);
  const sessionId = store.create('claude').session.id;
  try {
    let id = 0;
    const call = async (turnId: string, tool: string) => {
      const run = bridge.openRun(sessionId, turnId, new AbortController().signal);
      try { await run.handle({ type: 'bridge-request', capability: run.capability, id: `r${++id}`, method: 'call', tool, input: {} }); } finally { run.close(); }
    };
    const names = tools.map(entry => entry.name);
    for (const name of names) await call('payload', name);
    assert.deepEqual(reviews.map(review => [review.tool, review.requireHuman]), [['probe_external', true], ['probe_host', true], ['probe_mail', true], ['probe_files', true], ['probe_write', undefined], ['probe_read', undefined]], 'only outbound calls are human-only');
    reviews.length = 0;
    for (const name of names) await call('scheduled', name);
    assert.ok(reviews.every(review => review.requireHuman === undefined), 'a scheduled routine\'s own prompt keeps the normal approval rules');
  } finally { await bridge.close(); store.db.close(); await rm(root, { recursive: true, force: true }); }
});

test('a mail turn writes its result and saves its reply only after every received file of the request was opened', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-mail-read-'));
  const store = new Store(path.join(root, 'data'), { cabinetRoot: path.join(root, 'Documents') });
  const executed: string[] = [];
  const context: FeatureContext = {
    app: express(), store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    isReady: () => true, publish: (sessionId, turnId, payload) => store.append(sessionId, turnId, payload), onEvent: () => () => undefined,
    changed() {}, submission: turnId => turnId === 'mail-turn' ? { source: 'mail' } : { source: 'user' }, isBusy: () => false, async submit() { throw new Error('unused'); },
    async approve() { return true; }, async review(input) { return { status: 'allowed', input: input.input }; },
  };
  // A plugin tool is registered under an opaque name (connectors.ts) and carries the flags of its own name.
  const KORDOC = 'mcp_0123456789abcdef_fedcba9876543210';
  const flags: Record<string, Partial<LocalTool>> = { office_inspect: { opensFiles: true }, office_fill: { opensFiles: true, writesDeliverable: true }, [KORDOC]: mailTurnFlags('parse_document'), dooray_mail_draft: {} };
  for (const [name, extra] of Object.entries(flags)) context.tools.set(name, {
    name, description: name, inputSchema: { type: 'object', properties: {} }, risk: 'read', ...extra,
    async execute() { executed.push(name); return { content: [{ type: 'text', text: 'ok' }] }; },
  });
  let unchecked: string | undefined;
  const preconditions: string[] = [];
  const bridge = createToolBridge(context, { replyPrecondition: call => { preconditions.push(call.turnId); return unchecked; } });
  // The bridge's own shell tool with its flags, without its Docker sandbox: only what the call counts as is tested.
  context.tools.set('workspace_shell', { ...context.tools.get('workspace_shell')!, async execute() { executed.push('workspace_shell'); return { content: [{ type: 'text', text: 'ok' }] }; } });
  const sessionId = store.create('claude').session.id;
  try {
    const registry = taskRegistry(store);
    const task = registry.ensureTask(sessionId, { kind: 'mail', key: 'mail:1', title: 'RFP' });
    registry.bindTurn('mail-turn', task.id, sessionId);
    const partner = store.create('claude').session.id;
    await registry.fileReceived(partner, { task, name: 'partner.hwp', bytes: Buffer.from('partner'), source: 'test', tool: 'test', workspacePath: 'in/req/partner.hwp', cabinet: false });
    for (const name of ['in/req/form.hwp', 'in/req/examples/a.hwp', 'in/req/examples/b.hwp', 'in/req/examples/한글 예시.hwp', 'in/req/examples.zip']) {
      await registry.fileReceived(sessionId, { task, name: path.basename(name), bytes: Buffer.from(name), source: 'test', tool: 'test', workspacePath: name, cabinet: false });
    }
    const run = bridge.openRun(sessionId, 'mail-turn', new AbortController().signal);
    let id = 0;
    const call = async (tool: string, input: Record<string, unknown> = {}) => await run.handle({ type: 'bridge-request', capability: run.capability, id: String(++id), method: 'call', tool, input }) as { isError?: boolean; content: { text: string }[] };
    await call('office_inspect', { path: 'in/req/form.hwp' });
    await call('workspace_shell', { command: 'ls in/req/examples/b.hwp' });
    assert.deepEqual(executed, ['office_inspect', 'workspace_shell'], 'the shell command ran');
    await call(KORDOC, { file_path: '/workspace/in/req/examples/a.hwp' });
    await call(KORDOC, { file_path: '/workspace/in/req/examples/b.hwpx' });
    await call(KORDOC, { file_paths: [{ path: '/workspace/in/req/examples/한글 예시.hwp'.normalize('NFD') }] });
    // The result is not written either: examples opened only after the work was done would change nothing in it.
    const unwritten = await call('office_fill', { path: 'in/req/form.hwp', edits: [] });
    assert.deepEqual([unwritten.isError, executed.includes('office_fill')], [true, false]);
    assert.match(unwritten.content[0]!.text, /^Nothing was written: 1 received file\(s\)[^:]*: in\/req\/examples\/b\.hwp\. .*then write it again/);
    const refused = await call('dooray_mail_draft', {});
    assert.equal(refused.isError, true);
    assert.match(refused.content[0]!.text, /^The reply draft was not saved: 1 received file\(s\)[^:]*: in\/req\/examples\/b\.hwp\. /, 'listing in the shell and opening a longer name that starts the same do not count');
    assert.doesNotMatch(refused.content[0]!.text, /partner/, "another bot's files of the shared request are not this bot's to open");
    assert.doesNotMatch(refused.content[0]!.text, /form\.hwp|a\.hwp|예시|examples\.zip/, 'opened files (under the mount, in a nested input, in NFD) and the archive itself are not asked for');
    assert.deepEqual(preconditions, [], 'unopened files are reported first');
    await call(KORDOC, { file_path: '/workspace/in/req/examples/b.hwp' });
    unchecked = 'The reply draft was not saved: final check first.';
    assert.notEqual((await call('office_fill', { path: 'in/req/form.hwp', edits: [] })).isError, true, 'written once all are open; the final check is asked of the reply only');
    assert.deepEqual(preconditions, []);
    // The reply also waits for what the app wires in (index.ts: the final goal check of a turn that set a goal).
    unchecked = 'The reply draft was not saved: final check first.';
    const held = await call('dooray_mail_draft', {});
    assert.deepEqual([held.isError, held.content[0]!.text], [true, unchecked]);
    assert.deepEqual(executed.filter(name => name === 'dooray_mail_draft'), [], 'nothing was saved');
    unchecked = undefined;
    assert.notEqual((await call('dooray_mail_draft', {})).isError, true);
    assert.deepEqual(executed.filter(name => name === 'dooray_mail_draft'), ['dooray_mail_draft']);
    assert.deepEqual(preconditions, ['mail-turn', 'mail-turn']);
    run.close();
    // The user's own turn saves a draft without either condition.
    const own = bridge.openRun(sessionId, 'user-turn', new AbortController().signal);
    unchecked = 'unused';
    assert.notEqual((await own.handle({ type: 'bridge-request', capability: own.capability, id: 'own-1', method: 'call', tool: 'dooray_mail_draft', input: {} }) as { isError?: boolean }).isError, true);
    assert.notEqual((await own.handle({ type: 'bridge-request', capability: own.capability, id: 'own-2', method: 'call', tool: 'office_fill', input: {} }) as { isError?: boolean }).isError, true);
    assert.equal(preconditions.length, 2);
    own.close();
  } finally { await bridge.close(); store.close(); await rm(root, { recursive: true, force: true }); }
});

test('a plugin tool is flagged by its own name: sending mail, opening files', () => {
  for (const name of ['send_email', 'reply_to_thread', 'forwardMessage']) assert.deepEqual(mailTurnFlags(name), { sendsMail: true }, name);
  for (const name of ['parse_document', 'parse_pages', 'read_document', 'extract_tables', 'convert_to_hwpx', 'readFile']) assert.deepEqual(mailTurnFlags(name), { opensFiles: true }, name);
  for (const name of ['create_draft', 'browser_click', 'patch_document', 'search_threads', 'spreadsheet_list', 'list_threads']) assert.deepEqual(mailTurnFlags(name), {}, name);
});

test('localWrite: only opted-in write tools; external, host, mail-sending, human-only, plain writes and reads (read policy) are not', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-mail-outbound-'));
  const store = new Store(root);
  const turns: Record<string, SubmitOptions> = { chat: { source: 'user' }, mail: { source: 'mail' }, payload: { source: 'routine', untrustedInput: true }, 'routine-mail': { source: 'routine', untrustedInput: true, receivedMail: { source: 'gmail', account: 'acct', address: 'me@example.invalid', mailKey: 'gmail:m1', taskId: 't1' } },
    'mail-routine-trusted': { source: 'routine', receivedMail: { source: 'gmail', account: 'acct', address: 'me@example.invalid', mailKey: 'gmail:m2', taskId: 't2' } } };
  const reviews: { tool: string; localWrite?: boolean; requireHuman?: boolean }[] = [];
  const context: FeatureContext = {
    app: express(), store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    isReady: () => true, publish: (sessionId, turnId, payload) => store.append(sessionId, turnId, payload), onEvent: () => () => undefined,
    changed() {}, submission: turnId => turns[turnId], isBusy: () => false, async submit() { throw new Error('unused'); },
    async approve() { return true; }, async review(input) { reviews.push({ tool: input.tool, localWrite: input.localWrite, requireHuman: input.requireHuman }); return { status: 'allowed', input: input.input }; },
  };
  const tools = [
    { name: 'probe_external', risk: 'external' }, { name: 'probe_host', risk: 'host' }, { name: 'probe_mail', risk: 'write', sendsMail: true },
    { name: 'probe_human', risk: 'write', prepare: async (input: Record<string, unknown>) => ({ input, requireHuman: true }) },
    { name: 'probe_files', risk: 'write', sends: ['attachments'], localWrite: true }, { name: 'probe_write', risk: 'write' }, { name: 'probe_read', risk: 'read' },
  ].map(entry => ({ description: entry.name, inputSchema: { type: 'object', properties: {} }, ...entry, async execute() { return { content: [{ type: 'text' as const, text: 'ok' }] }; } }) as LocalTool);
  for (const entry of tools) context.tools.set(entry.name, entry);
  const bridge = createToolBridge(context);
  const sessionId = store.create('claude').session.id;
  try {
    let id = 0;
    const call = async (turnId: string, tool: string) => {
      const run = bridge.openRun(sessionId, turnId, new AbortController().signal);
      try { await run.handle({ type: 'bridge-request', capability: run.capability, id: `r${++id}`, method: 'call', tool, input: {} }); } finally { run.close(); }
    };
    for (const entry of tools) await call('mail', entry.name);
    // A host command a received mail led to waits for the user whatever allow-all, the reviewer or a saved rule says.
    assert.equal(reviews.find(review => review.tool === 'probe_host')?.requireHuman, true);
    // probe_mail never reaches review in a mail turn (mailTurnBlocks): sending is refused outright there.
    assert.deepEqual(reviews.map(review => [review.tool, review.localWrite]), [['probe_external', false], ['probe_host', false], ['probe_human', false], ['probe_files', true], ['probe_write', false], ['probe_read', false]], 'a write tool that did not opt in (connectors, handoff, memory) keeps asking');
    reviews.length = 0;
    await call('payload', 'probe_mail'); await call('payload', 'probe_files');
    assert.deepEqual(reviews.map(review => [review.tool, review.localWrite]), [['probe_mail', false], ['probe_files', false]], 'an untrusted-payload turn makes every `sends` call human-only, never autonomous');
    reviews.length = 0;
    for (const entry of tools) await call('routine-mail', entry.name);
    assert.equal(reviews.find(review => review.tool === 'probe_host')?.requireHuman, true, 'so does one in a routine run on a received mail');
    assert.deepEqual(reviews.map(review => [review.tool, review.localWrite]), [['probe_external', false], ['probe_host', false], ['probe_human', false], ['probe_files', true], ['probe_write', false], ['probe_read', false]], 'a routine run on a received mail follows the mail-turn rule: drafts without asking, sending refused');
    reviews.length = 0;
    for (const entry of tools) await call('chat', entry.name);
    assert.deepEqual(reviews.map(review => [review.tool, review.localWrite]), [['probe_external', false], ['probe_host', false], ['probe_mail', false], ['probe_human', false], ['probe_files', true], ['probe_write', false], ['probe_read', false]], 'an ordinary chat turn marks the same opted-in tools');
    reviews.length = 0;
    // The received mail alone decides it, not the untrusted-payload flag.
    await call('mail-routine-trusted', 'probe_host');
    assert.deepEqual(reviews.map(review => [review.tool, review.requireHuman]), [['probe_host', true]]);
  } finally { await bridge.close(); store.db.close(); await rm(root, { recursive: true, force: true }); }
});
