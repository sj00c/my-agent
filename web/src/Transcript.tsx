import { memo, useMemo } from 'react';
import type { MessageAnnotation } from '../../shared/product';
import type { ThreadBranch } from '../../shared/threads';
import type { IssueReport } from '../../shared/issues';
import type { SessionStatus } from '../../shared/types';
import { messagePreviewText, splitAttachments } from '../../shared/attachments';
import { ErrorActions, MessageActions } from './ConversationFeatures';
import { Icon } from './Icon';
import { parseIncomingMessage, previewIncomingBody, type IncomingKind } from './incoming-message';
import InlineTool, { ToolGroup } from './InlineTool';
import MessageAttachments from './MessageAttachments';
import MessageMarkdown from './MessageMarkdown';
import type { ChatMessage, ContextReset, ToolActivity } from './session-state';
import type { ThreadTarget } from './ThreadPane';
import type { Locale, Translate } from './shell-locale';

/** Centered transcript separator: 오늘/어제 + time, otherwise date + time. */
function dayLabel(at: number, locale: Locale, t: Translate): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return `${t('오늘', 'Today')} ${time}`;
  if (date.toDateString() === yesterday.toDateString()) return `${t('어제', 'Yesterday')} ${time}`;
  return `${date.toLocaleDateString(locale, { month: 'short', day: 'numeric', ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) })} ${time}`;
}

/** Who started a turn the user didn't type (external deliveries arrive with source 'mail', incl. Dooray). */
function sourceLabel(source: string, t: Translate): string {
  const labels: Record<string, [string, string]> = { mail: ['외부에서 전달됨 (메일·두레이)', 'Delivered from outside (mail/Dooray)'], routine: ['자동화 실행', 'Routine run'], handoff: ['다른 봇이 전달', 'Handed off by a bot'], group: ['그룹 대화', 'Group chat'] };
  const label = labels[source];
  return label ? t(...label) : t('자동 실행', 'Automatic');
}

