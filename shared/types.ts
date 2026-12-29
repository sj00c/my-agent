import type { Effort } from './models.js';

export type Provider = 'claude' | 'codex';
export type SessionStatus = 'idle' | 'running' | 'completed' | 'failed' | 'cancelled';
export interface Session {
  id: string;
  title: string;
  provider: Provider;
  model?: string;
  /** Reasoning effort for the next turns; unset leaves it to the SDK and model default. */
  effort?: Effort;
  resolvedModel?: string;
  createdAt: string;
  updatedAt: string;
  status: SessionStatus;
  sdkSessionId?: string;
  activeTurnId?: string;
}
export type RunnerEvent =
  | { type: 'session'; sdkSessionId: string }
  | { type: 'model'; model: string }
  /** Models this account can pick, as the SDK reported them during the run (Claude); kept for the picker, never a chat event. */
  | { type: 'models'; models: ModelOption[] }
  | { type: 'text'; text: string; messageId: string; mode: 'delta' | 'replace' }
  | { type: 'tool'; toolId: string; name: string; status: 'running' | 'completed' | 'failed'; input?: string; output?: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number; costUsd?: number }
  /** The model summarized its earlier conversation to stay within the compaction window (Claude only). */
  | { type: 'compacted'; trigger: 'auto' | 'manual'; beforeTokens: number; afterTokens?: number }
  | { type: 'error'; message: string }
  | { type: 'done' };
export type EventPayload = RunnerEvent
  /** `label` is a short title the chat shows instead of `text` (e.g. a routine's name); the model still receives `text`. */
  | { type: 'user'; text: string; replyTo?: number; source?: string; label?: string }
  | { type: 'queue'; action: 'queued' | 'started' | 'cancelled' }
  | { type: 'approval'; approvalId: string; status: 'pending' | 'allowed' | 'denied' | 'expired' | 'cancelled'; tool: string; risk: 'read' | 'write' | 'external' | 'host' }
  | { type: 'model-selection'; model: string | null; effort?: Effort | null }
  /** The next turn starts a fresh SDK conversation; earlier events stay visible but the model no longer sees them. */
  | { type: 'context-reset' }
  /** `quiet` hides a no-work turn. `silent` leaves it open for review. Neither raises a notification. */
  | { type: 'status'; status: SessionStatus; message?: string; quiet?: true; silent?: true };
/** The whole reply of an automatic run that has nothing to report. */
export const QUIET_REPLY = 'NO_REPORT';
export type SessionEvent = EventPayload & { id: number; turnId: string; at: string };
export interface SessionDetail { session: Session; events: SessionEvent[] }
export interface ModelOption {
  id: string; name: string; description: string;
  /** Effort levels this model takes; absent when the model has none to choose. */
  efforts?: Effort[];
  defaultEffort?: Effort;
}
export interface ModelCatalog {
  provider: Provider;
  models: ModelOption[];
  source: string;
  sourceUrl?: string;
  fetchedAt?: string;
  notice: string;
}
export interface ProviderReadiness {
  id: Provider;
  name: string;
  configured: boolean;
  auth: 'oauth' | 'missing';
  detail: string;
}
export interface OAuthStatus {
  provider: Provider;
  state: 'idle' | 'starting' | 'waiting' | 'connected' | 'failed' | 'cancelled';
  configured: boolean;
  canLogin: boolean;
  message: string;
  requiresCode: boolean;
  attemptId?: string;
  authorizationUrl?: string;
}
export interface Health {
  docker: { available: boolean; imageReady: boolean; detail: string };
  providers: ProviderReadiness[];
  isolation: string;
}
export interface WorkspaceFile { path: string; size: number; modifiedAt: string }
export interface RunnerInput {
  provider: Provider;
  prompt: string;
  model?: string;
  effort?: Effort;
  sdkSessionId?: string;
  /** Private, per-turn broker capability; never append to conversation events. */
  bridgeCapability?: string;
  /** Private independent reviewer mode: no bridge, native tools, or session resume. */
  reviewOnly?: boolean;
}
