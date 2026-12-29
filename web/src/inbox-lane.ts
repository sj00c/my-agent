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

function preview(text: string) {
  const [header = '', ...lines] = text.split(/\r?\n/);
  const room = /^\[두레이 메신저 · (.+)\]$/.exec(header)?.[1];
  if (room) {
    // Skip the conversation leading up to a mention and its sender/time line.
    const start = lines.indexOf('── 나를 언급한 메시지 ──') + 1;
    const body = lines.slice(start).filter(line => line.trim());
    const origin = room.startsWith('DM: ') ? `${room.slice(4)} · 두레이 DM` : `두레이 ${room}`;
    return { subject: body[1] || body[0] || room, origin, singleMessage: body.length === 2 };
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
  return /^(?:없음|없습니다|해당 없음|기한 없음|미정|불필요|처리 불필요|없음\s*\([^)]*\))[.!]?$/.test(value) ? '' : value;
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
    const previewInfo = preview(text);
    const subject = incomingPlainText(previewInfo.subject) || previewInfo.origin || previewInfo.subject;
    const { origin, singleMessage } = previewInfo;
    const deadline = field(reply, '기한');
    const noAsk = /^(?:요청(?:사항)?(?:은|이|은 따로)?\s*없(?:음|습니다)|(?:이미\s*)?(?:처리|답변|회신)\s*완료|단순\s*(?:인사|감사|잡담|안부))(?:[.!。]|$)/.test(request);
    const chat = singleMessage && !!reply && !deadline &&
      /^(?:네|넵|예|응|감사합니다|고맙습니다|안녕하세요|확인했습니다|수고하셨습니다|[ㅋㅎ]+)[!~. ㅋㅎ]*$/.test(subject.trim());
    const quiet = hidden || noWork || chat || (noAsk && !deadline && !/[?？]/.test(text));
    const group = quiet ? 'quiet' : action && !noAsk ? 'action' : 'review';
    const title = noAsk || chat ? subject : action || request || subject;
    const detail = request || subject;
    const context = action && !noAsk && !chat && !action.includes(detail) ? detail : '';
    items.push({ message, title, context, origin, deadline, group, hidden, report: quiet ? reply : '' });
  }
  return items;
}
