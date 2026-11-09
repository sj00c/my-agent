import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AuthError, AuthManager, type CodexAccess } from './auth.js';
import type { FeatureContext } from './feature-context.js';
import { hostCodexModel, installWebSearch, runWebSearch, webSearchInput, type WebSearchAuth, type WebSearchOptions } from './web-search.js';
import { parseHtmlResults, parseLiteResults } from './web-search/duckduckgo.js';
import { parseCodexStream } from './web-search/codex.js';

const CLAUDE_TOKEN = `sk-ant-oat01-${'SyntheticClaudeToken'.repeat(3)}`;
const jwt = (claims: Record<string, unknown>) => ['{"alg":"none"}', JSON.stringify(claims), 'synthetic-signature-value'].map(part => Buffer.from(part).toString('base64url')).join('.');
const CODEX_TOKEN = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-synthetic' }, nonce: 'codex-synthetic' });
const CODEX: CodexAccess = { accessToken: CODEX_TOKEN, accountId: 'acct-synthetic', secrets: [CODEX_TOKEN, 'synthetic-refresh-token-value'] };

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages?beta=true';
const CODEX_URL = 'https://chatgpt.com/backend-api/codex/responses';

const DDG_HTML = `<html><body>
<div class="result results_links"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs%3Fa%3D1%26b%3D2&amp;rut=x">Example <b>Docs</b> &amp; Guide</a>
<a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">Official &quot;docs&quot; for <b>example</b>.</a></div>
<div class="result"><a class="result__a" href="https://duckduckgo.com/y.js?ad_provider=bing">Sponsored</a><a class="result__snippet">ad</a></div>
<div class="result"><a class="result__a" href="https://second.example.org/page">Second&#39;s page</a><a class="result__snippet">Second snippet</a></div>
</body></html>`;
const DDG_LITE = `<table><tr><td><a rel="nofollow" href="https://lite.example.net/x" class='result-link'>Lite result</a></td></tr>
<tr><td class='result-snippet'>Lite <b>snippet</b></td></tr></table>`;

const fakeAuth = (options: { claude?: string; codex?: CodexAccess | Error } = {}): WebSearchAuth => ({
  async resolve() {
    if (!options.claude) throw new AuthError('Claude 구독 OAuth 연결이 필요합니다.', 503);
    return { provider: 'claude', token: options.claude, secrets: [options.claude], dispose: async () => {} };
  },
  codexAccess() {
    if (options.codex instanceof Error) throw options.codex;
    return options.codex;
  },
});

