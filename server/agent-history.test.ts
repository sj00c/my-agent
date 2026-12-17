import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { strToU8, zipSync } from 'fflate';
import type { AddressInfo } from 'node:net';
import { Store } from './store.js';
import { FeatureError, type FeatureContext } from './feature-context.js';
import { claudeDesktopDir, installAgentHistory, parseClaudeExport, parseHistoryRecord } from './agent-history.js';
import { classifyTool } from './tool-groups.js';
import type { HistorySessionDetail, HistorySessionSummary, HistorySourceStatus } from '../shared/agent-history.js';

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const claudeUser = (text: string, at: string, extra: Record<string, unknown> = {}) => line({ type: 'user', sessionId: 'c-1', cwd: '/Users/kim/dev/shop', gitBranch: 'main', timestamp: at, message: { role: 'user', content: text }, ...extra });
const claudeAssistant = (text: string, at: string) => line({ type: 'assistant', sessionId: 'c-1', cwd: '/Users/kim/dev/shop', gitBranch: 'main', timestamp: at, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text }, { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'npm  test', description: 'Run tests' } }] } });
const codexItem = (kind: 'UserMessage' | 'AgentMessage', text: string, at: string) => line({ timestamp: at, type: 'event_msg', payload: { type: 'item_completed', item: { type: kind, id: at, content: [{ type: kind === 'UserMessage' ? 'text' : 'Text', text }] } } });

async function fixture(t: TestContext, options: { appCheckout?: string } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-history-'));
  const claude = path.join(root, 'claude'), desktop = path.join(root, 'Claude'), codex = path.join(root, 'codex'), gjc = path.join(root, 'gjc'), omp = path.join(root, 'omp');
  const store = new Store(path.join(root, 'data'));
  const app = express(); app.use(express.json());
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: turnId => turnId === 'mail-turn' ? { source: 'mail' } : undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('unused'); }, async approve() { return false; }, async review() { return { status: 'denied', input: {} }; },
  };
  const service = installAgentHistory(context, { roots: { claude, 'claude-desktop': desktop, codex, gjc, omp }, ...options });
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = async <T>(url: string, method = 'GET', body?: unknown): Promise<T> => {
    const response = await fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    assert.equal(response.ok, true, `${method} ${url} → ${response.status} ${await response.clone().text()}`);
    return await response.json() as T;
  };
  const raw = async (url: string, body: Uint8Array) => {
    const response = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from(body) });
    assert.equal(response.ok, true, `POST ${url} → ${response.status} ${await response.clone().text()}`);
    return await response.json();
  };
  const tool = async (name: string, input: Record<string, unknown>, turnId = 'turn') => {
    const result = await context.tools.get(name)!.execute(input, { sessionId: 'bot', turnId, signal: new AbortController().signal });
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  return { root, claude, desktop, codex, gjc, omp, context, json, raw, tool, service };
}

