import { inboxReport, isQuietReply } from '../../shared/inbox-report';
import type { ChatMessage, SessionState } from './session-state';
import { incomingPlainText } from './incoming-message';

export type InboxGroup = 'action' | 'review' | 'done' | 'quiet';
export interface InboxItem {
  message: ChatMessage;
  title: string;
  context: string;
  origin: string;
  deadline: string;
  group: InboxGroup;
  report: string;
  hidden: boolean;
}

/** Don't flash unclassified mail in chat or in Review while the bot reads it. */
export function inboxView(state: Pick<SessionState, 'messages' | 'quietTurns' | 'turnStatuses' | 'pendingApprovals'>) {
  const muted = new Set<string>();
  const hiddenMessages = new Set<string>();
  const items = inboxItems(state, hiddenMessages).filter(item => {
    const id = item.message.turnId;
    const status = state.turnStatuses[id];
    const pending = (!status || status === 'running') && !state.pendingApprovals.length;
    if (pending || item.group === 'quiet') muted.add(id);
    return !pending;
  });
  return { items, muted, hiddenMessages };
}

export function inboxItems({ messages, quietTurns, turnStatuses }: Pick<SessionState, 'messages' | 'quietTurns' | 'turnStatuses'>, hiddenMessages?: Set<string>): InboxItem[] {
  const replies = new Map<string, string>();
  const markers = new Map<string, string[]>();
  const items: InboxItem[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const { turnId, text } = message;
    if (message.role === 'assistant' && text.trim()) {
      if (isQuietReply(text)) {
        const keys = markers.get(turnId) ?? [];
        keys.push(message.key);
        markers.set(turnId, keys);
      }
      else if (!replies.has(turnId)) replies.set(turnId, text.trim());
    }
    if (message.role !== 'user' || message.source !== 'mail') continue;
    const completed = turnStatuses[turnId] === 'completed';
    if (completed) for (const key of markers.get(turnId) ?? []) hiddenMessages?.add(key);
    const hidden = !!quietTurns[turnId] || (completed && markers.has(turnId) && !replies.has(turnId));
    const reply = !hidden && completed ? replies.get(turnId) ?? '' : '';
    const report = inboxReport(text, reply);
    const { origin, deadline, action, request } = report;
    const group = hidden ? 'quiet' : report.group;
    const subject = incomingPlainText(report.subject) || origin || report.subject;
    const title = action || request || subject;
    const detail = request || subject;
    const context = action && !action.includes(detail) ? detail : '';
    items.push({ message, title, context, origin, deadline, group, hidden, report: group === 'quiet' ? reply : '' });
  }
  return items;
}