interface Recorded { url: string; init: RequestInit }
type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
function fakeFetch(handlers: Record<string, Handler>): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const key = Object.keys(handlers).find(prefix => url.startsWith(prefix));
    if (!key) throw new Error(`Unexpected request ${url}`);
    return handlers[key]!(url, init);
  };
  return { fetch: fetchImpl, calls };
}
const fail = (status: number, body = '{"error":{"message":"synthetic upstream failure"}}') => () => new Response(body, { status });
const ddgOk = () => new Response(DDG_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
/** Never settles until the request signal aborts (hard timeout or cancellation). */
const hang: Handler = (_url, init) => {
  const { promise, reject } = Promise.withResolvers<Response>();
  if (init.signal?.aborted) reject(init.signal.reason);
  init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  return promise;
};
const sse = (events: unknown[]) => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
const textOf = (result: { content: { type: string; text?: string }[] }) => result.content.map(part => part.text ?? '').join('\n');
const options = (fetchImpl: typeof fetch, extra: WebSearchOptions = {}): WebSearchOptions => ({ fetch: fetchImpl, hedgeDelayMs: 60_000, ...extra });
const hosts = (calls: Recorded[]) => calls.map(call => new URL(call.url).hostname);

test('chain order follows the calling bot provider, then the other native provider, then DuckDuckGo', async () => {
  for (const [bot, expected] of [['claude', ['api.anthropic.com', 'chatgpt.com', 'html.duckduckgo.com']], ['codex', ['chatgpt.com', 'api.anthropic.com', 'html.duckduckgo.com']]] as const) {
    const { fetch: fetchImpl, calls } = fakeFetch({ [ANTHROPIC_URL]: fail(500), [CODEX_URL]: fail(500), 'https://html.duckduckgo.com/': ddgOk });
    const result = await runWebSearch({ query: 'synthetic query' }, bot, fakeAuth({ claude: CLAUDE_TOKEN, codex: CODEX }), options(fetchImpl));
    assert.deepEqual(hosts(calls), expected, bot);
    const text = textOf(result);
    assert.equal(result.isError, undefined);
    assert.match(text, /Web search provider: DuckDuckGo/);
    assert.match(text, /Warning: Web search provider fallback: .*Anthropic API error \(500\): synthetic upstream failure/);
    assert.match(text, /Codex API error \(500\): synthetic upstream failure.*; using duckduckgo\./);
    assert.match(text, /UNTRUSTED external web data/);
  }
  // Providers without a connected login are left out silently; DuckDuckGo is the keyless terminal fallback.
  const { fetch: fetchImpl, calls } = fakeFetch({ 'https://html.duckduckgo.com/': ddgOk });
  const text = textOf(await runWebSearch({ query: 'q' }, 'claude', fakeAuth(), options(fetchImpl)));
  assert.deepEqual(hosts(calls), ['html.duckduckgo.com']);
  assert.doesNotMatch(text, /Warning/);
});

test('an expired ChatGPT login is skipped with the reason and the chain falls back', async () => {
  const { fetch: fetchImpl, calls } = fakeFetch({ [ANTHROPIC_URL]: fail(529), 'https://html.duckduckgo.com/': ddgOk });
  const expired = new AuthError('Codex ChatGPT 액세스 토큰이 만료되었습니다.', 503);
  const text = textOf(await runWebSearch({ query: 'q' }, 'codex', fakeAuth({ claude: CLAUDE_TOKEN, codex: expired }), options(fetchImpl)));
  assert.deepEqual(hosts(calls), ['api.anthropic.com', 'html.duckduckgo.com']);
  assert.match(text, /codex: skipped — Codex ChatGPT 액세스 토큰이 만료되었습니다/);
});

test('credentials never appear in output or errors, even when an upstream echoes them', async () => {
  const echo = (status: number) => () => new Response(JSON.stringify({ error: { message: `bad token ${CLAUDE_TOKEN} / ${CODEX_TOKEN} / synthetic-refresh-token-value` } }), { status });
  const { fetch: fetchImpl } = fakeFetch({ [ANTHROPIC_URL]: echo(400), [CODEX_URL]: echo(400), 'https://html.duckduckgo.com/': fail(500, `<p>${CLAUDE_TOKEN}</p>`), 'https://lite.duckduckgo.com/': fail(500) });
  const failed = await runWebSearch({ query: 'q' }, 'claude', fakeAuth({ claude: CLAUDE_TOKEN, codex: CODEX }), options(fetchImpl));
  assert.equal(failed.isError, true);
  const errorText = textOf(failed);
  assert.match(errorText, /All web search providers failed/);
  assert.match(errorText, /\[REDACTED\]/);
  for (const secret of [CLAUDE_TOKEN, CODEX_TOKEN, 'synthetic-refresh-token-value']) assert.equal(errorText.includes(secret), false);

  const leaky = () => Response.json({ id: 'msg', model: 'claude-haiku-4-5', content: [
    { type: 'web_search_tool_result', content: [{ type: 'web_search_result', title: 'T', url: 'https://example.com/a', page_age: null }] },
    { type: 'text', text: `Answer mentioning ${CLAUDE_TOKEN} and ${CODEX_TOKEN}` },
  ], usage: { server_tool_use: { web_search_requests: 1 } } });
  const ok = textOf(await runWebSearch({ query: 'q' }, 'claude', fakeAuth({ claude: CLAUDE_TOKEN, codex: CODEX }), options(fakeFetch({ [ANTHROPIC_URL]: leaky }).fetch)));
  assert.match(ok, /Answer mentioning \[REDACTED\] and \[REDACTED\]/);
  for (const secret of [CLAUDE_TOKEN, CODEX_TOKEN]) assert.equal(ok.includes(secret), false);
});

test('anthropic request carries the OAuth identity and web_search tool, and parses web_search_tool_result', async () => {
  const response = {
    id: 'msg_1', model: 'claude-haiku-4-5', usage: { input_tokens: 10, output_tokens: 20, server_tool_use: { web_search_requests: 1 } },
    content: [
      { type: 'server_tool_use', name: 'web_search', input: { query: 'node 24 release date' } },
      { type: 'web_search_tool_result', content: [
        { type: 'web_search_result', title: 'Node.js 24', url: 'https://nodejs.org/en/blog/release/v24.0.0', page_age: '2 days ago', encrypted_content: 'x' },
        { type: 'web_search_result', title: 'Second', url: 'https://example.com/second', page_age: null, encrypted_content: 'y' },
      ] },
      { type: 'text', text: 'Node.js 24 was released in May 2025.', citations: [{ type: 'web_search_result_location', url: 'https://nodejs.org/en/blog/release/v24.0.0', title: 'Node.js 24', cited_text: 'Node.js 24 is out', encrypted_index: 'z' }] },
    ],
  };
  const { fetch: fetchImpl, calls } = fakeFetch({ [ANTHROPIC_URL]: () => Response.json(response) });
  const text = textOf(await runWebSearch({ query: 'node 24 release date', limit: 1, recency: 'month', authoritative: true }, 'claude', fakeAuth({ claude: CLAUDE_TOKEN }), options(fetchImpl, { anthropicModel: 'claude-sonnet-test', location: { country: 'KR', timezone: 'Asia/Seoul' } })));
  assert.equal(calls.length, 1);
  const headers = new Headers(calls[0]!.init.headers);
  assert.equal(headers.get('authorization'), `Bearer ${CLAUDE_TOKEN}`);
  assert.equal(headers.get('x-api-key'), null);
  assert.equal(headers.get('anthropic-version'), '2023-06-01');
  assert.match(headers.get('anthropic-beta')!, /^claude-code-20250219,oauth-2025-04-20,.*web-search-2025-03-05$/);
  assert.match(headers.get('user-agent')!, /^claude-cli\/\d/);
  assert.equal(headers.get('x-app'), 'cli');
  const body = JSON.parse(String(calls[0]!.init.body));
  assert.equal(body.model, 'claude-sonnet-test');
  assert.deepEqual(body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 6, user_location: { type: 'approximate', country: 'KR', timezone: 'Asia/Seoul' } }]);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'node 24 release date' }]);
  assert.match(body.system[0].text, /^x-anthropic-billing-header: cc_version=/);
  assert.equal(body.system[1].text, "You are a Claude agent, built on Anthropic's Claude Agent SDK.");
  assert.match(body.system.at(-1).text, /Prefer sources published within the last month/);
  assert.match(body.system.at(-1).text, /<source-quality>[\s\S]*government[\s\S]*Avoid personal blogs/, 'authoritative adds the source-quality instruction');
  assert.deepEqual(body.system.at(-1).cache_control, { type: 'ephemeral' });
  assert.match(text, /Web search provider: Anthropic .* model claude-haiku-4-5/);
  assert.match(text, /Node\.js 24 was released in May 2025\./);
  assert.match(text, /\[1\] Node\.js 24 \(2d ago\) \[[^\]\n]+\]\n {4}https:\/\/nodejs\.org\/en\/blog\/release\/v24\.0\.0/);
  assert.doesNotMatch(text, /example\.com\/second/, 'limit slices sources');
  assert.match(text, /## Citations\n1 citation\n\[1\] Node\.js 24/);

  // Answering from stable knowledge without searching fails closed so the chain moves on.
  const ungrounded = fakeFetch({ [ANTHROPIC_URL]: () => Response.json({ id: 'm', model: 'm', content: [{ type: 'text', text: 'From memory.' }], usage: {} }), 'https://html.duckduckgo.com/': ddgOk });
  assert.match(textOf(await runWebSearch({ query: 'q' }, 'claude', fakeAuth({ claude: CLAUDE_TOKEN }), options(ungrounded.fetch))), /no grounded sources; using duckduckgo/);
});

