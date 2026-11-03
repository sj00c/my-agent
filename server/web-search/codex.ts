// Ported from Gajae Code (MIT) packages/coding-agent/src/web/search/providers/codex.ts — see ./LICENSE-gajae-code.
//
// Uses the ChatGPT backend's built-in web_search tool via the Responses API with the Codex ChatGPT OAuth login.
// The bearer comes from AuthManager.codexAccess(), which is read-only: this module never refreshes or writes tokens.
import os from 'node:os';
import { SearchProviderError, type SearchDeps, type SearchParams, type SearchResponse, type SearchSource } from './types.js';
import { addSource, extractTextSources } from './text-citations.js';
import { classifyProviderHttpError, errorDetail, readSseJson, withHardTimeout } from './utils.js';

const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';
/** gjc's ChatGPT-account-safe defaults, in preference order (all present in gjc's bundled openai-codex catalog). */
export const CODEX_MODEL_CANDIDATES = ['gpt-5.5', 'gpt-5.4', 'gpt-5-codex', 'gpt-5', 'gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5.1-codex', 'gpt-5-codex-mini'];
const GJC_VERSION = '0.16.7';
const DEFAULT_INSTRUCTIONS = "You are a helpful assistant with web search capabilities. Search the web to answer the user's question accurately and cite your sources.";

export interface CodexAuth { accessToken: string; accountId: string }

function shouldRetryWithNextDefaultModel(error: unknown): boolean {
  if (!(error instanceof SearchProviderError) || error.provider !== 'codex' || error.status !== 400) return false;
  return /model is not supported|requested model is not supported|not supported when using codex with a chatgpt account/i.test(error.message);
}

interface CodexContentPart { type: string; text?: string; annotations?: { type: string; url?: string; title?: string }[] }
interface CodexResponseItem { type: string; content?: CodexContentPart[]; summary?: { type: string; text: string }[] }
interface CodexEvent {
  type?: string;
  delta?: string;
  item?: CodexResponseItem;
  response?: { model?: string; error?: { message?: string } };
  code?: string;
  message?: string;
}

const isImagePlaceholderAnswer = (text: string) => text.trim().toLowerCase() === '(see attached image)';
const headerComponent = (value: string) => value.replace(/[^\x20-\x7e]/g, '').trim();

function buildCodexHeaders(auth: CodexAuth): Record<string, string> {
  return {
    Authorization: `Bearer ${auth.accessToken}`,
    'chatgpt-account-id': auth.accountId,
    'OpenAI-Beta': 'responses=experimental',
    originator: 'pi',
    'User-Agent': `pi/${GJC_VERSION} (${headerComponent(os.platform())} ${headerComponent(os.release())}; ${headerComponent(os.arch())})`,
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
  };
}

export interface CodexSearchResult { answer: string; sources: SearchSource[]; model: string }

