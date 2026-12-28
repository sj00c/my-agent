import type { ChatMessage, SessionState } from './session-state';

export type InboxGroup = 'action' | 'review' | 'quiet';
export interface InboxItem {
  message: ChatMessage;
  title: string;
  context: string;
  origin: string;
  deadline: string;
  group: InboxGroup;
  hidden: boolean;
}

function preview(text: string) {
  const [header = '', ...lines] = text.split(/\r?\n/);
  const room = /^\[두레이 메신저 · (.+)\]$/.exec(header)?.[1];
  if (room) {
    // Skip the conversation leading up to a mention and its sender/time line.
    const start = lines.indexOf('── 나를 언급한 메시지 ──') + 1;
    const body = lines.slice(start).filter(line => line.trim());
    const origin = room.startsWith('DM: ') ? `${room.slice(4)} · 두레이 DM` : `두레이 ${room}`;
    return { subject: body[1] || body[0] || room, origin };
  }
  const subject = /^(?:제목|Subject):[ \t]*(.+)$/m.exec(text)?.[1] || header;
  const project = /^\[두레이 업무 · (.+)\]$/.exec(header)?.[1];
  if (project) return { subject, origin: `두레이 업무 · ${project}` };
  const dooray = header.startsWith('[두레이 메일]');
  const from = dooray ? lines[1]?.split(' · ')[0] : /^From:[ \t]*(.+)$/m.exec(text)?.[1];
  const sender = from?.replace(/\s+<[^>]+>$/, '').trim();
  const channel = dooray ? '두레이 메일' : /^\[(Gmail|IMAP) 새 메일/.exec(header)?.[1];
  return { subject, origin: [sender, channel === 'IMAP' ? '기타 메일' : channel].filter(Boolean).join(' · ') };
}

function field(reply: string, label: string) {
  const match = new RegExp(`^[ \\t]*[-*] +(?:\\*\\*)?${label}(?:\\*\\*)?:(?:\\*\\*)?[ \\t]*(.+)$`, 'm').exec(reply);
  const value = match?.[1].replaceAll('**', '').trim() ?? '';
  return /^없음[.!]?$/.test(value) ? '' : value;
}

export function inboxItems({ messages, quietTurns, turnStatuses }: Pick<SessionState, 'messages' | 'quietTurns' | 'turnStatuses'>): InboxItem[] {
  const replies = new Map<string, string>();
  const items: InboxItem[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const { turnId, text } = message;
    if (message.role === 'assistant' && !replies.has(turnId)) replies.set(turnId, text.trim());
    if (message.role !== 'user' || message.source !== 'mail') continue;
    const hidden = !!quietTurns[turnId];
    const reply = !hidden && turnStatuses[turnId] === 'completed' ? replies.get(turnId) ?? '' : '';
    const action = field(reply, '할 일');
    const request = field(reply, '요청');
    // Older reports explicitly classified FYI messages before NO_REPORT was introduced.
    const noWork = /^(?:\*\*)?분류[^\n:]*:(?:\*\*)?[^\n]*처리할 일이 없습니다[.!]/.test(reply);
    const group = action ? 'action' : hidden || noWork ? 'quiet' : 'review';
    const { subject, origin } = preview(text);
    const title = action || request || subject;
    const detail = request || subject;
    const context = action && !action.includes(detail) ? detail : '';
    items.push({ message, title, context, origin, deadline: field(reply, '기한'), group, hidden });
  }
  return items;
}