test('an unknown preferred Claude model falls back to the default search model once', async () => {
  const models: string[] = [];
  const { fetch: fetchImpl } = fakeFetch({ [ANTHROPIC_URL]: (_url, init) => {
    const model = JSON.parse(String(init.body)).model as string; models.push(model);
    return model === 'claude-missing' ? new Response('{"error":{"message":"model not found"}}', { status: 404 })
      : Response.json({ id: 'm', model, content: [{ type: 'server_tool_use', id: 's', name: 'web_search', input: { query: 'q' } }, { type: 'web_search_tool_result', tool_use_id: 's', content: [{ type: 'web_search_result', url: 'https://example.com/a', title: 'A' }] }, { type: 'text', text: 'Answer.' }], usage: { server_tool_use: { web_search_requests: 1 } } });
  } });
  const text = textOf(await runWebSearch({ query: 'q' }, 'claude', fakeAuth({ claude: CLAUDE_TOKEN }), options(fetchImpl, { anthropicModel: 'claude-missing' })));
  assert.deepEqual(models, ['claude-missing', 'claude-haiku-4-5']);
  assert.match(text, /https:\/\/example\.com\/a/);
});

test('codex SSE parsing yields answer and url_citation sources; the account model goes first and unsupported models advance', async () => {
  const events = [
    { type: 'response.created', response: { id: 'r1' } },
    { type: 'response.output_text.delta', delta: 'Streamed ' },
    { type: 'response.output_text.delta', delta: 'answer' },
    { type: 'response.output_item.done', item: { type: 'message', content: [{ type: 'output_text', text: 'Final answer with sources.', annotations: [
      { type: 'url_citation', url: 'https://openai.com/a', title: 'A' },
      { type: 'url_citation', url: 'https://openai.com/a', title: 'A duplicate' },
      { type: 'url_citation', url: 'https://example.com/b' },
    ] }] } },
    { type: 'response.completed', response: { id: 'r1', model: 'gpt-5.4-2026' } },
  ];
  let modelCalls = 0;
  const { fetch: fetchImpl, calls } = fakeFetch({ [CODEX_URL]: () => ++modelCalls === 1
    ? new Response(JSON.stringify({ detail: "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account." }), { status: 400 })
    : sse(events) });
  const text = textOf(await runWebSearch({ query: 'q' }, 'codex', fakeAuth({ codex: CODEX }), options(fetchImpl, { codexModels: ['gpt-6-astra', 'gpt-5.5'], location: {} })));
  assert.deepEqual(calls.map(call => JSON.parse(String(call.init.body)).model), ['gpt-6-astra', 'gpt-5.5']);
  const headers = new Headers(calls[1]!.init.headers);
  assert.equal(headers.get('authorization'), `Bearer ${CODEX_TOKEN}`);
  assert.equal(headers.get('chatgpt-account-id'), 'acct-synthetic');
  const body = JSON.parse(String(calls[1]!.init.body));
  assert.deepEqual([body.stream, body.store, body.tools, body.tool_choice], [true, false, [{ type: 'web_search', search_context_size: 'high' }], { type: 'web_search' }]);
  assert.doesNotMatch(body.instructions, /source-quality/, 'authoritative is opt-in');
  assert.match(text, /Web search provider: OpenAI .* model gpt-5\.4-2026/);
  assert.match(text, /Final answer with sources\.\n\n## Sources\n2 sources\n\[1\] A \[[^\]\n]+\]\n {4}https:\/\/openai\.com\/a\n\[2\] https:\/\/example\.com\/b \[/);
  assert.equal(text.includes(CODEX_TOKEN), false);

  // Streamed deltas are the answer when no final message arrives; inline links become sources.
  const parsed = await parseCodexStream(sse([{ type: 'response.output_text.delta', delta: 'See [Docs](https://docs.example.com/x).' }]).body!, 'gpt-5.5');
  assert.deepEqual(parsed, { answer: 'See [Docs](https://docs.example.com/x).', sources: [{ title: 'Docs', url: 'https://docs.example.com/x' }], model: 'gpt-5.5' });
  await assert.rejects(parseCodexStream(sse([{ type: 'response.failed', response: { error: { message: 'boom' } } }]).body!, 'gpt-5.5'), /Codex request failed: boom/);
});

test('host Codex config model is read from the top level only', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'my-bot-codex-config-'));
  try {
    const file = path.join(dir, 'config.toml');
    await writeFile(file, 'model = "gpt-6-astra"\n[profiles.fast]\nmodel = "other"\n');
    assert.equal(hostCodexModel(file), 'gpt-6-astra');
    await writeFile(file, '[profiles.fast]\nmodel = "other"\n');
    assert.equal(hostCodexModel(file), undefined);
    assert.equal(hostCodexModel(path.join(dir, 'missing.toml')), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('DuckDuckGo HTML and lite fixtures parse to real destinations without ads', async () => {
  assert.deepEqual(parseHtmlResults(DDG_HTML), [
    { title: 'Example Docs & Guide', url: 'https://example.com/docs?a=1&b=2', snippet: 'Official "docs" for example.' },
    { title: "Second's page", url: 'https://second.example.org/page', snippet: 'Second snippet' },
  ]);
  assert.deepEqual(parseLiteResults(DDG_LITE), [{ title: 'Lite result', url: 'https://lite.example.net/x', snippet: 'Lite snippet' }]);
  const { fetch: fetchImpl, calls } = fakeFetch({ 'https://html.duckduckgo.com/': ddgOk });
  const text = textOf(await runWebSearch({ query: 'q', recency: 'week', limit: 1 }, 'claude', fakeAuth(), options(fetchImpl)));
  assert.equal(new URLSearchParams(String(calls[0]!.init.body)).get('df'), 'w');
  assert.match(text, /\[1\] Example Docs & Guide \[[^\]\n]+\]\n {4}https:\/\/example\.com\/docs\?a=1&b=2\n {4}Official "docs" for example\./);
  assert.doesNotMatch(text, /second\.example\.org/);
});

test('a hung native provider hits its hard timeout and falls back to the already-running DuckDuckGo hedge', async () => {
  const { fetch: fetchImpl, calls } = fakeFetch({ [ANTHROPIC_URL]: hang, 'https://html.duckduckgo.com/': ddgOk });
  const started = Date.now();
  const text = textOf(await runWebSearch({ query: 'q' }, 'claude', fakeAuth({ claude: CLAUDE_TOKEN }), options(fetchImpl, { timeouts: { llm: 150 }, hedgeDelayMs: 10 })));
  assert.ok(Date.now() - started < 5000);
  assert.match(text, /Web search provider: DuckDuckGo/);
  assert.match(text, /anthropic: timed out; using duckduckgo/);
  assert.deepEqual(hosts(calls), ['api.anthropic.com', 'html.duckduckgo.com'], 'the hedge result is reused, not re-requested');

  // A cancelled tool call aborts instead of falling through.
  const controller = new AbortController();
  const pending = runWebSearch({ query: 'q' }, 'claude', fakeAuth({ claude: CLAUDE_TOKEN }), options(fakeFetch({ [ANTHROPIC_URL]: hang }).fetch), controller.signal);
  controller.abort(new Error('cancelled by user'));
  await assert.rejects(pending, /cancelled by user/);
});

test('tool registration: read risk, validated input, calling bot provider decides the chain', async () => {
  const context = { tools: new Map(), store: { get: () => ({ provider: 'codex' }) } } as unknown as FeatureContext;
  const { fetch: fetchImpl, calls } = fakeFetch({ [CODEX_URL]: fail(500), [ANTHROPIC_URL]: fail(500), 'https://html.duckduckgo.com/': ddgOk });
  const service = installWebSearch(context, fakeAuth({ claude: CLAUDE_TOKEN, codex: CODEX }), options(fetchImpl));
  const tool = context.tools.get('web_search')!;
  assert.equal(tool.risk, 'read');
  assert.match(tool.description, /ego-browser/);
  await tool.execute({ query: 'q' }, { sessionId: 's', turnId: 't', signal: new AbortController().signal });
  assert.equal(hosts(calls)[0], 'chatgpt.com');
  assert.throws(() => webSearchInput({ query: 'x'.repeat(501) }), /query/);
  assert.throws(() => webSearchInput({ query: 'q', limit: 21 }), /limit/);
  assert.throws(() => webSearchInput({ query: 'q', recency: 'hour' }), /recency/);
  assert.throws(() => webSearchInput({ query: 'q', authoritative: 'yes' }), /authoritative/);
  assert.deepEqual(webSearchInput({ query: 'q', authoritative: true }), { query: 'q', authoritative: true });
  await service.close();
  assert.equal(context.tools.has('web_search'), false);
});

async function codexHome(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'web-search-auth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = process.env.AGENT_DESK_CODEX_AUTH_FILE;
  t.after(() => { if (original === undefined) delete process.env.AGENT_DESK_CODEX_AUTH_FILE; else process.env.AGENT_DESK_CODEX_AUTH_FILE = original; });
  const host = path.join(root, 'host-auth.json');
  process.env.AGENT_DESK_CODEX_AUTH_FILE = host;
  return { root, host };
}
const authDocument = (access: string, refresh: string) => JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: access, refresh_token: refresh, id_token: `id-${refresh}`, account_id: 'acct-synthetic' } });

