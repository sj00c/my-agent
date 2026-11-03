// Ported from Gajae Code (MIT) packages/coding-agent/src/web/search/providers/anthropic.ts, with request shaping from
// packages/ai (utils/anthropic-auth.ts, providers/anthropic.ts) — see ./LICENSE-gajae-code.
//
// Uses Anthropic's built-in web_search_20250305 server tool with the Claude subscription OAuth token (sk-ant-oat…),
// sent exactly as gjc does on the OAuth path: Claude Code identity headers/betas, billing header + agent identity system
// blocks. Returns a synthesized answer with citations and source metadata.
import { createHash, getRandomValues } from 'node:crypto';
import { SearchProviderError, type SearchCitation, type SearchDeps, type SearchParams, type SearchResponse, type SearchSource } from './types.js';
import { extractTextSources } from './text-citations.js';
import { classifyProviderHttpError, errorDetail, withHardTimeout } from './utils.js';

const BASE_URL = 'https://api.anthropic.com';
const DEFAULT_MODEL = 'claude-haiku-4-5';
const DEFAULT_MAX_TOKENS = 4096;
/** Several searches per call: the model refines queries (other language, product code, retailer) instead of giving up after one. */
const MAX_SEARCHES = 6;
const WEB_SEARCH_TOOL_NAME = 'web_search';
const WEB_SEARCH_TOOL_TYPE = 'web_search_20250305';

// Stealth mode from gjc packages/ai providers/anthropic.ts: mimic Claude Code headers.
const CLAUDE_CODE_VERSION = '2.1.257';
const CLAUDE_CODE_ENTRYPOINT = 'sdk-cli';
const CLAUDE_TOOL_PREFIX = 'proxy_';
const CLAUDE_CODE_SYSTEM_INSTRUCTION = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
const CLAUDE_BILLING_HEADER_PREFIX = 'x-anthropic-billing-header:';
const CLAUDE_CODE_BETAS = ['claude-code-20250219', 'oauth-2025-04-20', 'context-management-2025-06-27', 'prompt-caching-scope-2026-01-05'];
const WEB_SEARCH_BETA = 'web-search-2025-03-05';

function stainlessOs(platform: string): string {
  switch (platform.toLowerCase()) {
    case 'darwin': return 'MacOS';
    case 'win32': return 'Windows';
    case 'linux': return 'Linux';
    case 'freebsd': return 'FreeBSD';
    default: return `Other::${platform.toLowerCase()}`;
  }
}
function stainlessArch(arch: string): string {
  switch (arch.toLowerCase()) {
    case 'x64': return 'x64';
    case 'arm64': return 'arm64';
    case 'ia32': return 'x86';
    default: return `other::${arch.toLowerCase()}`;
  }
}

/** OAuth-path headers of gjc `buildAnthropicHeaders({ isOAuth: true, extraBetas: [web-search], stream: false })`. */
export function anthropicOAuthHeaders(token: string): Record<string, string> {
  return {
    'X-Stainless-Retry-Count': '0',
    'X-Stainless-Runtime-Version': 'v24.3.0',
    'X-Stainless-Package-Version': '0.74.0',
    'X-Stainless-Runtime': 'node',
    'X-Stainless-Lang': 'js',
    'X-Stainless-Arch': stainlessArch(process.arch),
    'X-Stainless-Os': stainlessOs(process.platform),
    'X-Stainless-Timeout': '600',
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    // gjc (Bun) also advertises zstd and sets Connection; Node's fetch manages both itself.
    'Accept-Encoding': 'gzip, deflate, br',
    'Content-Type': 'application/json',
    'Anthropic-Version': '2023-06-01',
    'Anthropic-Dangerous-Direct-Browser-Access': 'true',
    'X-App': 'cli',
    'Anthropic-Beta': [...CLAUDE_CODE_BETAS, WEB_SEARCH_BETA].join(','),
    'User-Agent': `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`,
  };
}

