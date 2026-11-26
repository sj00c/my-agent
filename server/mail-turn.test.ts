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

test('a turn started by a received message ends at a draft: it has no mail-sending tool, other tools stay', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-mail-turn-'));
  const store = new Store(root);
  const turns: Record<string, SubmitOptions> = { 'mail-turn': { source: 'mail' }, 'user-turn': { source: 'user' } };
  const executed: string[] = [];
  const context: FeatureContext = {
    app: express(), store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    isReady: () => true, publish: (sessionId, turnId, payload) => store.append(sessionId, turnId, payload), onEvent: () => () => undefined,
    changed() {}, submission: turnId => turns[turnId], isBusy: () => false, async submit() { throw new Error('unused'); },
    async approve() { return true; }, async review(input) { return { approved: true, input: input.input }; },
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

    assert.equal((await names('user-turn')).length, 4, 'the user\'s own turns keep every tool');
    await handle('user-turn', { method: 'call', tool: 'dooray_mail_send', input: {} });
    assert.deepEqual(executed, ['dooray_mail_draft', 'dooray_mail_send']);
  } finally { await bridge.close(); store.db.close(); await rm(root, { recursive: true, force: true }); }
});

test('a plugin tool that sends, replies or forwards counts as sending mail', () => {
  for (const name of ['send_email', 'reply_to_thread', 'forwardMessage']) assert.deepEqual(mailTurnFlags(name), { sendsMail: true }, name);
  for (const name of ['create_draft', 'browser_click', 'patch_document', 'search_threads']) assert.deepEqual(mailTurnFlags(name), {}, name);
});