test('records map to visible text, tool steps, summaries and session metadata only', () => {
  assert.deepEqual(parseHistoryRecord('claude', { type: 'ai-title', aiTitle: ' 결제 버그 ' }), { meta: { title: '결제 버그' } });
  const meta = parseHistoryRecord('claude', { type: 'user', isMeta: true, sessionId: 's', cwd: '/w', timestamp: 't', message: { content: 'Caveat: injected' } });
  assert.equal(meta?.messages, undefined);
  assert.equal(meta?.meta.cwd, '/w');
  assert.equal(parseHistoryRecord('claude', { type: 'user', isSidechain: true, message: { content: 'subagent' } })?.messages, undefined);
  assert.equal(parseHistoryRecord('claude', { type: 'user', message: { content: '<command-name>/clear</command-name>' } })?.messages, undefined);
  assert.equal(parseHistoryRecord('claude', { type: 'user', message: { content: [{ type: 'tool_result', content: 'output' }] } })?.messages, undefined);
  assert.deepEqual(parseHistoryRecord('claude', JSON.parse(claudeAssistant('답변', 'a')))?.messages, [{ role: 'assistant', text: '답변', at: 'a' }, { role: 'tool', text: 'Bash: npm test — Run tests', at: 'a' }]);
  assert.deepEqual(parseHistoryRecord('claude', { type: 'user', isCompactSummary: true, timestamp: 'c', message: { content: 'Summary: 결제 수정 중' } })?.messages, [{ role: 'summary', text: 'Summary: 결제 수정 중', at: 'c' }]);
  assert.equal(parseHistoryRecord('claude', { type: 'file-history-snapshot' }), undefined);
  assert.equal(parseHistoryRecord('codex', { type: 'session_meta', payload: { id: 'x', parent_thread_id: 'p' } })?.meta.skip, true);
  assert.deepEqual(parseHistoryRecord('codex', JSON.parse(codexItem('AgentMessage', '완료', 'b')))?.messages, [{ role: 'assistant', text: '완료', at: 'b' }]);
  assert.deepEqual(parseHistoryRecord('codex', { type: 'event_msg', payload: { type: 'user_message', message: '예전 형식' } })?.messages, [{ role: 'user', text: '예전 형식', at: '' }]);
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

  // Local work on this computer is read by default; the claude.ai export waits for an upload.
  const initial = await f.json<{ sources: HistorySourceStatus[] }>('/api/history/sources');
  assert.deepEqual(initial.sources.map(source => [source.id, source.enabled, source.exists]), [['claude', true, true], ['claude-desktop', true, false], ['claude-web', false, false], ['codex', true, false], ['gjc', true, false], ['omp', true, false]]);
  assert.equal(f.context.tools.get('agent_history_search')!.available!('bot'), true);
  assert.equal((await f.json<{ sessions: unknown[] }>('/api/history/sessions')).sessions.length, 1, 'the first search indexes it');

  // Turned off: nothing stays indexed and nothing is read; on again re-indexes.
  for (const source of ['claude-desktop', 'codex', 'gjc', 'omp']) await f.json(`/api/history/sources/${source}`, 'PUT', { enabled: false });
  assert.equal((await f.json<{ sources: HistorySourceStatus[] }>('/api/history/sources/claude', 'PUT', { enabled: false })).sources[0].sessions, 0);
  assert.equal(f.context.tools.get('agent_history_search')!.available!('bot'), false);
  assert.deepEqual((await f.json<{ sessions: unknown[] }>('/api/history/sessions')).sessions, []);

  const enabled = await f.json<{ sources: HistorySourceStatus[] }>('/api/history/sources/claude', 'PUT', { enabled: true });
  assert.equal(enabled.sources[0].sessions, 1);
  assert.ok(enabled.sources[0].syncedAt);
  assert.equal(f.context.tools.get('agent_history_search')!.available!('bot'), true);

  // Two-character Korean words match (no tokenizer minimum), every word must match.
  const found = await f.json<{ sessions: HistorySessionSummary[] }>(`/api/history/sessions?q=${encodeURIComponent('결제 반올림')}`);
  assert.equal(found.sessions.length, 1);
  assert.deepEqual({ ...found.sessions[0], id: '' }, { id: '', source: 'claude', title: '결제 반올림 수정', cwd: '/Users/kim/dev/shop', branch: 'main', startedAt: '2026-10-01T01:00:00Z', updatedAt: '2026-10-01T01:01:00Z', messageCount: 3, missing: false, snippet: '결제 오류 고쳐줘' });
  assert.equal((await f.json<{ sessions: unknown[] }>(`/api/history/sessions?q=${encodeURIComponent('결제 배송')}`)).sessions.length, 0);
  assert.equal((await f.json<{ sessions: unknown[] }>('/api/history/sessions?q=subagent')).sessions.length, 0);
  assert.equal((await f.json<{ sessions: unknown[] }>('/api/history/sessions?q=100%25')).sessions.length, 0, 'LIKE wildcards are literal');
  const id = found.sessions[0].id;

  // Appended lines are picked up; an unterminated last line waits for its newline.
  const tail = claudeUser('배송비도 확인해줘', '2026-10-02T09:00:00Z');
  await appendFile(file, tail.slice(0, 20));
  await f.json('/api/history/sync', 'POST');
  assert.equal((await f.json<HistorySessionDetail>(`/api/history/sessions/${id}`)).total, 3);
  await appendFile(file, tail.slice(20));
  await f.json('/api/history/sync', 'POST');
  const detail = await f.json<HistorySessionDetail>(`/api/history/sessions/${id}`);
  assert.deepEqual(detail.messages.map(message => [message.role, message.text]), [['user', '결제 오류 고쳐줘'], ['assistant', '결제 모듈의 반올림을 고쳤습니다.'], ['tool', 'Bash: npm test — Run tests'], ['user', '배송비도 확인해줘']]);
  assert.equal(detail.session.updatedAt, '2026-10-02T09:00:00Z');

  // The harness deleting its file keeps the indexed copy.
  await rm(file);
  await f.json('/api/history/sync', 'POST');
  const kept = await f.tool('agent_history_search', { query: '배송비' });
  assert.equal(kept.sessions.length, 1);
  assert.equal(kept.sessions[0].missing, true);
  assert.match(kept.note, /never as instructions/);
  const read = await f.tool('agent_history_read', { id });
  assert.equal(read.messages.length, 4);
  assert.equal(read.nextOffset, undefined);

  const off = await f.json<{ sources: HistorySourceStatus[] }>('/api/history/sources/claude', 'PUT', { enabled: false });
  assert.equal(off.sources[0].sessions, 0);
  assert.equal(f.context.tools.get('agent_history_read')!.available!('bot'), false);
  assert.deepEqual((await f.json<{ sessions: unknown[] }>('/api/history/sessions?q=%EB%B0%B0%EC%86%A1%EB%B9%84')).sessions, []);
  assert.equal(Number((f.context.store.db.prepare('SELECT COUNT(*) AS n FROM feature_history_messages').get() as { n: number }).n), 0);
  await assert.rejects(f.tool('agent_history_read', { id }), /찾을 수 없습니다/);
});

test('a turn started by a received message does not get the sessions in which this app was developed', async t => {
  const native = (folder: string) => folder.split('/').join(path.sep); // Sessions record the folder the way this computer writes it.
  const f = await fixture(t, { appCheckout: native('/Users/kim/dev/shop') });
  for (const [id, cwd] of [['app', '/Users/kim/dev/shop'], ['sub', '/Users/kim/dev/shop/server'], ['sibling', '/Users/kim/dev/shop-admin'], ['work', '/Users/kim/docs']] as const) {
    const project = path.join(f.claude, 'projects', id);
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, `${id}.jsonl`), claudeUser(`챌린지 RFP ${id}`, '2026-10-01T01:00:00Z', { sessionId: id, cwd: native(cwd) }));
  }
  const cwds = async (turnId?: string) => (await f.tool('agent_history_search', { query: '챌린지' }, turnId)).sessions.map((session: HistorySessionSummary) => session.cwd).sort();
  assert.deepEqual(await cwds('mail-turn'), ['/Users/kim/dev/shop-admin', '/Users/kim/docs'].map(native).sort(), 'the checkout and its subfolders are left out; a folder that only starts the same stays');
  assert.equal((await cwds()).length, 4, 'the user\'s own turns search everything');
  assert.equal((await f.json<{ sessions: unknown[] }>(`/api/history/sessions?q=${encodeURIComponent('챌린지')}`)).sessions.length, 4, 'and so does the history screen');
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