function billingHeader(payload: unknown): string {
  const cch = createHash('sha256').update(JSON.stringify(payload) ?? '').digest('hex').slice(0, 5);
  const buildHash = Array.from(getRandomValues(new Uint8Array(2)), byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 3);
  return `${CLAUDE_BILLING_HEADER_PREFIX} cc_version=${CLAUDE_CODE_VERSION}.${buildHash}; cc_entrypoint=${CLAUDE_CODE_ENTRYPOINT}; cch=${cch};`;
}

interface SystemBlock { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }

/** gjc `buildAnthropicSystemBlocks` for an OAuth token: billing header, agent identity, search identity, prompt. */
function buildSystemBlocks(model: string, systemPrompt?: string): SystemBlock[] {
  const prompts = systemPrompt ? [systemPrompt.toWellFormed()].filter(Boolean) : [];
  const extraInstructions = ['You are a helpful AI assistant with web search capabilities.'];
  const blocks: SystemBlock[] = [];
  if (!model.startsWith('claude-3-5-haiku')) {
    blocks.push({ type: 'text', text: billingHeader({ system: prompts, extraInstructions }) }, { type: 'text', text: CLAUDE_CODE_SYSTEM_INSTRUCTION });
  }
  for (const text of [...extraInstructions, ...prompts]) blocks.push({ type: 'text', text });
  // A single trailing breakpoint covers every preceding block.
  blocks[blocks.length - 1] = { ...blocks[blocks.length - 1]!, cache_control: { type: 'ephemeral' } };
  return blocks;
}

interface AnthropicSearchResult { type: string; title?: string; url?: string; page_age?: string | null }
interface AnthropicCitation { url?: string; title?: string; cited_text?: string }
interface AnthropicContentBlock {
  type: string;
  text?: string;
  citations?: AnthropicCitation[];
  name?: string;
  input?: { query?: string };
  /** Search results array on success, or an error object on failure (type="web_search_tool_result") */
  content?: AnthropicSearchResult[] | { type: string; error_code?: string };
}
interface AnthropicApiResponse {
  id?: string;
  model?: string;
  content?: AnthropicContentBlock[];
  usage?: { server_tool_use?: { web_search_requests?: number } };
}

const stripToolPrefix = (name: string) => name.startsWith(CLAUDE_TOOL_PREFIX) ? name.slice(CLAUDE_TOOL_PREFIX.length) : name;

/** Parses a human-readable page age string ("2 days ago", "3h ago") into seconds. */
function parsePageAge(pageAge: string | null | undefined): number | undefined {
  if (!pageAge) return undefined;
  const match = pageAge.match(/^(\d+)\s*(s|sec|second|m|min|minute|h|hour|d|day|w|week|mo|month|y|year)s?\s*(ago)?$/i);
  if (!match) return undefined;
  const multipliers: Record<string, number> = {
    s: 1, sec: 1, second: 1, m: 60, min: 60, minute: 60, h: 3600, hour: 3600, d: 86400, day: 86400,
    w: 604800, week: 604800, mo: 2592000, month: 2592000, y: 31536000, year: 31536000,
  };
  return Number.parseInt(match[1]!, 10) * (multipliers[match[2]!.toLowerCase()] ?? 86400);
}

function parseResponse(response: AnthropicApiResponse): SearchResponse {
  const answerParts: string[] = [];
  const searchQueries: string[] = [];
  const sources: SearchSource[] = [];
  const citations: SearchCitation[] = [];
  for (const block of response.content ?? []) {
    if (block.type === 'server_tool_use' && block.name && stripToolPrefix(block.name) === WEB_SEARCH_TOOL_NAME) {
      if (block.input?.query) searchQueries.push(block.input.query);
    } else if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      for (const result of block.content) {
        if (result.type === 'web_search_result' && result.url) {
          sources.push({ title: result.title || result.url, url: result.url, publishedDate: result.page_age ?? undefined, ageSeconds: parsePageAge(result.page_age) });
        }
      }
    } else if (block.type === 'text' && block.text) {
      answerParts.push(block.text);
      for (const citation of block.citations ?? []) {
        if (citation.url) citations.push({ url: citation.url, title: citation.title || citation.url, citedText: citation.cited_text });
      }
    }
  }
  return {
    provider: 'anthropic',
    answer: answerParts.join('\n\n') || undefined,
    sources,
    citations: citations.length > 0 ? citations : undefined,
    searchQueries: searchQueries.length > 0 ? searchQueries : undefined,
    model: response.model,
  };
}

