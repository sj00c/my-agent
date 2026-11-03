// Ported from Gajae Code (MIT) packages/coding-agent/src/web/search — see ./LICENSE-gajae-code.

export type SearchProviderId = 'anthropic' | 'codex' | 'duckduckgo';
export type SearchRecency = 'day' | 'week' | 'month' | 'year';

export interface SearchSource {
  title: string;
  url: string;
  snippet?: string;
  /** ISO date string or relative ("2d ago") */
  publishedDate?: string;
  /** Age in seconds for consistent formatting */
  ageSeconds?: number;
}

/** Citation with text reference (anthropic) */
export interface SearchCitation {
  url: string;
  title: string;
  citedText?: string;
}

/** Unified response across providers */
export interface SearchResponse {
  provider: SearchProviderId;
  /** Synthesized answer text (anthropic, codex) */
  answer?: string;
  sources: SearchSource[];
  citations?: SearchCitation[];
  /** Intermediate search queries (anthropic) */
  searchQueries?: string[];
  model?: string;
}

/** Provider-specific error with optional HTTP status */
export class SearchProviderError extends Error {
  constructor(readonly provider: SearchProviderId, message: string, readonly status?: number) {
    super(message);
    this.name = 'SearchProviderError';
  }
}

/** Hard ceilings per timeout class: pure search APIs vs LLM-mediated (model performs the search) providers. */
export interface SearchTimeouts { api: number; llm: number }

/** Injected transport for every provider; tests substitute `fetch` and shorten timeouts. */
export interface SearchDeps {
  fetch: typeof fetch;
  timeouts: SearchTimeouts;
}

export interface SearchParams {
  query: string;
  limit?: number;
  recency?: SearchRecency;
  systemPrompt?: string;
  /** Approximate user location so native search ranks local (e.g. Korean) results; never precise. */
  location?: SearchLocation;
  signal?: AbortSignal;
}
export interface SearchLocation { country?: string; timezone?: string }
