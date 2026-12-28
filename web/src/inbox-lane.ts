import type { ChatMessage, SessionState } from './session-state';

export type InboxGroup = 'action' | 'review' | 'quiet';
export interface InboxItem { message: ChatMessage; title: string; group: InboxGroup; hidden: boolean }

export function inboxItems({ messages, quietTurns, turnStatuses }: Pick<SessionState, 'messages' | 'quietTurns' | 'turnStatuses'>): InboxItem[] {
  const replies = new Map<string, string>();
  const items: InboxItem[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const { turnId, text } = message;
    if (message.role === 'assistant' && !replies.has(turnId)) replies.set(turnId, text.trim());
    if (message.role !== 'user' || message.source !== 'mail') continue;
    const title = /^(?:제목|Subject):[ \t]*(.+)$/m.exec(text)?.[1] || text.split('\n', 1)[0];
    const hidden = !!quietTurns[turnId];
    const reply = replies.get(turnId);
    let group: InboxGroup = hidden ? 'quiet' : 'review';
    if (!hidden && turnStatuses[turnId] === 'completed' && reply) {
      // Older reports explicitly classified FYI messages before NO_REPORT was introduced.
      const noWork = /^(?:\*\*)?분류[^\n:]*:(?:\*\*)?[^\n]*처리할 일이 없습니다[.!]/.test(reply);
      const action = /^[ \t]*[-*] +(?:\*\*)?할 일:(?:\*\*)?[ \t]*(.+)$/m.exec(reply)?.[1].trim();
      if (action && !/^없음[.!]?$/.test(action)) group = 'action';
      else if (noWork) group = 'quiet';
    }
    items.push({ message, title, group, hidden });
  }
  return items;
}