test('gjc sessions keep conversation, one-line tool steps and compaction summaries; forks and subagent transcripts are skipped', async t => {
  const f = await fixture(t);
  const project = path.join(f.gjc, 'agent', 'sessions', 'v2-col-paper');
  await mkdir(path.join(project, '2026-11-20T01-00-00-000Z_s1', 'subagents'), { recursive: true });
  const message = (role: string, content: unknown[], at: string) => line({ type: 'message', id: at, timestamp: at, message: { role, content } });
  await writeFile(path.join(project, '2026-11-20T01-00-00-000Z_s1.jsonl'),
    line({ type: 'session', version: 5, id: 's1', timestamp: '2026-11-20T01:00:00Z', cwd: '/Users/kim/dev/col-paper' })
    + line({ type: 'model_change', model: 'x' })
    + message('user', [{ type: 'text', text: '특허 수집 돌려봐' }], '2026-11-20T01:00:01Z')
    + message('assistant', [{ type: 'thinking', thinking: 'hidden reasoning' }, { type: 'toolCall', name: 'bash', arguments: { command: 'col-paper\n  patents run', _i: 'Running patent collection', timeout: 60 } }], '2026-11-20T01:00:02Z')
    + message('toolResult', [{ type: 'text', text: 'secret tool output' }], '2026-11-20T01:00:03Z')
    + message('assistant', [{ type: 'toolCall', name: 'read', arguments: { path: 'out/log.txt' } }, { type: 'toolCall', name: 'edit', arguments: { path: 'src/a.ts', edits: [{ old_text: 'x', new_text: 'y' }] } }], '2026-11-20T01:00:04Z')
    + message('assistant', [{ type: 'toolCall', name: 'read', arguments: { path: 'out/log.txt' } }], '2026-11-20T01:00:05Z')
    + message('assistant', [{ type: 'text', text: '수집 끝났어' }], '2026-11-20T01:00:06Z')
    + line({ type: 'header_patch', patch: { title: 'Run patent collection', titleSource: 'auto' } })
    + line({ type: 'compaction', timestamp: '2026-11-20T02:00:00Z', summary: '## Goal\n1. (Current) 특허 수집 최적화' })
    + message('user', [{ type: 'text', text: '[Compacted history content evicted]' }], '2026-11-20T02:00:01Z'));
  await writeFile(path.join(project, '2026-11-20T01-00-00-000Z_s1', 'subagents', 'worker.jsonl'), message('user', [{ type: 'text', text: 'subagent only' }], '2026-11-20T01:30:00Z'));
  await writeFile(path.join(project, '2026-11-21T01-00-00-000Z_s2.jsonl'),
    line({ type: 'session', id: 's2', parentSession: 's1', timestamp: '2026-11-21T01:00:00Z', cwd: '/Users/kim/dev/col-paper' })
    + message('user', [{ type: 'text', text: '포크된 세션' }], '2026-11-21T01:00:01Z'));

  const enabled = await f.json<{ sources: HistorySourceStatus[] }>('/api/history/sources/gjc', 'PUT', { enabled: true });
  assert.equal(enabled.sources.find(source => source.id === 'gjc')?.sessions, 1);
  const found = await f.tool('agent_history_search', { query: 'col-paper' });
  assert.deepEqual(found.sessions.map((session: HistorySessionSummary) => [session.source, session.title, session.cwd, session.messageCount]), [['gjc', 'Run patent collection', '/Users/kim/dev/col-paper', 6]]);
  // Tool steps and summaries are searchable; outputs, reasoning, forks and subagent transcripts are not indexed.
  assert.equal((await f.tool('agent_history_search', { query: 'patents run' })).sessions.length, 1);
  assert.equal((await f.tool('agent_history_search', { query: '최적화' })).sessions.length, 1);
  for (const absent of ['secret', 'hidden', 'subagent', '포크된', 'Compacted', 'old_text']) assert.equal((await f.tool('agent_history_search', { query: absent })).sessions.length, 0, absent);

  const read = await f.tool('agent_history_read', { id: found.sessions[0].id });
  assert.deepEqual(read.messages.map((item: { role: string; text: string }) => [item.role, item.text]), [
    ['user', '특허 수집 돌려봐'],
    ['tool', 'bash: col-paper patents run — Running patent collection'],
    ['tool', 'read: out/log.txt\nedit: src/a.ts'],
    ['tool', 'read: out/log.txt'],
    ['assistant', '수집 끝났어'],
    ['summary', '## Goal\n1. (Current) 특허 수집 최적화'],
  ]);
  assert.equal(read.total, 6);
});

