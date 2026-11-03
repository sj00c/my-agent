// Ported from Gajae Code (MIT) packages/coding-agent/src/web/search/providers/duckduckgo.ts — see ./LICENSE-gajae-code.
//
// Keyless web search: scrapes DuckDuckGo's no-JavaScript HTML endpoints (sources only, no synthesized answer).
// DuckDuckGo soft-blocks datacenter/VPN IPs (HTTP 202/403/empty pages), so the provider retries with backoff,
// rotates the user-agent and alternates the `html` and `lite` endpoints; when every attempt fails it throws.
import { setTimeout as delay } from 'node:timers/promises';
import { SearchProviderError, type SearchDeps, type SearchRecency, type SearchResponse } from './types.js';
import { classifyProviderHttpError, clampNumResults, withHardTimeout } from './utils.js';

const HTML_ENDPOINT = 'https://html.duckduckgo.com/html/';
const LITE_ENDPOINT = 'https://lite.duckduckgo.com/lite/';
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
/** Endpoint order across retry attempts; rotates markup and user-agent. */
const ATTEMPTS: ('html' | 'lite')[] = ['html', 'lite', 'html'];
/** Backoff (ms) applied between attempts. Index 0 is unused (first attempt). */
const BACKOFF_MS = [0, 400, 800];
const USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0',
];
/** Map our recency filter to DuckDuckGo's `df` time parameter. */
const RECENCY_MAP: Record<SearchRecency, string> = { day: 'd', week: 'w', month: 'm', year: 'y' };

export interface ParsedResult { title: string; url: string; snippet?: string }

/** Decode a small set of HTML entities without pulling in a DOM library. */
function decodeEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
    .replace(/&#x0*2f;/gi, '/')
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&nbsp;/g, ' ');
}

/** Strip tags, decode entities, and collapse whitespace from an HTML fragment. */
function cleanText(fragment: string): string {
  return decodeEntities(fragment.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
}

/**
 * Resolve a DuckDuckGo result href to the real destination URL. DuckDuckGo wraps external links in a
 * `/l/?uddg=<encoded>` redirect; returns null for unusable or internal links (ads/redirect shells are dropped).
 */
export function decodeResultUrl(href: string): string | null {
  let h = decodeEntities(href.trim());
  if (!h || h.startsWith('#')) return null;
  if (h.startsWith('//')) h = `https:${h}`;
  let parsed: URL;
  try { parsed = new URL(h, 'https://duckduckgo.com'); } catch { return null; }
  const uddg = parsed.searchParams.get('uddg');
  if (uddg) {
    try {
      const target = new URL(uddg);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
      if (target.hostname.endsWith('duckduckgo.com')) return null;
      return target.toString();
    } catch { return null; }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.hostname.endsWith('duckduckgo.com')) return null;
  return parsed.toString();
}

/** Attribute value in either quote style (DuckDuckGo lite uses single-quoted classes). */
function attribute(attrs: string, name: string): string | undefined {
  const match = attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return match ? match[1] ?? match[2] : undefined;
}

/** `<tag …class="…name…">inner</tag>` elements, independent of attribute order and quote style. */
function elementsWithClass(html: string, tag: string, className: string): { attrs: string; inner: string }[] {
  const classRe = new RegExp(`(?:^|\\s)${className}(?:\\s|$)`);
  return [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)<\\/${tag}>`, 'gi'))]
    .filter(match => classRe.test(attribute(match[1]!, 'class') ?? ''))
    .map(match => ({ attrs: match[1]!, inner: match[2]! }));
}

function parseResults(html: string, link: string, snippetTag: string, snippetClass: string): ParsedResult[] {
  const snippets = elementsWithClass(html, snippetTag, snippetClass).map(element => cleanText(element.inner));
  const results: ParsedResult[] = [];
  for (const [index, anchor] of elementsWithClass(html, 'a', link).entries()) {
    const href = attribute(anchor.attrs, 'href');
    const url = href ? decodeResultUrl(href) : null;
    const title = cleanText(anchor.inner);
    const snippet = snippets[index];
    if (!url || !title) continue;
    results.push({ title, url, snippet: snippet || undefined });
  }
  return results;
}

/** Parse results from the `html.duckduckgo.com/html/` markup. */
export function parseHtmlResults(html: string): ParsedResult[] {
  return parseResults(html, 'result__a', 'a', 'result__snippet');
}

/** Parse results from the `lite.duckduckgo.com/lite/` markup. */
export function parseLiteResults(html: string): ParsedResult[] {
  return parseResults(html, 'result-link', 'td', 'result-snippet');
}

/** Fetch one endpoint and parse it. Throws on HTTP error, rate-limit, or empty parse. */
async function fetchAndParse(endpoint: 'html' | 'lite', query: string, df: string | undefined, userAgent: string, signal: AbortSignal | undefined, deps: SearchDeps): Promise<ParsedResult[]> {
  const body = new URLSearchParams({ q: query });
  if (df) body.set('df', df);
  const response = await deps.fetch(endpoint === 'html' ? HTML_ENDPOINT : LITE_ENDPOINT, {
    method: 'POST',
    headers: { 'User-Agent': userAgent, Accept: 'text/html,application/xhtml+xml', 'Content-Type': 'application/x-www-form-urlencoded', 'Accept-Language': 'en-US,en;q=0.9' },
    body,
    signal: withHardTimeout(signal, deps.timeouts.api),
  });
  // DuckDuckGo signals soft blocks with 202 (which is still response.ok).
  if (response.status === 202) throw new SearchProviderError('duckduckgo', 'duckduckgo: rate-limited (202)', 202);
  if (!response.ok) {
    const errorText = await response.text();
    const classified = classifyProviderHttpError('duckduckgo', response.status, errorText);
    if (classified) throw classified;
    throw new SearchProviderError('duckduckgo', `DuckDuckGo error (${response.status})`, response.status);
  }
  const text = await response.text();
  const parsed = endpoint === 'html' ? parseHtmlResults(text) : parseLiteResults(text);
  if (parsed.length === 0) throw new SearchProviderError('duckduckgo', 'duckduckgo: no parseable results (possible block)');
  return parsed;
}

/** Execute a keyless DuckDuckGo web search with light resilience. */
export async function searchDuckDuckGo(params: { query: string; limit?: number; recency?: SearchRecency; signal?: AbortSignal }, deps: SearchDeps): Promise<SearchResponse> {
  const numResults = clampNumResults(params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
  const df = params.recency ? RECENCY_MAP[params.recency] : undefined;
  let lastError: unknown;
  for (const [attempt, endpoint] of ATTEMPTS.entries()) {
    params.signal?.throwIfAborted();
    if (BACKOFF_MS[attempt]! > 0) await delay(BACKOFF_MS[attempt]!, undefined, { signal: params.signal });
    try {
      const parsed = await fetchAndParse(endpoint, params.query, df, USER_AGENTS[attempt % USER_AGENTS.length]!, params.signal, deps);
      return { provider: 'duckduckgo', sources: parsed.slice(0, numResults).map(result => ({ title: result.title, url: result.url, snippet: result.snippet })) };
    } catch (error) {
      // A caller cancellation must abort immediately, never silently retry.
      if (params.signal?.aborted) throw error;
      lastError = error;
    }
  }
  if (lastError instanceof SearchProviderError) throw lastError;
  throw new SearchProviderError('duckduckgo', `DuckDuckGo search failed after ${ATTEMPTS.length} attempts${lastError instanceof Error ? `: ${lastError.message}` : ''}`);
}
