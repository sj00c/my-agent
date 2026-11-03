// Ported from Gajae Code (MIT) packages/coding-agent/src/web/search (providers/utils.ts, utils.ts) and
// packages/utils (stream.ts readSseJson, format.ts formatAge) — see ./LICENSE-gajae-code.
import { SearchProviderError, type SearchProviderId } from './types.js';

/** Hard ceiling for pure search APIs (duckduckgo): a hung TCP/TLS connection falls through in seconds. */
export const SEARCH_API_TIMEOUT_MS = 15_000;
/** Hard ceiling for LLM-mediated providers (anthropic, codex): a model searches and synthesizes an answer. */
export const SEARCH_LLM_TIMEOUT_MS = 120_000;

/** Compose the caller's signal with a hard timeout so an outbound fetch always settles. */
export function withHardTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Drops control and bidi-override characters; external text cannot close the untrusted wrapper. */
export function cleanExternal(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/<\/?untrusted-content>/gi, match => match.replace('<', '&lt;'));
}

/** Calculate age in seconds from an ISO date string. Returns undefined on invalid input. */
export function dateToAgeSeconds(dateStr: string | null | undefined): number | undefined {
  if (!dateStr) return undefined;
  const time = new Date(dateStr).getTime();
  return Number.isNaN(time) ? undefined : Math.floor((Date.now() - time) / 1000);
}

/** Clamp a result count to [1, maxVal], returning defaultVal when value is absent or NaN. */
export function clampNumResults(value: number | undefined, defaultVal: number, maxVal: number): number {
  if (!value || Number.isNaN(value)) return defaultVal;
  return Math.min(maxVal, Math.max(1, value));
}

export function formatAge(ageSeconds: number | null | undefined): string {
  if (!ageSeconds) return '';
  const mins = Math.floor(ageSeconds / 60);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  const weeks = Math.floor(days / 7);
  const months = Math.floor(days / 30);
  if (months > 0) return `${months}mo ago`;
  if (weeks > 0) return `${weeks}w ago`;
  if (days > 0) return `${days}d ago`;
  if (hours > 0) return `${hours}h ago`;
  if (mins > 0) return `${mins}m ago`;
  return 'just now';
}

/**
 * Short, human-readable detail from an upstream error body. Unlike gjc, the raw body is never echoed: only the
 * provider's own error message field (or a short tag-stripped prefix) is kept, and callers redact credentials again.
 */
export function errorDetail(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object') {
      const error = 'error' in parsed ? parsed.error : undefined;
      const candidates = [
        error && typeof error === 'object' && 'message' in error ? error.message : error,
        'detail' in parsed ? parsed.detail : undefined,
        'message' in parsed ? parsed.message : undefined,
      ];
      const message = candidates.find((value): value is string => typeof value === 'string' && value.trim().length > 0);
      if (message) return message.replace(/\s+/g, ' ').trim().slice(0, 300);
    }
  } catch { /* Not JSON; fall through to a short text prefix. */ }
  return body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Quota/auth signals across providers mapped into compact, provider-tagged messages so the chain can advance
 * cleanly. Returns null when the response does not match a known quota/auth signal.
 */
const CREDIT_BODY_PATTERN = /credits?\s*(?:exhausted|exceeded)|quota|insufficient/i;

export function classifyProviderHttpError(provider: SearchProviderId, status: number, body: string): SearchProviderError | null {
  if (CREDIT_BODY_PATTERN.test(body)) return new SearchProviderError(provider, `${provider}: credits exhausted`, status);
  if (status === 402) return new SearchProviderError(provider, `${provider}: 402 credits exhausted`, status);
  if (status === 401) return new SearchProviderError(provider, `${provider}: 401 unauthorized`, status);
  if (status === 403) return new SearchProviderError(provider, `${provider}: 403 forbidden`, status);
  return null;
}

const SSE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Yield one parsed JSON value per dispatched Server-Sent Event, skipping empty `data` and stopping at the
 * OpenAI-style `[DONE]` sentinel. Multi-line `data:` fields are joined by `\n` as the SSE spec requires.
 */
export async function* readSseJson<T>(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<T> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffer = '';
  let data: string | null = null;
  let total = 0;
  const dispatch = function* (): Generator<T | 'done'> {
    const value = data;
    data = null;
    if (value === null || value === '') return;
    if (value === '[DONE]') { yield 'done'; return; }
    yield JSON.parse(value) as T;
  };
  const line = function* (raw: string): Generator<T | 'done'> {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text === '') { yield* dispatch(); return; }
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data = data === null ? value : `${data}\n${value}`;
  };
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > SSE_MAX_BYTES) throw new Error('SSE stream exceeds size limit');
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const raw = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        for (const item of line(raw)) { if (item === 'done') return; yield item; }
      }
    }
    buffer += decoder.decode();
    if (buffer) for (const item of line(buffer)) { if (item === 'done') return; yield item; }
    // Real services don't always close on a blank line — flush any pending event.
    for (const item of dispatch()) { if (item === 'done') return; yield item; }
  } finally {
    reader.releaseLock();
    await stream.cancel().catch(() => {});
  }
}