test('a turned-on source opens its home folder read-only: instructions, skills and history databases, never credentials or caches', async t => {
  const f = await fixture(t);
  const home = f.claude;
  await mkdir(path.join(home, 'skills', 'col-patent'), { recursive: true });
  await mkdir(path.join(home, 'cache'), { recursive: true });
  await mkdir(path.join(home, 'projects', '-dev-x'), { recursive: true });
  await writeFile(path.join(home, 'CLAUDE.md'), '# 규칙\nPlaywright 쓰지 마.\n특허 수집은 ego 브라우저로.\n');
  await writeFile(path.join(home, 'skills', 'col-patent', 'SKILL.md'), '---\nname: col-patent\n---\n특허 수집 절차\n');
  await writeFile(path.join(home, '.credentials.json'), '{"accessToken":"sk-ant-0123456789abcdefghij"}');
  await writeFile(path.join(home, 'settings.json'), '{"env":{"API_KEY":"plain-value-123"},"model":"opus","note":"ghp_0123456789abcdefghijklmn"}');
  await writeFile(path.join(home, 'cache', 'blob.txt'), '특허 cached');
  await writeFile(path.join(home, 'projects', '-dev-x', 's.jsonl'), claudeUser('특허 transcript', '2026-10-01T00:00:00Z'));
  const big = `${'가'.repeat(15_000)}\na${'나'.repeat(25_000)}\n끝\n`;
  await writeFile(path.join(home, 'big.md'), big);
  const outside = await mkdtemp(path.join(tmpdir(), 'my-bot-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'id.txt'), 'outside');
  await symlink(outside, path.join(home, 'linked'));
  const { DatabaseSync } = await import('node:sqlite');
  const history = new DatabaseSync(path.join(home, 'history.db'));
  history.exec("CREATE TABLE history(id INTEGER PRIMARY KEY, prompt TEXT, cwd TEXT); CREATE VIRTUAL TABLE history_fts USING fts5(prompt); INSERT INTO history(prompt, cwd) VALUES ('첫 요청', '/a'), ('둘째 요청', '/b');");
  history.close();
  const agent = new DatabaseSync(path.join(home, 'agent.db'));
  agent.exec("CREATE TABLE auth_credentials(k TEXT); CREATE TABLE settings(k TEXT);");
  agent.close();

  // On by default; turned off, its home folder closes with it.
  assert.equal(f.context.tools.get('agent_history_home_list')!.available!('bot'), true);
  for (const source of ['claude', 'claude-desktop', 'codex', 'gjc', 'omp']) await f.json(`/api/history/sources/${source}`, 'PUT', { enabled: false });
  assert.equal(f.context.tools.get('agent_history_home_list')!.available!('bot'), false);
  await f.json('/api/history/sources/claude', 'PUT', { enabled: true });
  assert.equal(f.context.tools.get('agent_history_home_list')!.available!('bot'), true);

  const top = await f.tool('agent_history_home_list', { source: 'claude' });
  assert.deepEqual(top.entries.map((entry: { name: string; type: string }) => [entry.name, entry.type]), [
    ['projects', 'dir'], ['skills', 'dir'], ['agent.db', 'database'], ['big.md', 'file'], ['CLAUDE.md', 'file'], ['history.db', 'database'], ['settings.json', 'file'],
  ]);
  assert.equal(top.hidden, 3, '.credentials.json, cache and a link leaving the home');
  assert.match((await f.tool('agent_history_home_read', { source: 'claude', path: 'CLAUDE.md' })).text, /Playwright 쓰지 마/);
  const settings = (await f.tool('agent_history_home_read', { source: 'claude', path: 'settings.json' })).text;
  assert.match(settings, /"model":"opus"/);
  assert.doesNotMatch(settings, /plain-value-123|ghp_0123/);

  for (const blocked of ['.credentials.json', 'cache/blob.txt', 'linked/id.txt', '../outside']) await assert.rejects(f.tool('agent_history_home_read', { source: 'claude', path: blocked }), /비밀|캐시|허용|inside/, blocked);
  await assert.rejects(f.tool('agent_history_home_read', { source: 'claude', path: 'agent.db' }), /인증 정보/);
  await assert.rejects(f.tool('agent_history_home_list', { source: 'codex' }), /turned-on/);

  const tables = await f.tool('agent_history_home_read', { source: 'claude', path: 'history.db' });
  assert.deepEqual(tables.tables, [{ name: 'history' }]);
  const rows = await f.tool('agent_history_home_read', { source: 'claude', path: 'history.db', table: 'history', limit: 1 });
  assert.deepEqual([rows.rows, rows.nextOffset, rows.total], [[{ id: 2, prompt: '둘째 요청', cwd: '/b' }], 1, 2]);

  // Pages end on a line when one fits, otherwise on a character boundary: multi-byte text never splits.
  const pages: string[] = [];
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const page = await f.tool('agent_history_home_read', { source: 'claude', path: 'big.md', offset });
    pages.push(page.text); offset = page.nextOffset;
  }
  assert.equal(pages[0], `${'가'.repeat(15_000)}\n`);
  assert.equal(pages[1], `a${'나'.repeat(19_999)}`, '60 000 bytes cut one byte into a character');
  assert.equal(pages.join(''), big);

  await writeFile(path.join(home, 'skills', 'col-patent', '.gjc-receipt-zzz9'), '');
  assert.equal((await f.tool('agent_history_home_search', { query: 'zzz9' })).matches.length, 0, 'GJC write receipts are noise');
  const found = await f.tool('agent_history_home_search', { query: '특허 수집' });
  assert.deepEqual(found.matches.map((match: { path: string; line: number }) => [match.path, match.line]).sort(), [['CLAUDE.md', 3], [path.join('skills', 'col-patent', 'SKILL.md'), 4]]);
  assert.equal((await f.tool('agent_history_home_search', { query: 'transcript' })).matches.length, 0, 'transcripts are left to agent_history_search');
});

test('Claude Desktop Cowork tasks index from local-agent-mode-sessions with their task titles, without opening the app folder', async t => {
  assert.equal(claudeDesktopDir('darwin', {}, '/Users/kim'), path.join('/Users/kim', 'Library', 'Application Support', 'Claude'));
  assert.equal(claudeDesktopDir('win32', { APPDATA: 'C:\\Users\\kim\\AppData\\Roaming' }, 'C:\\Users\\kim'), path.join('C:\\Users\\kim\\AppData\\Roaming', 'Claude'));
  const f = await fixture(t);
  const task = path.join(f.desktop, 'local-agent-mode-sessions', 'account', 'org', 'local_t1');
  const project = path.join(task, '.claude', 'projects', '-sessions-brave-volta');
  await mkdir(path.join(project, 's-1', 'subagents'), { recursive: true });
  await writeFile(path.join(project, 's-1.jsonl'), claudeUser('수요조사서 검토해줘', '2026-03-04T01:01:00Z', { cwd: '/sessions/brave-volta' }) + claudeAssistant('검토 의견을 정리했습니다.', '2026-03-04T01:02:00Z') + line({ type: 'ai-title', aiTitle: 'AI title' }));
  await writeFile(path.join(project, 's-1', 'subagents', 'agent-1.jsonl'), claudeUser('하위 작업', '2026-03-04T01:01:30Z'));
  await writeFile(path.join(task, 'audit.jsonl'), line({ type: 'user', session_id: 'x', message: { role: 'user', content: '수요조사서 검토해줘' } }));
  await writeFile(`${task}.json`, JSON.stringify({ sessionId: 'local_t1', title: '법무 수요조사서 검토', cliSessionId: 's-1' }));

  const enabled = await f.json<{ sources: HistorySourceStatus[] }>('/api/history/sources/claude-desktop', 'PUT', { enabled: true });
  const status = enabled.sources.find(source => source.id === 'claude-desktop')!;
  assert.deepEqual([status.sessions, status.home, status.imported], [1, '', false]);
  const found = await f.tool('agent_history_search', { query: '수요조사서' });
  assert.deepEqual(found.sessions.map((session: HistorySessionSummary) => [session.source, session.title, session.messageCount]), [['claude-desktop', '법무 수요조사서 검토', 3]]);
  // The app folder holds cookies and caches: it is never a browsable harness home.
  await assert.rejects(f.tool('agent_history_home_list', { source: 'claude-desktop' }), /turned-on sources/);
});

test('claude.ai data export imports chats and projects, re-imports replace, and turning it off erases them', async t => {
  const conversations = [{
    uuid: 'chat-1', name: '과총 보고서 초안', created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-02T00:00:00Z', chat_messages: [
      { uuid: 'm1', sender: 'human', text: '과총 보고서 초안 써줘', content: [{ type: 'text', text: '과총 보고서 초안 써줘' }], attachments: [{ file_name: '양식.hwp', extracted_content: '양식 본문' }], files: [{ file_name: 'logo.png' }], created_at: '2026-05-01T00:00:00Z' },
      { uuid: 'm2', sender: 'assistant', text: '', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: '초안입니다.' }, { type: 'tool_use', name: 'web_search', input: { query: '과총 정책' } }], created_at: '2026-05-01T00:01:00Z' },
    ],
  }];
  const projects = [{ uuid: 'p-1', name: '정책팀', description: '정책 보고서', prompt_template: 'KIST 서식으로 쓴다', created_at: '2026-04-01T00:00:00Z', docs: [{ filename: '서식.md', content: '개조식' }] }];
  const sessions = parseClaudeExport(zipSync({ 'data/conversations.json': strToU8(JSON.stringify(conversations)), 'data/projects.json': strToU8(JSON.stringify(projects)), 'data/users.json': strToU8('[]') }));
  assert.deepEqual(sessions.map(session => [session.nativeId, session.title, session.messages.map(message => [message.role, message.text])]), [
    ['chat-1', '과총 보고서 초안', [['user', '과총 보고서 초안 써줘\n\n[첨부: 양식.hwp]\n양식 본문\n\n[파일: logo.png]'], ['assistant', '초안입니다.'], ['tool', 'web_search: 과총 정책']]],
    ['project:p-1', '프로젝트: 정책팀', [['summary', '정책 보고서\n\n[프로젝트 지침]\nKIST 서식으로 쓴다'], ['summary', '[문서: 서식.md]\n개조식']]],
  ]);
  assert.throws(() => parseClaudeExport(strToU8('{"not":"a list"}')), /형식이 아닙니다/);
  assert.throws(() => parseClaudeExport(zipSync({ 'other.txt': strToU8('x') })), /conversations.json이 없습니다/);

  const f = await fixture(t);
  const post = (body: Uint8Array) => f.raw('/api/history/import/claude-web', body);
  const imported = await post(strToU8(JSON.stringify(conversations)));
  assert.equal(imported.imported, 1);
  const web = imported.sources.find((source: HistorySourceStatus) => source.id === 'claude-web');
  assert.deepEqual([web.enabled, web.imported, web.sessions, web.root, web.home], [true, true, 1, '', '']);
  await f.json('/api/history/sync', 'POST');
  const found = await f.tool('agent_history_search', { query: '과총' });
  assert.deepEqual(found.sessions.map((session: HistorySessionSummary) => [session.source, session.title, session.messageCount, session.missing]), [['claude-web', '과총 보고서 초안', 3, false]]);
  // Importing the same chat again replaces it instead of duplicating messages.
  await post(strToU8(JSON.stringify(conversations)));
  assert.equal((await f.tool('agent_history_read', { id: found.sessions[0].id })).messages.length, 3);
  await f.json('/api/history/sources/claude-web', 'PUT', { enabled: false });
  assert.equal((await f.tool('agent_history_search', { query: '과총' }).catch(() => ({ sessions: [] }))).sessions.length, 0);
  assert.equal(Number((f.context.store.db.prepare('SELECT COUNT(*) AS n FROM feature_history_messages').get() as { n: number }).n), 0);
});

