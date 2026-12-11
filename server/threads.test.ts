import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type SubmitOptions } from './feature-context.js';
import { installThreads } from './threads.js';
import { threadLimits, type ThreadBranch } from '../shared/threads.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-threads-'));
  const store = new Store(root); const app = express(); app.use(express.json({ limit: '1mb' }));
  const submissions: { sessionId: string; text: string; options?: SubmitOptions }[] = [];
  let submit: FeatureContext['submit'] = async (sessionId, text, options) => {
    submissions.push({ sessionId, text, options });
    store.append(sessionId, 'branch-turn', { type: 'user', text });
    return { turnId: 'branch-turn', queued: false };
  };
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    submit: (...args) => submit(...args), async approve() { return false; }, async review() { return { status: 'denied', input: {} }; },
  };
  const parent = store.create('codex', 'gpt-test', 'Parent bot').session;
  const service = installThreads(context);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (url: string, method = 'GET', body?: unknown) => fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  return { root, store, parent, context, submissions, request, setSubmit: (next: FeatureContext['submit']) => { submit = next; } };
}

test('thread creation starts a fresh same-provider session with bounded context that ends at the root', async t => {
  const { store, parent, submissions, request } = await fixture(t);
  let root = 0;
  for (let index = 0; index < 30; index += 1) {
    const user = store.append(parent.id, `turn-${index}`, { type: 'user', text: `question ${index} ${'q'.repeat(3000)}` });
    store.append(parent.id, `turn-${index}`, { type: 'text', messageId: 'm', mode: 'delta', text: `answer ${index} ` });
    store.append(parent.id, `turn-${index}`, { type: 'text', messageId: 'm', mode: 'delta', text: 'continued' });
    if (index === 24) root = user.id;
  }
  store.append(parent.id, 'turn-0', { type: 'session', sdkSessionId: 'parent-sdk-session' });
  const status = store.append(parent.id, 'turn-0', { type: 'status', status: 'completed' });

  assert.equal((await request('/api/threads', 'POST', { parentId: parent.id, rootEventId: status.id, text: 'hi' })).status, 400);
  assert.equal((await request('/api/threads', 'POST', { parentId: 'missing', rootEventId: root, text: 'hi' })).status, 404);
  assert.equal((await request('/api/threads', 'POST', { parentId: parent.id, rootEventId: root, text: '' })).status, 400);
  assert.equal((await request('/api/threads', 'POST', { parentId: parent.id, rootEventId: root, text: 'hi', extra: true })).status, 400);
  assert.equal(submissions.length, 0);
  assert.equal(store.list().length, 1);

  const response = await request('/api/threads', 'POST', { parentId: parent.id, rootEventId: root, text: 'Branch reply' });
  assert.equal(response.status, 201);
  const { thread } = await response.json() as { thread: ThreadBranch };
  const branch = store.get(thread.branchSessionId)!;
  assert.notEqual(branch.id, parent.id);
  assert.equal(branch.provider, 'codex'); assert.equal(branch.model, 'gpt-test');
  assert.equal(branch.sdkSessionId, undefined, 'the branch must not resume the parent SDK session');
  assert.equal(submissions.length, 1);
  const [submission] = submissions;
  assert.equal(submission.sessionId, branch.id); assert.equal(submission.text, 'Branch reply');
  const instructions = submission.options?.modelInstructions ?? '';
  assert.ok(instructions.length < threadLimits.contextChars + 4000, 'context stays size-capped');
  assert.ok(instructions.includes('question 24'), 'root message is always included');
  assert.ok(instructions.includes('answer 23 continued'), 'assistant deltas are assembled');
  assert.ok(!instructions.includes('question 25') && !instructions.includes('answer 24'), 'nothing after the root is copied');
  assert.ok(thread.contextMessages >= 1 && thread.contextMessages <= threadLimits.contextMessages);
  assert.ok(instructions.includes('NOT copied'), 'the model is told that files and effects were not forked');
  const listed = await (await request(`/api/threads?parentId=${parent.id}`)).json() as { threads: ThreadBranch[] };
  assert.deepEqual(listed.threads.map(item => item.branchSessionId), [branch.id]);
});

test('rejected first turns remove the half-created branch', async t => {
  const { store, parent, request, setSubmit, root } = await fixture(t);
  const message = store.append(parent.id, 'turn', { type: 'user', text: 'Root question' });
  setSubmit(async () => { throw new FeatureError(409, 'Server is updating.'); });
  assert.equal((await request('/api/threads', 'POST', { parentId: parent.id, rootEventId: message.id, text: 'reply' })).status, 409);
  assert.deepEqual(store.list().map(session => session.id), [parent.id]);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM thread_branches').get()?.count, 0);
  assert.deepEqual(await readdir(path.join(root, 'sessions')), [parent.id]);
});

test('deleting either side unlinks the thread without deleting the other session, and waits for in-flight creation', async t => {
  const { store, parent, context, request, setSubmit } = await fixture(t);
  const message = store.append(parent.id, 'turn', { type: 'user', text: 'Root question' });
  const created = async () => ((await (await request('/api/threads', 'POST', { parentId: parent.id, rootEventId: message.id, text: 'reply' })).json()) as { thread: ThreadBranch }).thread;
  const first = await created();
  const second = await created();
  // Deleting a branch removes only its link.
  for (const cleanup of context.beforeDeleteSession) await cleanup(first.branchSessionId);
  store.deleteIdle(first.branchSessionId);
  assert.deepEqual(store.db.prepare('SELECT branch_session_id AS id FROM thread_branches').all().map(row => row.id), [second.branchSessionId]);
  // Deleting the parent keeps the remaining branch as an ordinary conversation.
  for (const cleanup of context.beforeDeleteSession) await cleanup(parent.id);
  store.deleteIdle(parent.id);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM thread_branches').get()?.count, 0);
  assert.ok(store.get(second.branchSessionId));
  assert.ok(await stat(store.workspace(second.branchSessionId)));

  const other = store.create('claude', undefined, 'Other parent').session;
  const root = store.append(other.id, 'turn', { type: 'user', text: 'Another root' });
  let release!: () => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  setSubmit(async () => { entered(); await gate; return { turnId: 'late', queued: false }; });
  const pending = request('/api/threads', 'POST', { parentId: other.id, rootEventId: root.id, text: 'reply' });
  await started;
  try {
    await assert.rejects(async () => { for (const cleanup of context.beforeDeleteSession) await cleanup(other.id); }, { status: 409 });
  } finally { release(); }
  assert.equal((await pending).status, 201);
  for (const cleanup of context.beforeDeleteSession) await cleanup(other.id);
  context.deletingSessions.add(other.id);
  assert.equal((await request('/api/threads', 'POST', { parentId: other.id, rootEventId: root.id, text: 'reply' })).status, 409);
});
