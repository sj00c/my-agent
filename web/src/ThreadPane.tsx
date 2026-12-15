import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { messagePreviewText } from '../../shared/attachments';
import type { ThreadBranch } from '../../shared/threads';
import { threadLimits } from '../../shared/threads';
import type { Provider } from '../../shared/types';
import { Icon } from './Icon';
import InlineTool, { hiddenTool } from './InlineTool';
import IssueDialog, { useIssueReports } from './IssueDialog';
import MessageMarkdown from './MessageMarkdown';
import type { Locale, Translate } from './shell-locale';
import { api, errorMessage, useSession } from './use-session';
import { useEscapeLayer } from './escapeStack';

export type ThreadTarget = { kind: 'new'; rootEventId: number; rootText: string; rootRole: 'user' | 'assistant' } | { kind: 'open'; thread: ThreadBranch };
const maxPromptLength = 32000;

export function ThreadPane({ parentId, parentTitle, provider, target, sendBlocker, spellCheck, onCreated, onBack, onClose, onOpenFull, onArtifact, t, locale }: {
  parentId: string; parentTitle: string; provider: Provider; target: ThreadTarget; sendBlocker: string; spellCheck: boolean;
  onCreated: (thread: ThreadBranch) => void; onBack: (rootEventId: number) => void; onClose: () => void; onOpenFull: (sessionId: string) => void;
  onArtifact: (sessionId: string, path: string) => void; t: Translate; locale: Locale;
}) {
  const branchId = target.kind === 'open' ? target.thread.branchSessionId : null;
  const rootEventId = target.kind === 'open' ? target.thread.rootEventId : target.rootEventId;
  const rootText = messagePreviewText(target.kind === 'open' ? target.thread.rootPreview : target.rootText);
  const { state, loading, error: loadError, acceptTurn, reload } = useSession(branchId, () => {});
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const lock = useRef(false);
  /** The "GitHub에 제보" turn the bot is writing the draft in, then the finished one whose draft is open. */
  const [reportTurn, setReportTurn] = useState<string | null>(null);
  const [issueTurn, setIssueTurn] = useState<string | null>(null);
  const issues = useIssueReports(branchId, 0);
  const issueByEvent = useMemo(() => new Map(issues.reports.map(report => [report.eventId, report])), [issues.reports]);
  const running = state.session?.status === 'running';
  const providerName = provider === 'codex' ? 'Codex' : 'Claude Agent';
  const transcript = useMemo(() => [
    ...state.messages.map(message => ({ kind: 'message' as const, value: message })),
    ...state.tools.map(tool => ({ kind: 'tool' as const, value: tool })),
  ].sort((a, b) => a.value.order - b.value.order), [state.messages, state.tools]);
  const lastMessage = state.messages.at(-1);
  const streamingKey = running && lastMessage?.role === 'assistant' && lastMessage.turnId === state.session?.activeTurnId ? lastMessage.key : null;
  const openArtifact = useCallback((path: string) => { if (branchId) onArtifact(branchId, path); }, [branchId, onArtifact]);
  useEffect(() => { setDraft(''); setError(''); lock.current = false; setSending(false); input.current?.focus(); }, [branchId, rootEventId]);
  useEffect(() => { if (!running) setStopping(false); }, [running]);
  const reportStatus = reportTurn ? state.turnStatuses[reportTurn] : undefined;
  useEffect(() => {
    if (!reportTurn || !reportStatus || reportStatus === 'running') return;
    if (reportStatus === 'completed') setIssueTurn(reportTurn);
    else setError(t('이슈 초안을 쓰지 못했습니다. 스레드의 오류를 확인하고 다시 누르세요.', 'The issue draft was not written. Check the thread for the error and try again.'));
    setReportTurn(null);
  }, [reportTurn, reportStatus, t]);
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }, [state.messages, state.tools]);

  useEscapeLayer(true, onClose, 'thread');

  async function send() {
    const text = draft;
    if (!text.trim() || lock.current) return;
    if (sendBlocker) { setError(sendBlocker); return; }
    if (text.length > maxPromptLength) { setError(t('메시지는 32,000자 이내로 입력해 주세요.', 'Messages must be at most 32,000 characters.')); return; }
    lock.current = true; setSending(true); setError('');
    try {
      if (target.kind === 'new') {
        const result = await api<{ thread: ThreadBranch; turnId: string; queued: boolean }>('/api/threads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parentId, rootEventId: target.rootEventId, text }) });
        setDraft('');
        onCreated(result.thread);
      } else {
        const result = await api<{ turnId: string; queued: boolean }>(`/api/sessions/${encodeURIComponent(target.thread.branchSessionId)}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, mode: 'queue' }) });
        if (!result.queued) acceptTurn(target.thread.branchSessionId, result.turnId);
        setDraft(current => current === text ? '' : current);
      }
    } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setSending(false); }
  }

  async function report() {
    if (!branchId || running || reportTurn || lock.current) return;
    if (sendBlocker) { setError(sendBlocker); return; }
    lock.current = true; setError('');
    try {
      const result = await api<{ turnId: string; queued: boolean }>('/api/issues/report-turn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: branchId }) });
      if (!result.queued) acceptTurn(branchId, result.turnId);
      setReportTurn(result.turnId);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; }
  }

  async function stop() {
    if (!branchId || stopping) return;
    setStopping(true); setError('');
    try { await api(`/api/sessions/${encodeURIComponent(branchId)}/stop`, { method: 'POST' }); }
    catch (cause) { setError(errorMessage(cause)); setStopping(false); }
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); void send(); }
  }

  return <aside className="thread-pane" aria-label={t('스레드', 'Thread')}>
    <header className="thread-heading">
      <Icon name="chat-bubbles" size={16} />
      <div><h2>{t('스레드', 'Thread')}</h2><small>{parentTitle}</small></div>
      {branchId && <button className="sand-icon-button" onClick={() => void report()} disabled={running || Boolean(reportTurn)} aria-label={t('GitHub에 제보', 'Report to GitHub')} title={t('GitHub에 제보: 봇이 이 스레드로 이슈 초안을 쓰고, 확인한 뒤 등록합니다', 'Report to GitHub: the bot drafts an issue from this thread for you to check and post')}><Icon name="bug" size={16} /></button>}
      {branchId && <button className="sand-icon-button" onClick={() => onOpenFull(branchId)} aria-label={t('독립 대화로 열기', 'Open as conversation')} title={t('독립 대화로 열기', 'Open as conversation')}><Icon name="link-external" size={16} /></button>}
      <button className="sand-icon-button" onClick={onClose} aria-label={t('스레드 닫기', 'Close thread')}><Icon name="close" size={16} /></button>
    </header>
    <button className="thread-back" onClick={() => onBack(rootEventId)}><Icon name="arrow-left" size={12} />{t('메인 대화의 원본 메시지로', 'Back to the original message')}</button>
    <blockquote className="thread-root"><span>{target.kind === 'new' ? (target.rootRole === 'user' ? t('나', 'You') : providerName) : t('원본 메시지', 'Original message')}</span>{rootText.length > threadLimits.rootPreviewChars ? `${rootText.slice(0, threadLimits.rootPreviewChars)}…` : rootText}</blockquote>
    <p className="thread-notice">{t(`새 ${providerName} 대화(같은 모델)로 실행되며, 원본 메시지까지의 최근 메시지 최대 ${threadLimits.contextMessages}개만 첫 요청의 맥락으로 전달됩니다. 파일, 도구 결과, 외부 작업은 복제되거나 되돌려지지 않으며 스레드는 별도의 빈 작업 공간을 씁니다.`, `Runs as a new ${providerName} conversation (same model). Only the last ${threadLimits.contextMessages} messages up to the original message are passed as context with the first request. Files, tool results and external effects are not copied or rolled back; the thread uses its own empty workspace.`)}</p>
    <div className="thread-scroll" ref={scroll}>
      {branchId && loading && <p className="thread-status" role="status"><Icon name="loading" size={14} />{t('스레드를 불러오는 중입니다.', 'Loading thread.')}</p>}
      {branchId && loadError && <div className="feature-error" role="alert">{loadError} <button className="text-button" onClick={reload}>{t('다시 불러오기', 'Reload')}</button></div>}
      {target.kind === 'new' && <p className="thread-status">{t('첫 답글을 보내면 스레드가 만들어집니다.', 'Send the first reply to create the thread.')}</p>}
      {branchId && transcript.filter(entry => entry.kind !== 'tool' || !hiddenTool(entry.value)).map(entry => entry.kind === 'tool'
        ? <InlineTool key={`tool:${entry.value.key}`} tool={entry.value} turnStatus={state.turnStatuses[entry.value.turnId]} activeTurnId={running ? state.session?.activeTurnId : undefined} t={t} locale={locale} sessionId={branchId} onArtifact={openArtifact} />
        : <article key={entry.value.key} className={`message ${entry.value.role}`}>
          {entry.value.role === 'error' && <Icon name="error" className="message-error-icon" size={16} />}
          <div className="message-body">
            <div className={`message-meta${entry.value.role === 'user' ? ' sr-only' : ''}`}><span>{entry.value.role === 'user' ? t('나', 'You') : entry.value.role === 'error' ? t('실행 오류', 'Execution error') : providerName}</span><time dateTime={entry.value.at}>{new Date(entry.value.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time></div>
            {entry.value.role === 'assistant' ? <MessageMarkdown className="message-content markdown" text={entry.value.text} sessionId={branchId} onArtifact={openArtifact} streaming={entry.value.key === streamingKey} t={t} /> : <div className="message-content message-text">{entry.value.text}</div>}
            {issueByEvent.get(entry.value.order) && <a className="reply-link" href={issueByEvent.get(entry.value.order)!.url} target="_blank" rel="noopener noreferrer"><Icon name="bug" size={12} />{t(`이슈 #${issueByEvent.get(entry.value.order)!.number}로 등록됨`, `Reported as issue #${issueByEvent.get(entry.value.order)!.number}`)}</a>}
          </div>
        </article>)}
      {running && <p className="thread-status" role="status"><Icon name="loading" size={14} />{stopping ? t('실행을 중지하고 있습니다', 'Stopping execution') : reportTurn ? t('GitHub 이슈 초안을 쓰는 중', 'Writing the GitHub issue draft') : state.statusMessage || t('응답 중', 'Responding')}</p>}
    </div>
    {error && <p className="feature-error thread-error" role="alert">{error}</p>}
    <form className="thread-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
      <label className="sr-only" htmlFor="thread-composer">{t('스레드 답글', 'Thread reply')}</label>
      <textarea id="thread-composer" ref={input} value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={keyDown} rows={2} maxLength={maxPromptLength} spellCheck={spellCheck} disabled={sending || Boolean(branchId && loading)} placeholder={target.kind === 'new' ? t('스레드에 답글 달기', 'Reply in thread') : running ? t('추가 지시는 현재 실행 후 처리됩니다.', 'Additional instructions run after the current turn.') : t('스레드에 이어서 쓰기', 'Continue the thread')} />
      <div>
        {running && <button type="button" className="send-button stop-button" onClick={() => void stop()} disabled={stopping} aria-label={t('스레드 실행 중지', 'Stop thread run')}>{stopping ? <Icon name="loading" size={16} /> : <Icon name="stop" size={14} filled />}</button>}
        <button type="submit" className="send-button" disabled={!draft.trim() || sending} aria-label={t('스레드에 보내기', 'Send to thread')}>{sending ? <Icon name="loading" size={16} /> : <Icon name="arrow-up" size={16} />}</button>
      </div>
    </form>
    {issueTurn && branchId && <IssueDialog key={issueTurn} sessionId={branchId} source={{ kind: 'reply', turnId: issueTurn }} onClose={() => setIssueTurn(null)} onReported={report => { issues.add(report); setIssueTurn(null); }} t={t} />}
  </aside>;
}