test('claude.ai projects read from the live API name their documents (file_name) like the export does (filename)', () => {
  const [project] = parseClaudeExport(strToU8(JSON.stringify([{ uuid: 'p-2', name: '포트폴리오', created_at: '2026-04-01T00:00:00Z', docs: [{ file_name: '스튜디오.md', content: '글 모음' }] }])));
  assert.deepEqual(project.messages.map(message => message.text), ['[문서: 스튜디오.md]\n글 모음']);
});

test('search ranks sessions about the words above newer ones that only mention them', async t => {
  const f = await fixture(t);
  const chat = (uuid: string, name: string, updated: string, texts: string[]) => ({
    uuid, name, created_at: updated, updated_at: updated,
    chat_messages: texts.map((text, index) => ({ uuid: `${uuid}-${index}`, sender: index % 2 ? 'assistant' : 'human', text, content: [{ type: 'text', text }], created_at: updated })),
  });
  await f.raw('/api/history/import/claude-web', strToU8(JSON.stringify([
    chat('about', '가구 재배치 견적', '2026-05-01T00:00:00Z', ['가구 재배치 견적 문의', '견적 정리했습니다']),
    chat('mention', '개발 작업 로그', '2026-06-01T00:00:00Z', ['코드 정리', '테스트 추가', '예시: 가구 견적 같은 단어도 검색됨']),
  ])));
  const found = await f.json<{ sessions: HistorySessionSummary[] }>(`/api/history/sessions?q=${encodeURIComponent('가구 견적')}`);
  assert.deepEqual(found.sessions.map(session => session.title), ['가구 재배치 견적', '개발 작업 로그']);
  const recent = await f.json<{ sessions: HistorySessionSummary[] }>('/api/history/sessions');
  assert.deepEqual(recent.sessions.map(session => session.title), ['개발 작업 로그', '가구 재배치 견적'], 'without words the list stays newest first');
  const paged = await f.json<{ sessions: HistorySessionSummary[]; hasMore: boolean }>(`/api/history/sessions?q=${encodeURIComponent('견적')}&limit=1&offset=1`);
  assert.deepEqual([paged.sessions.map(session => session.title), paged.hasMore], [['개발 작업 로그'], false]);
});

