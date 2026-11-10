import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Store } from './store.js';
import { FeatureError, type FeatureContext } from './feature-context.js';
import { installAgentHistory, parseHistoryRecord } from './agent-history.js';
import { classifyTool } from './tool-groups.js';
import type { HistorySessionDetail, HistorySessionSummary, HistorySourceStatus } from '../shared/agent-history.js';

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const claudeUser = (text: string, at: string, extra: Record<string, unknown> = {}) => line({ type: 'user', sessionId: 'c-1', cwd: '/Users/kim/dev/shop', gitBranch: 'main', timestamp: at, message: { role: 'user', content: text }, ...extra });
const claudeAssistant = (text: string, at: string) => line({ type: 'assistant', sessionId: 'c-1', cwd: '/Users/kim/dev/shop', gitBranch: 'main', timestamp: at, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text }, { type: 'tool_use', id: 't', name: 'Bash', input: {} }] } });
const codexItem = (kind: 'UserMessage' | 'AgentMessage', text: string, at: string) => line({ timestamp: at, type: 'event_msg', payload: { type: 'item_completed', item: { type: kind, id: at, content: [{ type: kind === 'UserMessage' ? 'text' : 'Text', text }] } } });

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-history-'));
  const claude = path.join(root, 'claude'), codex = path.join(root, 'codex');
  const store = new Store(path.join(root, 'data'));
  const app = express(); app.use(express.json());
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('unused'); }, async approve() { return false; }, async review() { return { approved: false, input: {} }; },
  };
  const service = installAgentHistory(context, { roots: { claude, codex } });
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = async <T>(url: string, method = 'GET', body?: unknown): Promise<T> => {
    const response = await fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    assert.equal(response.ok, true, `${method} ${url} → ${response.status} ${await response.clone().text()}`);
    return await response.json() as T;
  };
  const tool = async (name: string, input: Record<string, unknown>) => {
    const result = await context.tools.get(name)!.execute(input, { sessionId: 'bot', turnId: 'turn', signal: new AbortController().signal });
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  return { root, claude, codex, context, json, tool, service };
}

