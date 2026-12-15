import type { Session, SessionDetail, SessionEvent, SessionStatus } from '../../shared/types';

export interface ChatMessage {
  key: string;
  role: 'user' | 'assistant' | 'error';
  text: string;
  /** Who sent a 'user' turn when it was not typed by the user: routine, handoff, group, mail (external deliveries). */
  source?: string;
  /** Short title shown instead of `text` (a routine's name). */
  label?: string;
  turnId: string;
  at: string;
  order: number;
}
export interface ToolActivity {
  key: string;
  turnId: string;
  name: string;
  status: 'running' | 'completed' | 'failed';
  input?: string;
  output?: string;
  at: string;
  order: number;
}
export interface TurnUsage { inputTokens: number; outputTokens: number; costUsd?: number }
/** Transcript divider: the model starts a fresh context after this point, or (`summarized`) continues from a summary of it. */
export interface ContextReset { key: string; at: string; order: number; summarized?: { beforeTokens: number; afterTokens?: number } }
export interface SessionState {
  session: Session | null;
  cursor: number;
  messages: ChatMessage[];
  tools: ToolActivity[];
  contextResets: ContextReset[];
  usage: Record<string, TurnUsage>;
  turnStatuses: Record<string, SessionStatus>;
  statusMessage?: string;
  /** Approval request ids whose latest event is 'pending', in arrival order. */
  pendingApprovals: string[];
  /** Automatic runs that found nothing to report; the chat hides them. */
  quietTurns: Record<string, true>;
}
export const emptySessionState = (): SessionState => ({
  session: null, cursor: 0, messages: [], tools: [], contextResets: [], usage: {}, turnStatuses: {}, pendingApprovals: [], quietTurns: {},
});
export type SessionAction =
  | { type: 'reset' }
  | { type: 'hydrate'; detail: SessionDetail }
  | { type: 'event'; event: SessionEvent }
  | { type: 'accepted'; sessionId: string; turnId: string };

// Durable event IDs are monotonically increasing. The cursor makes replay and
// reconnect idempotent without retaining an extra copy of every streamed token.
function applyEvent(state: SessionState, event: SessionEvent): SessionState {
  if (event.id <= state.cursor || !state.session) return state;
  const next = { ...state, cursor: event.id };
  switch (event.type) {
    case 'user':
      next.messages = [...state.messages, { key: `user:${event.id}`, role: 'user', text: event.text, ...(event.source && event.source !== 'user' && event.source !== 'voice' ? { source: event.source } : {}), ...(event.label ? { label: event.label } : {}), turnId: event.turnId, at: event.at, order: event.id }];
      break;
    case 'text': {
      const key = JSON.stringify([event.turnId, event.messageId]);
      const index = state.messages.findIndex(message => message.key === key);
      if (index === -1) {
        next.messages = [...state.messages, { key, role: 'assistant', text: event.text, turnId: event.turnId, at: event.at, order: event.id }];
      } else {
        next.messages = state.messages.slice();
        const message = state.messages[index];
        next.messages[index] = { ...message, text: event.mode === 'replace' ? event.text : message.text + event.text };
      }
      break;
    }
    case 'tool': {
      const key = JSON.stringify([event.turnId, event.toolId]);
      const index = state.tools.findIndex(tool => tool.key === key);
      const previous = index < 0 ? undefined : state.tools[index];
      const tool: ToolActivity = {
        key, turnId: event.turnId, name: event.name, status: event.status,
        input: event.input ?? previous?.input, output: event.output ?? previous?.output,
        at: previous?.at ?? event.at, order: previous?.order ?? event.id,
      };
      next.tools = state.tools.slice();
      if (index === -1) next.tools.push(tool);
      else next.tools[index] = tool;
      break;
    }
    case 'usage':
      next.usage = { ...state.usage, [event.turnId]: { inputTokens: event.inputTokens, outputTokens: event.outputTokens, costUsd: event.costUsd } };
      break;
    case 'session':
      next.session = { ...state.session, sdkSessionId: event.sdkSessionId };
      break;
    case 'model':
      next.session = { ...state.session, resolvedModel: event.model };
      break;
    case 'model-selection':
      next.session = { ...state.session, model: event.model ?? undefined, effort: event.effort ?? undefined, resolvedModel: undefined, updatedAt: event.at };
      break;
    case 'context-reset':
      next.session = { ...state.session, sdkSessionId: undefined };
      next.contextResets = [...state.contextResets, { key: `reset:${event.id}`, at: event.at, order: event.id }];
      break;
    case 'compacted':
      next.contextResets = [...state.contextResets, { key: `compacted:${event.id}`, at: event.at, order: event.id, summarized: { beforeTokens: event.beforeTokens, ...(event.afterTokens !== undefined ? { afterTokens: event.afterTokens } : {}) } }];
      break;
    case 'error':
      next.messages = [...state.messages, { key: `error:${event.id}`, role: 'error', text: event.message, turnId: event.turnId, at: event.at, order: event.id }];
      break;
    case 'status':
      next.session = {
        ...state.session, status: event.status, updatedAt: event.at,
        activeTurnId: event.status === 'running' ? event.turnId : undefined,
      };
      next.turnStatuses = { ...state.turnStatuses, [event.turnId]: event.status };
      next.statusMessage = event.message;
      if (event.quiet) next.quietTurns = { ...state.quietTurns, [event.turnId]: true };
      break;
    case 'approval': {
      const others = state.pendingApprovals.filter(id => id !== event.approvalId);
      next.pendingApprovals = event.status === 'pending' ? [...others, event.approvalId] : others;
      break;
    }
  }
  return next;
}

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'reset': return emptySessionState();
    case 'hydrate': {
      const initial = { ...emptySessionState(), session: action.detail.session };
      const hydrated = [...action.detail.events].sort((a, b) => a.id - b.id).reduce<SessionState>(applyEvent, initial);
      // Model selection can change between turns without rewriting historical events.
      return { ...hydrated, session: action.detail.session };
    }
    case 'event': return applyEvent(state, action.event);
    case 'accepted': {
      if (state.session?.id !== action.sessionId) return state;
      const status = state.turnStatuses[action.turnId];
      // A fast turn can finish over SSE before the POST response arrives.
      if (status && status !== 'running') return state;
      return { ...state, session: { ...state.session, status: 'running', activeTurnId: action.turnId }, statusMessage: undefined };
    }
  }
}