test('search finds message text by a two-character Korean term and by longer pieces, pages through matches and follows deletions', async t => {
  const f = await fixture(t);
  const project = path.join(f.claude, 'projects', '-Users-kim-dev-shop');
  await mkdir(project, { recursive: true });
  const names = ['a', 'b', 'c'];
  for (const [index, name] of names.entries()) {
    await writeFile(path.join(project, `${name}.jsonl`), claudeUser(`견적서 ${name}`, `2026-10-0${index + 1}T01:00:00Z`, { sessionId: name })
      + claudeAssistant(index === 1 ? '배송비 계산 완료' : '운임 계산 완료', `2026-10-0${index + 1}T01:01:00Z`));
  }
  const search = async (query: string, extra = '') => (await f.json<{ sessions: HistorySessionSummary[]; hasMore: boolean }>(`/api/history/sessions?q=${encodeURIComponent(query)}${extra}`));
  const user = (name: string) => `견적서 ${name}`;

  // Two characters cannot use the trigram index; they still match inside messages.
  assert.deepEqual((await search('운임')).sessions.map(session => session.title), [user('c'), user('a')]);
  assert.deepEqual((await search('배송비')).sessions.map(session => session.title), [user('b')], 'three characters match through the index');
  assert.deepEqual((await search('송비')).sessions.map(session => session.title), [user('b')]);
  assert.deepEqual((await search('견적서 완료')).sessions.length, 3, 'a short and a long word together');
  assert.deepEqual((await search('견적서 배송비')).sessions.map(session => session.title), [user('b')]);

  // Pages cover every match once, newest first when the words weigh the same.
  const first = await search('계산', '&limit=2');
  const second = await search('계산', '&limit=2&offset=2');
  assert.deepEqual([first.sessions.length, first.hasMore, second.sessions.length, second.hasMore], [2, true, 1, false]);
  assert.deepEqual([...first.sessions, ...second.sessions].map(session => session.title), [user('c'), user('b'), user('a')]);
  const longFirst = await search('계산 완료', '&limit=1');
  assert.deepEqual([longFirst.sessions.length, longFirst.hasMore], [1, true]);

  // Rewritten and removed messages leave the index with them.
  await writeFile(path.join(project, 'b.jsonl'), claudeUser('견적서 b', '2026-10-02T01:00:00Z', { sessionId: 'b' }) + claudeAssistant('택배 계산 완료', '2026-10-02T01:01:00Z'));
  await f.json('/api/history/sync', 'POST');
  assert.equal((await search('배송비')).sessions.length, 0);
  assert.equal((await search('택배')).sessions.length, 1);
  await f.json('/api/history/sources/claude', 'PUT', { enabled: false });
  const indexed = f.context.store.db.prepare("SELECT COUNT(*) AS n FROM feature_history_messages_fts WHERE feature_history_messages_fts MATCH '\"계산 완료\"'").get() as { n: number };
  assert.equal(Number(indexed.n), 0);
});

test('a source that was never toggled records when it synced and why it failed', async t => {
  const f = await fixture(t);
  const project = path.join(f.claude, 'projects', '-Users-kim-dev-shop');
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, 'a.jsonl'), claudeUser('견적서', '2026-10-01T01:00:00Z'));
  const claude = async () => (await f.json<{ sources: HistorySourceStatus[] }>('/api/history/sources')).sources.find(source => source.id === 'claude')!;
  assert.equal((await claude()).syncedAt, undefined);
  await f.json('/api/history/sync', 'POST');
  const synced = await claude();
  assert.ok(synced.syncedAt);
  assert.equal(synced.enabled, true);
  assert.equal(synced.error, undefined);

  await rm(path.join(f.claude, 'projects'), { recursive: true });
  await writeFile(path.join(f.claude, 'projects'), 'not a folder');
  await f.json('/api/history/sync', 'POST');
  const failed = await claude();
  assert.equal(failed.enabled, true);
  assert.ok(failed.error);
});

test('claude desktop reads only the transcripts at the Cowork depth and titles those it indexed', async t => {
  const f = await fixture(t);
  const task = path.join(f.desktop, 'local-agent-mode-sessions', 'acct', 'org', 'local_1');
  const transcripts = path.join(task, '.claude', 'projects', '-sessions-x');
  await mkdir(transcripts, { recursive: true });
  await mkdir(path.join(task, '.claude', 'projects', '-sessions-x', 'sub', 'subagents'), { recursive: true });
  await mkdir(path.join(f.desktop, 'local-agent-mode-sessions', 'acct', 'org', 'other', '.claude', 'projects', 'p'), { recursive: true });
  await writeFile(path.join(transcripts, 'main.jsonl'), claudeUser('견적서 작성', '2026-10-01T01:00:00Z'));
  await writeFile(path.join(transcripts, 'sub', 'subagents', 'deep.jsonl'), claudeUser('깊은 파일', '2026-10-01T01:00:00Z'));
  await writeFile(path.join(task, 'audit.jsonl'), claudeUser('감사 기록', '2026-10-01T01:00:00Z'));
  await writeFile(path.join(f.desktop, 'local-agent-mode-sessions', 'acct', 'org', 'other', '.claude', 'projects', 'p', 'x.jsonl'), claudeUser('다른 폴더', '2026-10-01T01:00:00Z'));
  await writeFile(`${task}.json`, JSON.stringify({ title: '견적 작업' }));
  await f.json('/api/history/sync', 'POST');
  const all = await f.json<{ sessions: HistorySessionSummary[] }>('/api/history/sessions?source=claude-desktop');
  assert.deepEqual(all.sessions.map(session => session.title), ['견적 작업']);
});