/** Parse the Responses SSE stream into the final answer and url_citation sources. */
export async function parseCodexStream(body: ReadableStream<Uint8Array>, requestedModel: string, signal?: AbortSignal): Promise<CodexSearchResult> {
  const answerParts: string[] = [];
  const streamedAnswerParts: string[] = [];
  const sources: SearchSource[] = [];
  let model = requestedModel;
  for await (const event of readSseJson<CodexEvent>(body, signal)) {
    const eventType = typeof event.type === 'string' ? event.type : '';
    if (eventType === 'response.output_text.delta') {
      if (typeof event.delta === 'string' && event.delta) streamedAnswerParts.push(event.delta);
    } else if (eventType === 'response.output_item.done') {
      const item = event.item;
      if (!item) continue;
      if (item.type === 'message' && item.content) {
        for (const part of item.content) {
          if (part.type !== 'output_text' || !part.text) continue;
          answerParts.push(part.text);
          for (const annotation of part.annotations ?? []) {
            if (annotation.type === 'url_citation' && annotation.url) addSource(sources, { title: annotation.title ?? annotation.url, url: annotation.url });
          }
        }
      }
      if (item.type === 'reasoning' && item.summary) {
        for (const part of item.summary) if (part.type === 'summary_text' && part.text) answerParts.push(part.text);
      }
    } else if (eventType === 'response.completed' || eventType === 'response.done') {
      if (event.response?.model) model = event.response.model;
    } else if (eventType === 'error') {
      throw new SearchProviderError('codex', `Codex error (${event.code ?? ''}): ${event.message ?? 'Unknown error'}`, 500);
    } else if (eventType === 'response.failed') {
      throw new SearchProviderError('codex', `Codex request failed: ${event.response?.error?.message ?? 'Request failed'}`, 500);
    }
  }
  const finalAnswer = answerParts.join('\n\n').trim();
  const streamedAnswer = streamedAnswerParts.join('').trim();
  if (isImagePlaceholderAnswer(finalAnswer) && streamedAnswer.length === 0) throw new SearchProviderError('codex', 'Codex returned image-only response', 502);
  const answer = finalAnswer.length > 0 && !isImagePlaceholderAnswer(finalAnswer) ? finalAnswer : streamedAnswer.length > 0 ? streamedAnswer : finalAnswer;
  // When the backend omits url_citation annotations, scrape markdown links and bare URLs from the answer.
  if (sources.length === 0 && answer.length > 0) for (const source of extractTextSources(answer)) addSource(sources, source);
  return { answer, sources, model };
}

async function callCodexSearch(auth: CodexAuth, params: SearchParams, modelId: string, deps: SearchDeps): Promise<CodexSearchResult> {
  const body = {
    model: modelId,
    stream: true,
    store: false,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: params.query }] }],
    tools: [{ type: 'web_search', search_context_size: 'high', ...(params.location?.country || params.location?.timezone ? { user_location: { type: 'approximate', ...params.location } } : {}) }],
    tool_choice: { type: 'web_search' },
    instructions: params.systemPrompt ?? DEFAULT_INSTRUCTIONS,
  };
  const signal = withHardTimeout(params.signal, deps.timeouts.llm);
  const response = await deps.fetch(CODEX_RESPONSES_URL, { method: 'POST', headers: buildCodexHeaders(auth), body: JSON.stringify(body), signal });
  if (!response.ok) {
    const errorText = await response.text();
    const classified = classifyProviderHttpError('codex', response.status, errorText);
    if (classified) throw classified;
    throw new SearchProviderError('codex', `Codex API error (${response.status}): ${errorDetail(errorText)}`, response.status);
  }
  if (!response.body) throw new SearchProviderError('codex', 'Codex API returned no response body', 500);
  return parseCodexStream(response.body, modelId, signal);
}

/**
 * Web search through the ChatGPT backend. Tries the caller's preferred models (the models this account actually runs)
 * before gjc's static defaults, and advances only on the known 400 "model is not supported" family; every other error
 * surfaces immediately. The static list alone goes stale: ChatGPT accounts drop older models.
 */
export async function searchCodex(auth: CodexAuth, params: SearchParams, deps: SearchDeps, preferredModels: readonly string[] = []): Promise<SearchResponse> {
  const candidates = [...new Set([...preferredModels, ...CODEX_MODEL_CANDIDATES])];
  let result: CodexSearchResult | undefined;
  for (const [index, modelId] of candidates.entries()) {
    try {
      result = await callCodexSearch(auth, params, modelId, deps);
      break;
    } catch (error) {
      if (index === candidates.length - 1 || !shouldRetryWithNextDefaultModel(error)) throw error;
    }
  }
  if (!result) throw new SearchProviderError('codex', 'Codex search failed without returning a result');
  const sources = params.limit && result.sources.length > params.limit ? result.sources.slice(0, params.limit) : result.sources;
  return { provider: 'codex', answer: result.answer || undefined, sources, model: result.model };
}
