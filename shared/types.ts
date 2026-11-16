export type Provider = 'claude' | 'codex';
export type SessionStatus = 'idle' | 'running' | 'completed' | 'failed' | 'cancelled';
export interface Session {
  id: string;
  title: string;
  provider: Provider;
  model?: string;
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
  | { type: 'text'; text: string; messageId: string; mode: 'delta' | 'replace' }
  | { type: 'tool'; toolId: string; name: string; status: 'running' | 'completed' | 'failed'; input?: string; output?: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number; costUsd?: number }
  /** The model summarized its earlier conversation to stay within the compaction window (Claude only). */
  | { type: 'compacted'; trigger: 'auto' | 'manual'; beforeTokens: number; afterTokens?: number }
  | { type: 'error'; message: string }
  | { type: 'done' };
export type EventPayload = RunnerEvent
  | { type: 'user'; text: string; replyTo?: number; source?: string }
  | { type: 'queue'; action: 'queued' | 'started' | 'cancelled' }
  | { type: 'approval'; approvalId: string; status: 'pending' | 'allowed' | 'denied' | 'expired' | 'cancelled'; tool: string; risk: 'read' | 'write' | 'external' | 'host' }
  | { type: 'model-selection'; model: string | null }
  /** The next turn starts a fresh SDK conversation; earlier events stay visible but the model no longer sees them. */
  | { type: 'context-reset' }
  | { type: 'status'; status: SessionStatus; message?: string };
export type SessionEvent = EventPayload & { id: number; turnId: string; at: string };
export interface SessionDetail { session: Session; events: SessionEvent[] }
export interface ModelOption { id: string; name: string; description: string }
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
  auth: 'oauth' | 'local-login' | 'missing';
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
  sdkSessionId?: string;
  /** Private, per-turn broker capability; never append to conversation events. */
  bridgeCapability?: string;
  /** Private independent reviewer mode: no bridge, native tools, or session resume. */
  reviewOnly?: boolean;
}