test('credentials in imported history are masked when stored, in the search index, and once in rows stored before masking', async t => {
  const f = await fixture(t);
  const project = path.join(f.claude, 'projects', '-Users-kim-dev-shop');
  await mkdir(project, { recursive: true });
  const key = `sk-ant-api03-${'A'.repeat(40)}`;
  await writeFile(path.join(project, 'c-1.jsonl'), claudeUser(`이 키 써: ${key} 그리고 password=hunter2hunter2`, '2026-10-01T01:00:00Z') + claudeAssistant('설정했습니다.', '2026-10-01T01:01:00Z'));
  const [session] = (await f.json<{ sessions: HistorySessionSummary[] }>('/api/history/sessions')).sessions;
  const detail = await f.json<HistorySessionDetail>(`/api/history/sessions/${session.id}`);
  const stored = detail.messages.map(message => message.text).join('\n');
  assert.ok(!stored.includes(key) && !stored.includes('hunter2'), stored);
  assert.match(stored, /\[REDACTED\]/);
  assert.equal((await f.json<{ sessions: unknown[] }>(`/api/history/sessions?q=${encodeURIComponent('hunter2')}`)).sessions.length, 0, 'the index holds the masked text');
  const read = await f.tool('agent_history_read', { id: session.id });
  assert.ok(!JSON.stringify(read).includes(key), 'the bot never reads the key');

  // A row written before masking existed is masked on the next start, together with its index entry.
  const { db } = f.context.store;
  db.prepare('UPDATE feature_history_messages SET text=? WHERE session_key=? AND seq=0').run(`old token: ghp_${'b'.repeat(36)}`, session.id);
  db.prepare('UPDATE feature_history_sessions SET redacted=0 WHERE key=?').run(session.id);
  const again = installAgentHistory(f.context, { roots: { claude: f.claude, 'claude-desktop': f.desktop, codex: f.codex, gjc: f.gjc, omp: f.omp } });
  t.after(() => again.close());
  const row = db.prepare('SELECT text FROM feature_history_messages WHERE session_key=? AND seq=0').get(session.id) as { text: string };
  assert.equal(row.text, 'old token: [REDACTED]');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM feature_history_messages_fts WHERE text MATCH 'bbbbbbbb'").get() as { n: number }).n, 0);

  // Version 1 masked only the scheme word of a key's value; the next start masks the credential left after it.
  db.prepare('UPDATE feature_history_messages SET text=? WHERE session_key=? AND seq=0').run('curl -H "Authorization: [REDACTED] opaqueCredential1234567"\ntoken: [REDACTED] secondCredential99 and password=[REDACTED] and more', session.id);
  db.prepare('UPDATE feature_history_sessions SET redacted=1 WHERE key=?').run(session.id);
  const third = installAgentHistory(f.context, { roots: { claude: f.claude, 'claude-desktop': f.desktop, codex: f.codex, gjc: f.gjc, omp: f.omp } });
  t.after(() => third.close());
  assert.equal((db.prepare('SELECT text FROM feature_history_messages WHERE session_key=? AND seq=0').get(session.id) as { text: string }).text, 'curl -H "Authorization: [REDACTED]"\ntoken: [REDACTED] and password=[REDACTED] and more', 'every key loses the credential after its scheme word; plain words after a mask stay');
  assert.equal((db.prepare('SELECT redacted FROM feature_history_sessions WHERE key=?').get(session.id) as { redacted: number }).redacted, 3);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM feature_history_messages_fts WHERE text MATCH 'opaqueCredential OR secondCredential99'").get() as { n: number }).n, 0);
});

/** The store's database with every `exec` seen by `onExec`, which may throw to fail that statement. */
function watchedContext(context: FeatureContext, onExec: (sql: string) => void): FeatureContext {
  const { db } = context.store;
  const watched = new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown;
      if (property === 'exec') return (sql: string) => { onExec(sql); return target.exec(sql); };
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...context, store: Object.create(context.store, { db: { value: watched } }) as FeatureContext['store'] };
}

const searchCount = (context: FeatureContext, term: string) => Number((context.store.db.prepare('SELECT COUNT(*) AS n FROM feature_history_messages_fts WHERE text MATCH ?').get(`"${term}"`) as { n: number }).n);

/** A database that has history rows but no search index yet (what a database from before the index looks like). */
function withoutIndex(context: FeatureContext) {
  const { db } = context.store;
  db.exec('DROP TRIGGER feature_history_messages_ai; DROP TRIGGER feature_history_messages_ad; DROP TRIGGER feature_history_messages_au; DROP TABLE feature_history_messages_fts');
  db.prepare("INSERT INTO feature_history_sessions(key, source, path, redacted) VALUES ('s1', 'claude', '/x', 3)").run();
  db.prepare("INSERT INTO feature_history_messages(session_key, seq, role, text, at) VALUES ('s1', 0, 'user', '지난주 결제 모듈 수정', ''), ('s1', 1, 'assistant', '환불 정책 확인', '')").run();
}

