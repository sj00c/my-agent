import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type SubmitOptions, type ToolContext } from './feature-context.js';
import { createGoogleTools, type GoogleAccountRef, type GoogleRequest } from './google-tools.js';
import { taskRegistry } from './tasks.js';

const accounts: GoogleAccountRef[] = [
  { id: 'account-a', email: 'alice@example.invalid', name: 'Alice' },
  { id: 'account-b', email: 'bob@example.invalid', name: 'Bob' },
];
const messageId = 'same-message-id';
const raw = Buffer.from([
  'From: Carol <carol@example.invalid>', 'To: alice@example.invalid', 'Subject: 견적서 요청',
  'Message-ID: <same-message-id@example.invalid>', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"', '',
  '--b', 'Content-Type: text/plain; charset=UTF-8', '', '견적서를 양식에 맞춰 보내 주세요.',
  '--b', 'Content-Type: application/octet-stream; name="form.txt"', 'Content-Disposition: attachment; filename="form.txt"', '', 'synthetic attachment', '--b--', '',
].join('\r\n')).toString('base64url');

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-google-tools-'));
  const store = new Store(root);
  t.after(() => { store.close(); return rm(root, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, 'Google tool test').session;
  const currentAccounts = [...accounts];
  const pins = new Map<string, string>();
  const failedReads = new Set<string>();
  const submissions = new Map<string, SubmitOptions>();
  const context = { store, tools: new Map(), deletingSessions: new Set<string>(), submission: (turnId: string) => submissions.get(turnId) } as unknown as FeatureContext;
  const calls: { accountId: string; url: string; init: GoogleRequest }[] = [];
  const key = (sessionId: string, turnId: string, id: string) => JSON.stringify([sessionId, turnId, id]);
  const tools = createGoogleTools({
    context,
    urls: { gmail: 'https://gmail.example.invalid/gmail/v1', gmailUpload: 'https://gmail.example.invalid/upload/gmail/v1' },
    accounts: () => currentAccounts,
    isClosed: () => false,
    accountForMessage: (sessionId, turnId, id) => pins.get(key(sessionId, turnId, id)),
    pinMessageAccount(sessionId, turnId, id, accountId) {
      const pinKey = key(sessionId, turnId, id), pinned = pins.get(pinKey);
      if (pinned && pinned !== accountId) throw new FeatureError(409, '이 Gmail 메일은 이 턴에서 다른 Google 계정으로 조회했습니다. 같은 계정으로 계속하세요.');
      pins.set(pinKey, accountId);
    },
    async request(account, url, init) {
      calls.push({ accountId: account.id, url, init });
      if (url.endsWith('/labels')) return Response.json({ labels: [] });
      if (url.includes(`/messages/${messageId}`) && init.query?.format === 'raw') {
        if (failedReads.has(account.id)) throw new FeatureError(404, 'Gmail 메일 없음');
        return Response.json({ id: messageId, threadId: 'thread-1', labelIds: [], raw });
      }
      if (url.includes(`/messages/${messageId}`) && init.query?.format === 'metadata') return Response.json({
        id: messageId, threadId: 'thread-1', payload: { headers: [{ name: 'Message-ID', value: '<same-message-id@example.invalid>' }] },
      });
      if (url.endsWith('/drafts')) return Response.json({ id: 'draft-1', message: { id: 'draft-message-1', threadId: 'thread-1' } });
      throw new Error(`Unexpected fake Gmail request: ${url}`);
    },
  });
  const tool = (name: string) => tools.tools.find(item => item.name === name)!;
  const call = (name: string, input: Record<string, unknown>, turnId = 'turn-a') => tool(name).execute(input, { sessionId: bot.id, turnId, signal: new AbortController().signal } satisfies ToolContext);
  return { bot, store, call, calls, currentAccounts, failedReads, pins, key, setSubmission: (turnId: string, options: SubmitOptions) => submissions.set(turnId, options) };
}

test('a failed gmail_read does not fix an account, and the same message ID is independent in another turn', async t => {
  const f = await fixture(t);
  f.failedReads.add('account-a');
  await assert.rejects(f.call('gmail_read', { account: 'alice@example.invalid', messageId }));
  assert.equal(f.pins.size, 0, 'only a successful message read creates a pin');

  f.failedReads.clear();
  await f.call('gmail_read', { account: 'alice@example.invalid', messageId });
  await f.call('gmail_read', { account: 'bob@example.invalid', messageId }, 'turn-b');
  assert.deepEqual([
    f.pins.get(f.key(f.bot.id, 'turn-a', messageId)),
    f.pins.get(f.key(f.bot.id, 'turn-b', messageId)),
  ], ['account-a', 'account-b']);
});

test('same Gmail message ID from different accounts files attachments in separate account-scoped requests', async t => {
  const f = await fixture(t);
  await f.call('gmail_read', { account: 'alice@example.invalid', messageId, saveAttachments: true }, 'turn-a');
  await f.call('gmail_read', { account: 'bob@example.invalid', messageId, saveAttachments: true }, 'turn-b');

  const registry = taskRegistry(f.store);
  const a = registry.taskByKey(f.bot.id, 'gmail:account-a:same-message-id')!;
  const b = registry.taskByKey(f.bot.id, 'gmail:account-b:same-message-id')!;
  assert.notEqual(a.id, b.id, 'same provider message ID must not share a cabinet task across Google accounts');
  assert.equal(registry.taskFor(f.bot.id, 'turn-a').id, a.id);
  assert.equal(registry.taskFor(f.bot.id, 'turn-b').id, b.id);
  assert.equal(registry.detail(a.id)?.files.length, 1);
  assert.equal(registry.detail(b.id)?.files.length, 1);
});

test('received Gmail attachment save refuses an unbound legacy task before adding files or pinning another account', async t => {
  const f = await fixture(t);
  const registry = taskRegistry(f.store);
  const existing = registry.ensureTask(f.bot.id, { kind: 'gmail', key: `gmail:${messageId}`, title: '기존 요청' });
  f.setSubmission('turn-incoming', { source: 'mail', mailKey: `gmail:${messageId}` });

  await assert.rejects(f.call('gmail_read', { account: 'bob@example.invalid', messageId, saveAttachments: true }, 'turn-incoming'), /계정을 확인할 수 없어 첨부를 저장하지 않았습니다/);
  assert.equal(registry.detail(existing.id)?.files.length, 0, 'no received attachment is filed in the unqualified prior request');
  assert.equal(f.pins.size, 0, 'a rejected collision does not create a turn account pin');
  assert.equal(f.calls.filter(call => call.url.includes(`/messages/${messageId}`) && call.init.query?.format === 'raw').length, 1);
});

test('gmail_read fixes the successful message read to its selected account for the turn; replies cannot switch accounts', async t => {
  const f = await fixture(t);
  const read = await f.call('gmail_read', { account: 'alice@example.invalid', messageId });
  assert.match(read.content[0]?.type === 'text' ? read.content[0].text : '', /견적서를 양식에 맞춰 보내 주세요/);
  assert.equal(f.pins.get(f.key(f.bot.id, 'turn-a', messageId)), 'account-a');
  assert.deepEqual(f.calls.map(call => call.accountId), ['account-a', 'account-a']);

  await assert.rejects(f.call('gmail_read', { account: 'bob@example.invalid', messageId }), /다른 Google 계정/);
  await assert.rejects(f.call('gmail_draft', {
    account: 'bob@example.invalid', to: ['carol@example.invalid'], subject: 'Re: 견적서 요청', body: '확인했습니다.', replyToMessageId: messageId,
  }), /다른 Google 계정/);
  assert.deepEqual(f.calls.map(call => call.accountId), ['account-a', 'account-a'], 'mismatched reads and drafts stop before making any API request');

  const draft = await f.call('gmail_draft', {
    account: 'alice@example.invalid', to: ['carol@example.invalid'], subject: 'Re: 견적서 요청', body: '확인했습니다.', replyToMessageId: messageId,
  });
  assert.match(draft.content[0]?.type === 'text' ? draft.content[0].text : '', /draft-1/);
  assert.deepEqual(f.calls.slice(2).map(call => call.accountId), ['account-a', 'account-a'], 'the original message and draft stay on the pinned connection');
});

test('received Gmail drafts require the original message even after disconnection', async t => {
  const f = await fixture(t);
  f.setSubmission('turn-a', { source: 'mail', mailKey: `gmail:${messageId}` });
  f.pins.set(f.key(f.bot.id, 'turn-a', messageId), 'account-a');
  const input = { account: 'bob@example.invalid', to: ['carol@example.invalid'], subject: 'Re: 견적서', body: '확인했습니다.' };
  for (const disconnected of [false, true]) {
    if (disconnected) f.currentAccounts.splice(0, 1);
    await assert.rejects(f.call('gmail_draft', input), /replyToMessageId/);
    await assert.rejects(f.call('gmail_draft', { ...input, replyToMessageId: 'other' }), /replyToMessageId/);
    await assert.rejects(f.call('gmail_draft', { ...input, replyToMessageId: messageId }), /다른 Google 계정/);
    assert.deepEqual(f.calls, []);
  }
});

test('a disconnected pinned account does not let another connected account read or draft the same ID', async t => {
  const f = await fixture(t);
  await f.call('gmail_read', { account: 'alice@example.invalid', messageId });
  f.currentAccounts.splice(0, 1);
  await assert.rejects(f.call('gmail_read', { account: 'bob@example.invalid', messageId }), /다른 Google 계정/);
  await assert.rejects(f.call('gmail_draft', {
    account: 'bob@example.invalid', to: ['carol@example.invalid'], subject: 'Re: 견적서 요청', body: '확인했습니다.', replyToMessageId: messageId,
  }), /다른 Google 계정/);
  assert.deepEqual(f.calls.map(call => call.accountId), ['account-a', 'account-a'], 'the still-connected account never receives the pinned message request');
});