function IncomingMessage({ text, t }: { text: string; t: Translate }) {
  const message = parseIncomingMessage(text);
  const labels: Record<IncomingKind, [string, string]> = {
    'dooray-work': ['두레이 업무', 'Dooray task'],
    'dooray-mail': ['두레이 메일', 'Dooray mail'],
    'dooray-dm': ['두레이 메신저', 'Dooray Messenger'],
    gmail: ['Gmail', 'Gmail'],
    imap: ['기타 메일', 'Other mail'],
    other: ['기타 수신', 'Other incoming'],
  };
  const preview = previewIncomingBody(message.body);
  return <div className="message-content message-text incoming-message">
    <header className="incoming-message-heading">
      <span className="incoming-message-kind">{t(...labels[message.kind])}</span>
      {message.recipient && <span className="incoming-message-recipient">{message.recipient}</span>}
    </header>
    {message.subject && <h3 className="incoming-message-subject">{message.subject}</h3>}
    {message.sender && <p className="incoming-message-sender"><span>{t('보낸 사람', 'From')}</span> {message.sender}</p>}
    {message.body && <div className="incoming-message-body">
      <p>{preview.text || (preview.quote ? t('인용된 내용이 접혀 있습니다.', 'Quoted text is folded.') : '')}{preview.folded && preview.text && '…'}</p>
      {preview.folded && <details className="incoming-message-fold">
        <summary>{preview.quote ? t('인용·본문 전체 보기', 'Show quoted text and full body') : t('본문 전체 보기', 'Show full body')}</summary>
        <pre>{message.body}</pre>
      </details>}
    </div>}
    {message.ids.length > 0 && <details className="incoming-message-fold incoming-message-ids">
      <summary>{t('식별 정보 보기', 'Show IDs')}</summary>
      <dl>{message.ids.map((item, index) => <div key={`${item.label}:${index}`}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl>
    </details>}
    <details className="incoming-message-fold incoming-message-original">
      <summary>{t('원문 보기', 'Show original')}</summary>
      <pre>{message.raw}</pre>
    </details>
  </div>;
}

export type TranscriptEntry =
  | { kind: 'message'; value: ChatMessage }
  | { kind: 'reset'; value: ContextReset }
  | { kind: 'tools'; value: { key: string; at: string; tools: ToolActivity[] } };

const noThreads: ThreadBranch[] = [];

interface TranscriptProps {
  entries: TranscriptEntry[];
  /** Tool steps of a routine run, folded into that run's entry. */
  routineSteps: Map<string, ToolActivity[]>;
  turnStatuses: Record<string, SessionStatus>;
  /** The running turn, if any. */
  activeTurnId: string | undefined;
  /** Key of the assistant message still being written. */
  streamingKey: string | null;
  sessionId: string | null;
  threadable: boolean;
  botName: string;
  providerName: string;
  annotations: MessageAnnotation[];
  threads: ThreadBranch[];
  issueReports: IssueReport[];
  locale: Locale;
  t: Translate;
  onArtifact: (path: string) => void;
  onReply: (reference: { eventId: number; text: string }) => void;
  onThread: (target: ThreadTarget) => void;
  onReport: (eventId: number) => void;
}

/**
 * The conversation's messages and tool steps. Memoized: every prop is stable while the user types or resizes a pane, so
 * the transcript (large tool outputs, rendered markdown) is not rebuilt per keystroke or per drag frame.
 */
export const Transcript = memo(function Transcript({ entries, routineSteps, turnStatuses, activeTurnId, streamingKey, sessionId, threadable, botName, providerName, annotations, threads, issueReports, locale, t, onArtifact, onReply, onThread, onReport }: TranscriptProps) {
  const annotationsByEvent = useMemo(() => new Map(annotations.map(item => [item.eventId, item])), [annotations]);
  const issuesByEvent = useMemo(() => new Map(issueReports.map(item => [item.eventId, item])), [issueReports]);
  const threadsByRoot = useMemo(() => {
    const grouped = new Map<number, ThreadBranch[]>();
    for (const thread of threads) if (thread.parentSessionId === sessionId) grouped.set(thread.rootEventId, [...(grouped.get(thread.rootEventId) ?? []), thread]);
    return grouped;
  }, [threads, sessionId]);
  let previousAt = 0;
  return <>
    {entries.map(entry => {
              if (entry.kind === 'reset') {
                previousAt = Date.parse(entry.value.at);
                const summarized = entry.value.summarized;
                const size = (tokens: number) => `${Math.round(tokens / 1000).toLocaleString(locale)}k`;
                return <p className="date-separator context-reset" role="note" key={entry.value.key}><time dateTime={entry.value.at}>{dayLabel(previousAt, locale, t)}</time>{summarized
                  ? t(`맥락을 요약했습니다 (${size(summarized.beforeTokens)}${summarized.afterTokens !== undefined ? ` → ${size(summarized.afterTokens)}` : ''} 토큰) — 이전 세부 내용은 요약으로만 기억합니다`, `Context summarized (${size(summarized.beforeTokens)}${summarized.afterTokens !== undefined ? ` → ${size(summarized.afterTokens)}` : ''} tokens) — earlier details are remembered only as a summary`)
                  : t('새 맥락으로 시작 · 이전 대화는 화면에만 남고 AI는 기억하지 않음', 'Fresh context — earlier messages stay on screen, but the model no longer remembers them')}</p>;
              }
              const at = Date.parse(entry.value.at);
              const separator = !previousAt || new Date(previousAt).toDateString() !== new Date(at).toDateString() || at - previousAt > 3_600_000 ? dayLabel(at, locale, t) : '';
              previousAt = at;
              // A routine run shows as its name; the instructions it sent the bot stay folded.
              if (entry.kind === 'message' && entry.value.role === 'user' && entry.value.source === 'routine') {
                const routineItem = <details id={`message-${entry.value.order}`} key={`message:${entry.value.key}`} className="routine-run">
                  <summary><Icon name={activeTurnId === entry.value.turnId ? 'loading' : 'clock'} size={12} /><span>{entry.value.label ? `${t('자동화', 'Routine')} · ${entry.value.label}` : t('자동화 실행', 'Routine run')}</span><time dateTime={entry.value.at}>{new Date(entry.value.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time></summary>
                  <div className="message-text">{entry.value.text}</div>
                  {(() => {
                    const steps = routineSteps.get(entry.value.turnId);
                    if (!steps) return null;
                    return steps.length === 1
                      ? <InlineTool tool={steps[0]!} turnStatus={turnStatuses[entry.value.turnId]} activeTurnId={activeTurnId} t={t} locale={locale} sessionId={sessionId ?? undefined} onArtifact={onArtifact} />
                      : <ToolGroup tools={steps} turnStatuses={turnStatuses} activeTurnId={activeTurnId} t={t} locale={locale} sessionId={sessionId ?? undefined} onArtifact={onArtifact} />;
                  })()}
                </details>;
                return separator ? [<p className="date-separator" key={`date:${entry.kind}:${entry.value.key}`}><time dateTime={entry.value.at}>{separator}</time></p>, routineItem] : routineItem;
              }
              const item = entry.kind === 'tools'
                ? entry.value.tools.length === 1
                  ? <InlineTool key={`tool:${entry.value.key}`} tool={entry.value.tools[0]!} turnStatus={turnStatuses[entry.value.tools[0]!.turnId]} activeTurnId={activeTurnId} t={t} locale={locale} sessionId={sessionId ?? undefined} onArtifact={onArtifact} />
                  : <ToolGroup key={`tools:${entry.value.key}`} tools={entry.value.tools} turnStatuses={turnStatuses} activeTurnId={activeTurnId} t={t} locale={locale} sessionId={sessionId ?? undefined} onArtifact={onArtifact} />
                : <article id={`message-${entry.value.order}`} tabIndex={-1} key={`message:${entry.value.key}`} className={`message ${entry.value.role}${entry.value.role === 'user' && entry.value.source ? ' incoming' : ''}`}>
                  {entry.value.role === 'error' && <Icon name="error" className="message-error-icon" size={16} />}
                  <div className="message-body">
                    {entry.value.role === 'user' && entry.value.source && entry.value.source !== 'mail' && <span className="message-source">{sourceLabel(entry.value.source, t)}</span>}
                    <div className="message-meta sr-only"><span>{entry.value.role === 'user' ? entry.value.source ? sourceLabel(entry.value.source, t) : t('나', 'You') : entry.value.role === 'error' ? t('실행 오류', 'Execution error') : botName || providerName}</span><time dateTime={entry.value.at}>{new Date(entry.value.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time></div>
                    {(() => {
                      const sent = entry.value.role === 'user' ? splitAttachments(entry.value.text) : undefined;
                      const content = entry.value.role === 'assistant' ? <MessageMarkdown className="message-content markdown" text={entry.value.text} sessionId={sessionId} onArtifact={onArtifact} streaming={entry.value.key === streamingKey} t={t} />
                        : entry.value.role === 'user' && entry.value.source === 'mail' ? <IncomingMessage text={entry.value.text} t={t} />
                        : sent?.names.length && sessionId ? <>
                          <MessageAttachments sessionId={sessionId} names={sent.names} onOpen={onArtifact} />
                          {sent.text.trim() && <div className="message-content message-text">{sent.text}</div>}
                        </>
                        : <div className="message-content message-text">{entry.value.text}</div>;
                      if (!sessionId) return content;
                      if (entry.value.role === 'error') return <ErrorActions text={entry.value.text} at={entry.value.at} bubble={content} issue={issuesByEvent.get(entry.value.order)} locale={locale} onReport={() => onReport(entry.value.order)} t={t} />;
                      const shown = entry.value.role === 'user' ? messagePreviewText(entry.value.text) : entry.value.text;
                      return <MessageActions text={shown} at={entry.value.at} side={entry.value.role === 'user' ? 'start' : 'end'} bubble={content} annotation={annotationsByEvent.get(entry.value.order)} threads={threadsByRoot.get(entry.value.order) ?? noThreads} threadable={threadable} locale={locale} onReply={() => onReply({ eventId: entry.value.order, text: shown })} onThread={() => onThread({ kind: 'new', rootEventId: entry.value.order, rootText: shown, rootRole: entry.value.role === 'user' ? 'user' : 'assistant' })} onOpenThread={thread => onThread({ kind: 'open', thread })} t={t} />;
                    })()}
                  </div>
                </article>;
              return separator ? [<p className="date-separator" key={`date:${entry.kind}:${entry.value.key}`}><time dateTime={entry.value.at}>{separator}</time></p>, item] : item;
            })}
  </>;
});