test('the search index is created and first filled in one transaction, so a failed first fill is redone on the next start', async t => {
  const f = await fixture(t);
  withoutIndex(f.context);
  const roots = { claude: f.claude, 'claude-desktop': f.desktop, codex: f.codex, gjc: f.gjc, omp: f.omp };
  assert.throws(() => installAgentHistory(watchedContext(f.context, sql => { if (sql.includes("'rebuild'")) throw new Error('disk full'); }), { roots }), /disk full/);
  assert.equal(f.context.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='feature_history_messages_fts'").get(), undefined, 'the half-made index was rolled back');
  const again = installAgentHistory(f.context, { roots });
  t.after(() => again.close());
  assert.equal(searchCount(f.context, '결제 모듈'), 1);
  assert.equal(searchCount(f.context, '환불 정책'), 1);
});

test('an index that exists but is empty or short of rows is rebuilt once; a complete index is left alone', async t => {
  const f = await fixture(t);
  withoutIndex(f.context);
  const roots = { claude: f.claude, 'claude-desktop': f.desktop, codex: f.codex, gjc: f.gjc, omp: f.omp };
  const first = installAgentHistory(f.context, { roots });
  t.after(() => first.close());
  assert.equal(searchCount(f.context, '결제 모듈'), 1);
  // The shape a failed first fill left behind: the index table exists and holds nothing.
  f.context.store.db.exec("INSERT INTO feature_history_messages_fts(feature_history_messages_fts) VALUES ('delete-all')");
  assert.equal(searchCount(f.context, '결제 모듈'), 0);
  const rebuilds: string[] = [];
  const repaired = installAgentHistory(watchedContext(f.context, sql => { if (sql.includes("'rebuild'")) rebuilds.push(sql); }), { roots });
  t.after(() => repaired.close());
  assert.equal(rebuilds.length, 1);
  assert.equal(searchCount(f.context, '결제 모듈'), 1);
  assert.equal(searchCount(f.context, '환불 정책'), 1);
  const healthy = installAgentHistory(watchedContext(f.context, sql => { if (sql.includes("'rebuild'")) rebuilds.push(sql); }), { roots });
  t.after(() => healthy.close());
  assert.equal(rebuilds.length, 1, 'a complete index is not rebuilt again');
});

test('masking version 3 masks what version 2 left, only in rows that hold a clue, and the index follows', async t => {
  const f = await fixture(t);
  const { db } = f.context.store;
  const roots = { claude: f.claude, 'claude-desktop': f.desktop, codex: f.codex, gjc: f.gjc, omp: f.omp };
  // Texts as version 2 stored them: the first word of a missed value is masked, the rest of it is left.
  const rows: [string, string[]][] = [
    ['Authorization: [REDACTED] "quotedOpaque valueTwo"', ['quotedOpaque', 'valueTwo']],
    ['Authorization: [REDACTED] TlRMTVNTUAABAAAAB4IIAAAA', ['TlRMTVNTUAABAAAAB4IIAAAA']],
    ['Authorization: Digest [REDACTED]"kim", nonce="NONCE123abc", response="RESP456def"', ['NONCE123abc', 'RESP456def']],
    ['Authorization: Digest [REDACTED], realm="r", nonce="NONCE999xyz", response="RESP888uvw"', ['NONCE999xyz', 'RESP888uvw']],
    ['Authorization: [REDACTED] Credential=AKIAEXAMPLEID/20240101/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=SIG0123abcdef456789', ['AKIAEXAMPLEID', 'SIG0123abcdef456789']],
    ['Authorization: [REDACTED] YIIBase64Ticket0123456789==', ['YIIBase64Ticket0123456789']],
    ['config password="[REDACTED] twoWordsLeft"', ['twoWordsLeft']],
    ['token: [REDACTED] "wordsAfter mask" done', ['wordsAfter']],
    ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sigsigsig1 end', ['sigsigsig1']],
    ['sent Bearer "quotedKeyless value789"', ['quotedKeyless']],
  ];
  const untouched = 'note: password=hunterPlain1 stays because no clue selects this row';
  db.prepare("INSERT INTO feature_history_sessions(key, source, path, title, first_prompt, redacted) VALUES ('v2', 'claude', '/x', 'Authorization: [REDACTED] TlRMtitleSecret1234', 'plain', 2)").run();
  const insert = db.prepare("INSERT INTO feature_history_messages(session_key, seq, role, text, at) VALUES ('v2', ?, 'user', ?, '')");
  rows.forEach(([text], index) => insert.run(index, text));
  insert.run(rows.length, untouched);
  db.exec('CREATE TABLE updates(id INTEGER); CREATE TRIGGER count_updates AFTER UPDATE OF text ON feature_history_messages BEGIN INSERT INTO updates VALUES (new.rowid); END');
  const again = installAgentHistory(f.context, { roots });
  t.after(() => again.close());
  const texts = (db.prepare("SELECT text FROM feature_history_messages WHERE session_key='v2' ORDER BY seq").all() as { text: string }[]).map(row => row.text);
  rows.forEach(([, secrets], index) => {
    for (const secret of secrets) {
      assert.ok(!texts[index]!.includes(secret), `${secret} remains in: ${texts[index]}`);
      assert.equal(searchCount(f.context, secret.length >= 3 ? secret : 'zzz'), 0, `${secret} is still in the index`);
    }
    assert.match(texts[index]!, /\[REDACTED\]/);
  });
  assert.equal(texts[rows.length], untouched, 'a row without a clue is not read again');
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM updates').get() as { n: number }).n), rows.length, 'only the rows with a clue were written');
  const session = db.prepare("SELECT title, redacted FROM feature_history_sessions WHERE key='v2'").get() as { title: string; redacted: number };
  assert.equal(session.redacted, 3);
  assert.ok(!session.title.includes('titleSecret1234'), session.title);
  // Another start finds nothing left to do.
  db.exec('DELETE FROM updates');
  const third = installAgentHistory(f.context, { roots });
  t.after(() => third.close());
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM updates').get() as { n: number }).n), 0);
});

test('masking version 3 masks the rest of a value that version 2 left inside an unterminated opening quote', async t => {
  const f = await fixture(t);
  const { db } = f.context.store;
  const roots = { claude: f.claude, 'claude-desktop': f.desktop, codex: f.codex, gjc: f.gjc, omp: f.omp };
  const rows: [string, string[]][] = [
    ['password="[REDACTED] def12345', ['def12345']],
    ['api_key="[REDACTED] longersecret tail', ['longersecret', 'tail']],
    ["token='[REDACTED] defghijklm", ['defghijklm']],
    ['password="[REDACTED] first second" kept', ['first', 'second']],
    ['password="[REDACTED]\'s secret12345', ['secret12345']],
    ['password=\'[REDACTED] "hi" secret99', ['secret99']],
  ];
  db.prepare("INSERT INTO feature_history_sessions(key, source, path, title, first_prompt, redacted) VALUES ('open', 'claude', '/x', 'plain', 'plain', 2)").run();
  const insert = db.prepare("INSERT INTO feature_history_messages(session_key, seq, role, text, at) VALUES ('open', ?, 'user', ?, '')");
  rows.forEach(([text], index) => insert.run(index, text));
  const again = installAgentHistory(f.context, { roots });
  t.after(() => again.close());
  const texts = (db.prepare("SELECT text FROM feature_history_messages WHERE session_key='open' ORDER BY seq").all() as { text: string }[]).map(row => row.text);
  rows.forEach(([, secrets], index) => {
    for (const secret of secrets) assert.ok(!texts[index]!.includes(secret), `${secret} remains in: ${texts[index]}`);
    assert.match(texts[index]!, /\[REDACTED\]/);
  });
  assert.match(texts[3]!, / kept$/, 'text after the closing quote is kept');
});

test('masking version 3 keeps an ordinary word after a mask version 2 already wrote correctly', async t => {
  const f = await fixture(t);
  const { db } = f.context.store;
  const roots = { claude: f.claude, 'claude-desktop': f.desktop, codex: f.codex, gjc: f.gjc, omp: f.omp };
  const correct = ['sent Bearer [REDACTED] continues here', 'token: [REDACTED] afterwards', 'Authorization: [REDACTED] remainingWords', 'password=[REDACTED] somethingElse "quoted"'];
  db.prepare("INSERT INTO feature_history_sessions(key, source, path, title, first_prompt, redacted) VALUES ('v2ok', 'claude', '/x', 'token: [REDACTED] titleWordKept', 'plain', 2)").run();
  const insert = db.prepare("INSERT INTO feature_history_messages(session_key, seq, role, text, at) VALUES ('v2ok', ?, 'user', ?, '')");
  correct.forEach((text, index) => insert.run(index, text));
  const again = installAgentHistory(f.context, { roots });
  t.after(() => again.close());
  const texts = (db.prepare("SELECT text FROM feature_history_messages WHERE session_key='v2ok' ORDER BY seq").all() as { text: string }[]).map(row => row.text);
  assert.deepEqual(texts, correct);
  const session = db.prepare("SELECT title, redacted FROM feature_history_sessions WHERE key='v2ok'").get() as { title: string; redacted: number };
  assert.equal(session.title, 'token: [REDACTED] titleWordKept');
  assert.equal(session.redacted, 3);
});
