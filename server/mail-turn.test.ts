import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { Store } from './store.js';
import { createToolBridge } from './tool-bridge.js';
import type { FeatureContext, LocalTool, SubmitOptions } from './feature-context.js';
import { isMailWebPage, MAIL_TURN_REFUSAL, mailTurnFlags } from './mail-turn.js';

test('a turn started by a received message never sends mail, even when every action is allowed', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-mail-turn-'));
  const store = new Store(root);
  const turns: Record<string, SubmitOptions> = { 'mail-turn': { source: 'mail' }, 'user-turn': { source: 'user' } };
  const executed: string[] = [];
  const context: FeatureContext = {
    app: express(), store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    isReady: () => true, publish: (sessionId, turnId, payload) => store.append(sessionId, turnId, payload), onEvent: () => () => undefined,
    changed() {}, submission: turnId => turns[turnId], isBusy: () => false, async submit() { throw new Error('unused'); },
    // "모든 작업 허용": every call is approved without asking.
    async approve() { return true; }, async review(input) { return { approved: true, input: input.input }; },
  };
  const tool = (name: string, extra: Partial<LocalTool> = {}): LocalTool => ({
    name, description: name, inputSchema: { type: 'object', properties: {} }, risk: 'external', ...extra,
    async execute() { executed.push(name); return { content: [{ type: 'text', text: 'ok' }] }; },
  });
  for (const entry of [tool('dooray_mail_send', { sendsMail: true }), tool('dooray_mail_draft', { risk: 'write' }), tool('host_command', { risk: 'host' }), tool('send_to_bot', { risk: 'write' }), tool('plugin_click', { drivesBrowser: true })]) context.tools.set(entry.name, entry);
  const bridge = createToolBridge(context);
  const sessionId = store.create('claude').session.id;
  try {
    let id = 0;
    const handle = (turnId: string, request: { method: 'list' | 'call'; tool?: string; input?: Record<string, unknown> }) => {
      const run = bridge.openRun(sessionId, turnId, new AbortController().signal);
      return run.handle({ type: 'bridge-request', capability: run.capability, id: `r${++id}`, ...request }).finally(() => run.close());
    };
    const mine = new Set(['dooray_mail_send', 'dooray_mail_draft', 'host_command', 'send_to_bot', 'plugin_click']);
    const names = async (turnId: string) => ((await handle(turnId, { method: 'list' })) as { tools: { name: string }[] }).tools.map(entry => entry.name).filter(name => mine.has(name));
    assert.deepEqual(await names('mail-turn'), ['dooray_mail_draft']);
    for (const name of ['dooray_mail_send', 'host_command', 'send_to_bot', 'plugin_click']) {
      const result = await handle('mail-turn', { method: 'call', tool: name, input: {} }) as { isError?: boolean; content: { text: string }[] };
      assert.equal(result.isError, true, name);
      assert.equal(result.content[0]!.text, MAIL_TURN_REFUSAL);
    }
    await handle('mail-turn', { method: 'call', tool: 'dooray_mail_draft', input: {} });
    assert.deepEqual(executed, ['dooray_mail_draft'], 'only the draft ran');

    assert.equal((await names('user-turn')).length, 5, 'the user\'s own turns keep every tool');
    await handle('user-turn', { method: 'call', tool: 'dooray_mail_send', input: {} });
    assert.deepEqual(executed, ['dooray_mail_draft', 'dooray_mail_send']);
  } finally { await bridge.close(); store.db.close(); await rm(root, { recursive: true, force: true }); }
});

test('plugin send and browser-input tools are recognised by name; mail web apps by host', () => {
  assert.deepEqual(mailTurnFlags('send_email'), { sendsMail: true });
  assert.deepEqual(mailTurnFlags('reply_to_thread'), { sendsMail: true });
  assert.deepEqual(mailTurnFlags('forwardMessage'), { sendsMail: true });
  assert.deepEqual(mailTurnFlags('browser_click'), { drivesBrowser: true });
  assert.deepEqual(mailTurnFlags('browser_fill'), { drivesBrowser: true });
  for (const name of ['create_draft', 'browser_snapshot', 'browser_open', 'patch_document', 'search_threads']) assert.deepEqual(mailTurnFlags(name), {}, name);
  assert.equal(isMailWebPage('https://kist.gov-dooray.com/mail/write/draft/1'), true);
  assert.equal(isMailWebPage('https://nhnent.dooray.com/mail'), true);
  assert.equal(isMailWebPage('https://mail.google.com/mail/u/0/#inbox'), true);
  assert.equal(isMailWebPage('https://www.google.com/search?q=dooray.com'), false);
  assert.equal(isMailWebPage('https://evil-dooray.com/'), false);
  assert.equal(isMailWebPage('not a url'), false);
});