/**
 * Whether the response carries proof that a web search actually ran: a `web_search_tool_result` with at least one real
 * result, a `web_search` server tool call, or a non-zero `server_tool_use.web_search_requests` usage counter.
 */
function anthropicSearchPerformed(response: AnthropicApiResponse): boolean {
  if (response.usage?.server_tool_use?.web_search_requests) return true;
  for (const block of response.content ?? []) {
    if (block.type === 'web_search_tool_result') {
      if (Array.isArray(block.content) && block.content.some(result => result.type === 'web_search_result')) return true;
      continue;
    }
    if (block.type === 'server_tool_use' && block.name && stripToolPrefix(block.name) === WEB_SEARCH_TOOL_NAME) return true;
  }
  return false;
}

/**
 * Web search through the Claude subscription OAuth token. `preferredModel` (the calling Claude bot's model) researches
 * far better than the Haiku default; an unknown model (404) falls back to the default once.
 */
export async function searchAnthropic(token: string, params: SearchParams, deps: SearchDeps, preferredModel?: string): Promise<SearchResponse> {
  const fallback = process.env.ANTHROPIC_SEARCH_MODEL?.trim() || DEFAULT_MODEL;
  const model = preferredModel?.startsWith('claude-') ? preferredModel : fallback;
  try { return await requestAnthropicSearch(token, params, deps, model); } catch (error) {
    if (model === fallback || !(error instanceof SearchProviderError) || (error.status !== 404 && error.status !== 400)) throw error;
    return requestAnthropicSearch(token, params, deps, fallback);
  }
}

async function requestAnthropicSearch(token: string, params: SearchParams, deps: SearchDeps, model: string): Promise<SearchResponse> {
  const location = params.location?.country || params.location?.timezone
    ? { user_location: { type: 'approximate', ...(params.location.country ? { country: params.location.country } : {}), ...(params.location.timezone ? { timezone: params.location.timezone } : {}) } }
    : {};
  const body = {
    model,
    max_tokens: DEFAULT_MAX_TOKENS,
    messages: [{ role: 'user', content: params.query }],
    tools: [{ type: WEB_SEARCH_TOOL_TYPE, name: WEB_SEARCH_TOOL_NAME, max_uses: MAX_SEARCHES, ...location }],
    system: buildSystemBlocks(model, params.systemPrompt),
  };
  const response = await deps.fetch(`${BASE_URL}/v1/messages?beta=true`, {
    method: 'POST',
    headers: anthropicOAuthHeaders(token),
    body: JSON.stringify(body),
    signal: withHardTimeout(params.signal, deps.timeouts.llm),
  });
  if (!response.ok) {
    const errorText = await response.text();
    const classified = classifyProviderHttpError('anthropic', response.status, errorText);
    if (classified) throw classified;
    if (response.status === 404) throw new SearchProviderError('anthropic', 'Anthropic web search returned 404 (model or endpoint not found).', 404);
    throw new SearchProviderError('anthropic', `Anthropic API error (${response.status}): ${errorDetail(errorText)}`, response.status);
  }
  const payload: AnthropicApiResponse = await response.json();
  const result = parseResponse(payload);
  const searched = anthropicSearchPerformed(payload);

  // A search ran but citations were written inline instead of as structured blocks: recover sources from the text.
  if (result.sources.length === 0 && searched && result.answer) {
    const inline = extractTextSources(result.answer);
    if (inline.length > 0) result.sources = inline;
  }
  // Fail closed so the chain falls through when Claude answered from stable knowledge without searching.
  if (result.sources.length === 0 && !result.citations?.length && !searched) {
    throw new SearchProviderError('anthropic', 'Anthropic web search returned no grounded sources', 424);
  }
  if (params.limit && result.sources.length > params.limit) result.sources = result.sources.slice(0, params.limit);
  return result;
}