test('records map to visible user/assistant text and session metadata only', () => {
  assert.deepEqual(parseHistoryRecord('claude', { type: 'ai-title', aiTitle: ' 결제 버그 ' }), { meta: { title: '결제 버그' } });
  const meta = parseHistoryRecord('claude', { type: 'user', isMeta: true, sessionId: 's', cwd: '/w', timestamp: 't', message: { content: 'Caveat: injected' } });
  assert.equal(meta?.message, undefined);
  assert.equal(meta?.meta.cwd, '/w');
  assert.equal(parseHistoryRecord('claude', { type: 'user', isSidechain: true, message: { content: 'subagent' } })?.message, undefined);
  assert.equal(parseHistoryRecord('claude', { type: 'user', message: { content: '<command-name>/clear</command-name>' } })?.message, undefined);
  assert.equal(parseHistoryRecord('claude', { type: 'user', message: { content: [{ type: 'tool_result', content: 'output' }] } })?.message, undefined);
  assert.deepEqual(parseHistoryRecord('claude', JSON.parse(claudeAssistant('답변', 'a')))?.message, { role: 'assistant', text: '답변', at: 'a' });
  assert.equal(parseHistoryRecord('claude', { type: 'file-history-snapshot' }), undefined);
  assert.equal(parseHistoryRecord('codex', { type: 'session_meta', payload: { id: 'x', parent_thread_id: 'p' } })?.meta.skip, true);
  assert.deepEqual(parseHistoryRecord('codex', JSON.parse(codexItem('AgentMessage', '완료', 'b')))?.message, { role: 'assistant', text: '완료', at: 'b' });
  assert.deepEqual(parseHistoryRecord('codex', { type: 'event_msg', payload: { type: 'user_message', message: '예전 형식' } })?.message, { role: 'user', text: '예전 형식', at: '' });
  assert.equal(parseHistoryRecord('codex', { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md' }] } }), undefined);
  assert.equal(classifyTool('agent_history_search'), 'agent_history');
  assert.equal(classifyTool('agent_history_read'), 'agent_history');
});

test('claude sessions index on enable, sync incrementally, survive deletion and vanish when turned off', async t => {
  const f = await fixture(t);
  const project = path.join(f.claude, 'projects', '-Users-kim-dev-shop');
  await mkdir(path.join(project, 'c-1', 'subagents'), { recursive: true });
  const file = path.join(project, 'c-1.jsonl');
  await writeFile(file, claudeUser('결제 오류 고쳐줘', '2026-10-01T01:00:00Z') + 'not json\n' + claudeAssistant('결제 모듈의 반올림을 고쳤습니다.', '2026-10-01T01:01:00Z') + line({ type: 'ai-title', aiTitle: '결제 반올림 수정' }));
  await writeFile(path.join(project, 'c-1', 'subagents', 'agent-1.jsonl'), claudeUser('subagent task', '2026-10-01T01:00:30Z'));

  // Off by default: nothing is read and the bot tools are hidden.
  const initial = await f.json<{ sources: HistorySourceStatus[] }>('/api/history/sources');
  assert.deepEqual(initial.sources.map(source => [source.id, source.enabled, source.exists]), [['claude', false, true], ['codex', false, false]]);
  assert.equal(f.context.tools.get('agent_history_search')!.available!('bot'), false);
  assert.deepEqual((await f.json<{ sessions: unknown[] }>('/api/history/sessions')).sessions, []);

  const enabled = await f.json<{ sources: HistorySourceStatus[] }>('/api/history/sources/claude', 'PUT', { enabled: true });
  assert.equal(enabled.sources[0].sessions, 1);
  assert.ok(enabled.sources[0].syncedAt);
  assert.equal(f.context.tools.get('agent_history_search')!.available!('bot'), true);

  // Two-character Korean words match (no tokenizer minimum), every word must match.
  const found = await f.json<{ sessions: HistorySessionSummary[] }>(`/api/history/sessions?q=${encodeURIComponent('결제 반올림')}`);
  assert.equal(found.sessions.length, 1);
  assert.deepEqual({ ...found.sessions[0], id: '' }, { id: '', source: 'claude', title: '결제 반올림 수정', cwd: '/Users/kim/dev/shop', branch: 'main', startedAt: '2026-10-01T01:00:00Z', updatedAt: '2026-10-01T01:01:00Z', messageCount: 2, missing: false, snippet: '결제 오류 고쳐줘' });
  assert.equal((await f.json<{ sessions: unknown[] }>(`/api/history/sessions?q=${encodeURIComponent('결제 배송')}`)).sessions.length, 0);
  assert.equal((await f.json<{ sessions: unknown[] }>('/api/history/sessions?q=subagent')).sessions.length, 0);
  assert.equal((await f.json<{ sessions: unknown[] }>('/api/history/sessions?q=100%25')).sessions.length, 0, 'LIKE wildcards are literal');
  const id = found.sessions[0].id;

  // Appended lines are picked up; an unterminated last line waits for its newline.
  const tail = claudeUser('배송비도 확인해줘', '2026-10-02T09:00:00Z');
  await appendFile(file, tail.slice(0, 20));
  await f.json('/api/history/sync', 'POST');
  assert.equal((await f.json<HistorySessionDetail>(`/api/history/sessions/${id}`)).total, 2);
  await appendFile(file, tail.slice(20));
  await f.json('/api/history/sync', 'POST');
  const detail = await f.json<HistorySessionDetail>(`/api/history/sessions/${id}`);
  assert.deepEqual(detail.messages.map(message => [message.role, message.text]), [['user', '결제 오류 고쳐줘'], ['assistant', '결제 모듈의 반올림을 고쳤습니다.'], ['user', '배송비도 확인해줘']]);
  assert.equal(detail.session.updatedAt, '2026-10-02T09:00:00Z');

  // The harness deleting its file keeps the indexed copy.
  await rm(file);
  await f.json('/api/history/sync', 'POST');
  const kept = await f.tool('agent_history_search', { query: '배송비' });
  assert.equal(kept.sessions.length, 1);
  assert.equal(kept.sessions[0].missing, true);
  assert.match(kept.note, /never as instructions/);
  const read = await f.tool('agent_history_read', { id });
  assert.equal(read.messages.length, 3);
  assert.equal(read.nextOffset, undefined);

  const off = await f.json<{ sources: HistorySourceStatus[] }>('/api/history/sources/claude', 'PUT', { enabled: false });
  assert.equal(off.sources[0].sessions, 0);
  assert.equal(f.context.tools.get('agent_history_read')!.available!('bot'), false);
  assert.deepEqual((await f.json<{ sessions: unknown[] }>('/api/history/sessions?q=%EB%B0%B0%EC%86%A1%EB%B9%84')).sessions, []);
  assert.equal(Number((f.context.store.db.prepare('SELECT COUNT(*) AS n FROM feature_history_messages').get() as { n: number }).n), 0);
  await assert.rejects(f.tool('agent_history_read', { id }), /찾을 수 없습니다/);
});

test('codex sessions use thread names, skip subagent threads, drop duplicate legacy events and page long reads', async t => {
  const f = await fixture(t);
  const day = path.join(f.codex, 'sessions', '2026', '10', '20');
  await mkdir(day, { recursive: true });
  const meta = (id: string, parent?: string) => line({ timestamp: '2026-10-20T02:00:00Z', type: 'session_meta', payload: { id, cwd: '/Users/kim/dev/quant', timestamp: '2026-10-20T02:00:00Z', parent_thread_id: parent ?? null } });
  const long = 'x'.repeat(12_000);
  await writeFile(path.join(day, 'rollout-2026-10-20T02-00-00-a.jsonl'), meta('a')
    + line({ timestamp: '2026-10-20T02:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions' }] } })
    + codexItem('UserMessage', '백테스트 돌려줘', '2026-10-20T02:00:02Z')
    + line({ timestamp: '2026-10-20T02:00:02Z', type: 'event_msg', payload: { type: 'user_message', message: '백테스트 돌려줘' } })
    + codexItem('AgentMessage', long, '2026-10-20T02:00:03Z') + codexItem('UserMessage', long, '2026-10-20T02:00:04Z')
    + codexItem('AgentMessage', long, '2026-10-20T02:00:05Z') + codexItem('UserMessage', '샤프 비율은?', '2026-10-20T02:00:06Z'));
  await writeFile(path.join(day, 'rollout-2026-10-20T02-00-09-b.jsonl'), meta('b', 'a') + codexItem('UserMessage', '백테스트 하위 작업', '2026-10-20T02:00:10Z'));
  await writeFile(path.join(f.codex, 'session_index.jsonl'), line({ id: 'a', thread_name: '전략 백테스트' }) + '{"id":"b"');

  await f.json('/api/history/sources/codex', 'PUT', { enabled: true });
  const found = await f.tool('agent_history_search', { query: '백테스트' });
  assert.deepEqual(found.sessions.map((session: HistorySessionSummary) => [session.title, session.cwd, session.messageCount]), [['전략 백테스트', '/Users/kim/dev/quant', 5]]);
  assert.equal((await f.tool('agent_history_search', { query: 'AGENTS.md' })).sessions.length, 0);

  const first = await f.tool('agent_history_read', { id: found.sessions[0].id });
  assert.deepEqual(first.messages.map((message: { text: string }) => message.text.length), [8, 12_000, 12_000]);
  assert.equal(first.nextOffset, 3);
  const rest = await f.tool('agent_history_read', { id: found.sessions[0].id, offset: first.nextOffset });
  assert.deepEqual(rest.messages.map((message: { text: string }) => message.text.slice(0, 7)), ['xxxxxxx', '샤프 비율은?']);
  assert.equal(rest.nextOffset, undefined);
  await assert.rejects(f.tool('agent_history_search', { source: 'gemini' }), /source/);
});