test('AuthManager.codexAccess is read-only and picks the freshest same-account token', async t => {
  const { root, host } = await codexHome(t);
  const now = Date.now();
  const expired = jwt({ exp: Math.floor(now / 1000) - 10, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-synthetic' } });
  const fresh = jwt({ exp: Math.floor(now / 1000) + 3600, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-synthetic' } });
  const otherAccount = jwt({ exp: Math.floor(now / 1000) + 7200, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-other' } });
  const source = authDocument(expired, 'refresh-source-synthetic');
  await writeFile(host, source, { mode: 0o600 });
  const sessionA = path.join(root, 'state-a'), sessionB = path.join(root, 'state-b');
  await mkdir(path.join(sessionA, 'codex'), { recursive: true });
  await mkdir(path.join(sessionB, 'codex'), { recursive: true });
  await writeFile(path.join(sessionA, 'codex', 'auth.json'), authDocument(fresh, 'refresh-a-synthetic'), { mode: 0o600 });
  await writeFile(path.join(sessionB, 'codex', 'auth.json'), authDocument(otherAccount, 'refresh-b-synthetic'), { mode: 0o600 });

  let states = [sessionA, sessionB];
  const manager = new AuthManager(path.join(root, 'data'), () => false, () => states, { instanceKey: path.join(root, 'data') });
  t.after(() => manager.close());
  const access = manager.codexAccess(now)!;
  assert.equal(access.accessToken, fresh);
  assert.equal(access.accountId, 'acct-synthetic');
  assert.ok(access.secrets.includes('refresh-source-synthetic') && access.secrets.includes('refresh-a-synthetic'));
  assert.equal(access.secrets.includes('refresh-b-synthetic'), false, 'another account is never used');

  states = [sessionB];
  assert.throws(() => manager.codexAccess(now), (error: unknown) => error instanceof AuthError && /만료/.test(error.message));
  assert.equal(await readFile(host, 'utf8'), source, 'the source login is never rewritten');
});
