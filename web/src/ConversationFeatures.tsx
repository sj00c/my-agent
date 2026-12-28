import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { MessageAnnotation, ProductBot } from '../../shared/product';
import type { Skill } from '../../shared/automation';
import type { ThreadBranch } from '../../shared/threads';
import type { IssueReport } from '../../shared/issues';
import type { FormatKind } from './composer-format';
import { Icon, type IconName } from './Icon';
import { artifactContentUrl } from '../../shared/artifacts';
import { isImageName } from '../../shared/attachments';
import type { Locale, Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import { openActivity, watchFeatures } from './activity';
import { useEscapeLayer } from './escapeStack';
import { InlineApprovalCard, type ApprovalRequest } from './ApprovalPanel';
import type { PageCommentDraft } from './page-comments';
import { useSkillCandidates } from './skill-candidates';

/**
 * Pending approvals and message annotations of one conversation. Nothing polls: approvals reload when the session stream
 * reports an approval event (`pendingKey` changes) or the server announces an 'approvals' change for this session,
 * annotations when the user sends a message (`userCount`) or the server announces a 'product' change for it.
 * State is cleared only when the conversation changes, so cards stay mounted (and keep unsaved edits) across reloads.
 */
export function useConversationFeatures(sessionId: string | null, pendingKey: string, userCount: number) {
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [approvalContext, setApprovalContext] = useState<{ botName?: string; autoReview?: boolean }>({});
  const [annotations, setAnnotations] = useState<MessageAnnotation[]>([]);
  const [approvalRevision, setApprovalRevision] = useState(0);
  const [annotationRevision, setAnnotationRevision] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => { setApprovals([]); setApprovalContext({}); setAnnotations([]); setError(''); }, [sessionId]);
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    api<{ requests: ApprovalRequest[]; botName?: string; policy?: { autoReview?: boolean } }>(`/api/approvals?sessionId=${encodeURIComponent(sessionId)}`, { signal: controller.signal })
      .then(approval => {
        // One card per request id: a repeated id (same request listed twice) keeps its latest state.
        setApprovals([...new Map(approval.requests.filter(item => item.status === 'pending').map(item => [item.id, item])).values()]);
        setApprovalContext({ botName: approval.botName, autoReview: approval.policy?.autoReview });
        setError('');
      })
      .catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [sessionId, pendingKey, approvalRevision]);
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    api<{ annotations: MessageAnnotation[] }>(`/api/product/bots/${encodeURIComponent(sessionId)}/annotations`, { signal: controller.signal })
      .then(annotation => { setAnnotations(annotation.annotations); setError(''); })
      .catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [sessionId, userCount, annotationRevision]);
  useEffect(() => {
    if (!sessionId) return;
    return watchFeatures((topic, id) => {
      if (id !== undefined && id !== sessionId) return;
      if (topic === 'approvals') setApprovalRevision(value => value + 1);
      else if (topic === 'product') setAnnotationRevision(value => value + 1);
    }, () => { setApprovalRevision(value => value + 1); setAnnotationRevision(value => value + 1); });
  }, [sessionId]);
  const refresh = useCallback(() => setApprovalRevision(value => value + 1), []);
  return { approvals, approvalContext, annotations, error, refresh };
}

export const InlineApprovals = memo(function InlineApprovals({ sessionId, requests, botName, autoReview, onChange, t }: { sessionId: string; requests: ApprovalRequest[]; botName?: string; autoReview?: boolean; onChange: () => void; t: Translate }) {
  return <>{requests.map(request => <InlineApprovalCard key={request.id} sessionId={sessionId} request={request} botName={botName} autoReview={autoReview} onChange={onChange} t={t} />)}</>;
});

/**
 * The message hover tray: one 24px "more" button beside the bubble, vertically centred on it — never over neighbouring messages.
 * Reply, thread and copy live in "more", which opens with the message's date and time.
 * Thread links and reply references stay visible under the bubble.
 */
export function MessageActions({ text, at, side, bubble, annotation, threads, threadable, locale, onReply, onThread, onOpenThread, t }: { text: string; at: string; side: 'start' | 'end'; bubble: ReactNode; annotation?: MessageAnnotation; threads: ThreadBranch[]; threadable: boolean; locale: Locale; onReply: () => void; onThread: () => void; onOpenThread: (thread: ThreadBranch) => void; t: Translate }) {
  const [error, setError] = useState('');
  const { open, setOpen, tray, flip } = useTray<'more'>();
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); }).catch(cause => setError(errorMessage(cause))); setOpen(null); };
  const item = (icon: IconName, label: string, run: () => void) => <button type="button" role="menuitem" onClick={() => { setOpen(null); run(); }}><Icon name={icon} size={16} /><span>{label}</span></button>;
  return <>
    <div className="message-bubble">
      {bubble}
      <div ref={tray} className={`message-tools ${side}${open ? ' open' : ''}${flip ? ' flip' : ''}`} role="toolbar" aria-label={t('메시지 도구', 'Message tools')}>
        <button type="button" aria-haspopup="menu" aria-expanded={open === 'more'} aria-label={t('메시지 작업 더 보기', 'More message actions')} title={copied ? t('복사됨', 'Copied') : t('더 보기', 'More')} onClick={() => setOpen(value => value === 'more' ? null : 'more')}><Icon name={copied ? 'check' : 'dots-3-horizontal'} size={16} /></button>
        {open === 'more' && <div className="message-more-menu" role="menu" aria-label={t('메시지 작업', 'Message actions')}>
          <MessageTime at={at} locale={locale} />
          {item('arrow-bend-up-left', t('답장', 'Reply'), onReply)}
          {threadable && item('chat-bubbles', t('스레드 만들기', 'Create thread'), onThread)}
          {item('copy', t('복사', 'Copy'), copy)}
        </div>}
      </div>
    </div>
    {threads.length > 0 && <div className="message-threads" aria-label={t('이 메시지의 스레드', 'Threads on this message')}>{threads.map((thread, index) => <button type="button" key={thread.id} onClick={() => onOpenThread(thread)}><Icon name="chat-bubbles" size={12} />{t(`스레드 ${index + 1}`, `Thread ${index + 1}`)}<small>{new Date(thread.createdAt).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</small></button>)}</div>}
    {annotation?.replyTo && <a className="reply-link" href={`#message-${annotation.replyTo}`}><Icon name="arrow-bend-up-left" size={12} />{t('답장 대상', 'Reply to')} #{annotation.replyTo}</a>}
    {error && <p role="alert" className="feature-error">{error}</p>}
  </>;
}

/**
 * Open state of a message's hover tray: an outside press or Escape closes it. `flip` is true when the popup, opened
 * rightwards from the tray, would run past the chat's right edge (a wide answer in a narrow window); it then opens leftwards.
 */
function useTray<T extends string>() {
  const [open, setOpen] = useState<T | null>(null);
  const [flip, setFlip] = useState(false);
  const tray = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const popup = open ? tray.current?.querySelector<HTMLElement>('.message-more-menu') : null;
    const edge = tray.current?.closest('.chat-scroll')?.getBoundingClientRect().right ?? window.innerWidth;
    setFlip(Boolean(popup && tray.current!.getBoundingClientRect().left + popup.offsetWidth > edge));
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !tray.current?.contains(event.target)) setOpen(null); };
    window.addEventListener('pointerdown', outside);
    return () => window.removeEventListener('pointerdown', outside);
  }, [open]);
  useEscapeLayer(open !== null, () => setOpen(null), 'menu');
  return { open, setOpen, tray, flip };
}

/** First line of a message's "more" menu: when it was sent, to the minute. */
function MessageTime({ at, locale }: { at: string; locale: Locale }) {
  return <p className="message-more-time" role="none"><Icon name="clock" size={14} /><time dateTime={at}>{new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}</time></p>;
}

/** The hover tray of an error message: its time, sending it to GitHub as an issue (or opening the issue it became), and copy. */
export function ErrorActions({ text, at, bubble, issue, locale, onReport, t }: { text: string; at: string; bubble: ReactNode; issue?: IssueReport; locale: Locale; onReport: () => void; t: Translate }) {
  const { open, setOpen, tray, flip } = useTray<'more'>();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const copy = () => { void navigator.clipboard.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); }).catch(cause => setError(errorMessage(cause))); };
  const item = (icon: IconName, label: string, run: () => void) => <button type="button" role="menuitem" onClick={() => { setOpen(null); run(); }}><Icon name={icon} size={16} /><span>{label}</span></button>;
  const issueLabel = issue && t(`이슈 #${issue.number}`, `Issue #${issue.number}`);
  return <>
    <div className="message-bubble">
      {bubble}
      <div ref={tray} className={`message-tools end${open ? ' open' : ''}${flip ? ' flip' : ''}`} role="toolbar" aria-label={t('메시지 도구', 'Message tools')}>
        <button type="button" aria-haspopup="menu" aria-expanded={open === 'more'} aria-label={t('메시지 작업 더 보기', 'More message actions')} title={copied ? t('복사됨', 'Copied') : t('더 보기', 'More')} onClick={() => setOpen(value => value ? null : 'more')}><Icon name={copied ? 'check' : 'dots-3-horizontal'} size={16} /></button>
        {open === 'more' && <div className="message-more-menu" role="menu" aria-label={t('메시지 작업', 'Message actions')}>
          <MessageTime at={at} locale={locale} />
          {issue
            ? item('link-external', t(`${issueLabel} 열기`, `Open ${issueLabel}`), () => { window.open(issue.url, '_blank', 'noopener,noreferrer'); })
            : item('bug', t('GitHub 이슈로 등록', 'Report as GitHub issue'), onReport)}
          {item('copy', t('복사', 'Copy'), copy)}
        </div>}
      </div>
    </div>
    {issue && <a className="reply-link" href={issue.url} target="_blank" rel="noopener noreferrer"><Icon name="bug" size={12} />{issue.duplicate ? t(`${issueLabel}에 댓글로 등록됨`, `Added to ${issueLabel} as a comment`) : t(`${issueLabel}로 등록됨`, `Reported as ${issueLabel}`)}</a>}
    {error && <p role="alert" className="feature-error">{error}</p>}
  </>;
}

export type ComposerPicker = 'bots' | 'skills';
/** @bot handoff and /skill pickers: opened from the composer + menu or by typing `@` / `/`. */
export function ComposerPickers({ sessionId, bots, draft, revision, open, onOpenChange, onDraft, onRecipient, onSkills, t }: { sessionId: string; bots: ProductBot[]; draft: string; revision: number; open: ComposerPicker | null; onOpenChange: (value: ComposerPicker | null) => void; onDraft: (value: string) => void; onRecipient: (id: string) => void; onSkills: (skills: Skill[]) => void; t: Translate }) {
  const { skills, unavailable, probingIds, loading, error, sessionId: responseSessionId } = useSkillCandidates(sessionId);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => onSkills(skills), [onSkills, skills, revision]);
  const typed = draft.match(/(?:^|\s)([@/])([^\s]*)$/);
  const mode = open ?? (dismissed === draft ? null : typed?.[1] === '@' ? 'bots' : typed?.[1] === '/' ? 'skills' : null);
  const query = open ? '' : typed?.[2].toLowerCase() ?? '';
  const matchingBots = bots.filter(bot => bot.id !== sessionId && `${bot.title} ${bot.profile.label}`.toLowerCase().includes(query));
  const currentResponse = responseSessionId === sessionId;
  const matchingSkills = (currentResponse ? skills : []).filter(skill => skill.name.includes(query));
  const probing = new Set(currentResponse ? probingIds : []);
  const unavailableEntries = Object.entries(currentResponse ? unavailable : {});
  const currentLoading = loading || !currentResponse;
  const currentError = currentResponse ? error : '';
  const command = /^\s*\/[a-z][a-z0-9-]*(?=\s|$)/.exec(draft)?.[0].trim();
  const blocked = command && unavailableEntries.find(([, reason]) => reason.startsWith(`${command}:`))?.[1];
  const hint = command && !skills.some(skill => `/${skill.name}` === command)
    ? currentLoading ? t('스킬 확인 중…', 'Checking skill…') : currentError || blocked || t('미등록 명령 · 일반 텍스트로 전송', 'Unknown command · sent as plain text')
    : null;
  const close = () => { onOpenChange(null); setDismissed(draft); };
  useEscapeLayer(Boolean(mode), () => { close(); document.getElementById('composer')?.focus(); }, 'menu', false);
  useEffect(() => {
    if (!mode) return;
    const keydown = (event: KeyboardEvent) => {
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && (document.activeElement?.id === 'composer' || menu.current?.contains(document.activeElement))) {
        const buttons = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[data-choice]') ?? []);
        if (!buttons.length) return;
        event.preventDefault();
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });
  if (!mode) return hint ? <span className="skill-command-hint" role="status">{hint}</span> : null;
  return <div className="composer-picker-menu" ref={menu} role="dialog" aria-label={mode === 'bots' ? t('이 봇에게 전달', 'Hand off to bot') : t('스킬 선택', 'Choose skill')}>
    <header><Icon name={mode === 'bots' ? 'at' : 'skills'} size={14} /><span>{mode === 'bots' ? t('이 봇에게 전달', 'Hand off to bot') : t('스킬 선택', 'Choose skill')}</span><button type="button" className="sand-icon-button" aria-label={t('닫기', 'Close')} onClick={close}><Icon name="close" size={14} /></button></header>
    {mode === 'bots' ? matchingBots.map(bot => <button data-choice type="button" key={bot.id} onClick={() => { onRecipient(bot.id); if (typed) onDraft(draft.slice(0, draft.length - typed[0].length)); close(); document.getElementById('composer')?.focus(); }}>{bot.profile.label || bot.title}</button>) : matchingSkills.map(skill => <button data-choice type="button" key={skill.id} onClick={() => { const prefix = typed ? draft.slice(0, draft.length - typed[0].length).trim() : draft.trim(); onDraft(`/${skill.name} ${prefix}`); onOpenChange(null); document.getElementById('composer')?.focus(); }}>/{skill.name}<small>{skill.instructions.split('\n', 1)[0].slice(0, 120)}</small>{probing.has(skill.id) && <small className="skill-probing">{t('Python 탐색 중 · 계속 선택 가능', 'Python probing · still selectable')}</small>}</button>)}
    {mode === 'skills' && currentLoading && <p role="status">{t('불러오는 중…', 'Loading…')}</p>}
    {mode === 'skills' && !currentLoading && !currentError && matchingSkills.length === 0 && <p>{hint || t('일치하는 스킬 없음 · 봇 정보 > 스킬 탭에서 추가', 'No matching skills. Add one in the bot’s Skills tab.')}</p>}
    {mode === 'skills' && unavailableEntries.length > 0 && <details className="skill-candidate-unavailable"><summary>{t(`사용할 수 없는 스킬 ${unavailableEntries.length}개`, `${unavailableEntries.length} unavailable skill(s)`)}</summary><ul>{unavailableEntries.map(([id, reason]) => <li key={id}><span>{reason}</span></li>)}</ul></details>}
    {mode === 'bots' && matchingBots.length === 0 && <p>{t('일치하는 다른 봇 없음', 'No other matching bots.')}</p>}
    {currentError && <p role="alert">{currentError}</p>}
  </div>;
}

interface QueueJob { turnId: string; text: string; status: 'queued' | 'running'; options: { mode?: string } }
export function QueueStatus({ sessionId, revision, t }: { sessionId: string; revision: number; t: Translate }) {
  const [jobs, setJobs] = useState<QueueJob[]>([]);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [cancelling, setCancelling] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const load = () => { void api<{ jobs: QueueJob[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/queue`, { signal: controller.signal }).then(value => { setJobs(value.jobs); setError(''); }).catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)); }); };
    load();
    // 'queue' changes cover enqueue, cancel and finish; the activity frame of the 'queue' event covers a job starting.
    const stream = openActivity();
    stream.onopen = load;
    stream.onmessage = message => {
      try {
        const data: unknown = JSON.parse(message.data);
        if (data && typeof data === 'object' && 'sessionId' in data && data.sessionId === sessionId && 'event' in data && data.event && typeof data.event === 'object' && 'type' in data.event && data.event.type === 'queue') load();
      } catch { /* Ignore malformed frames. */ }
    };
    stream.addEventListener('feature', event => {
      try {
        const data: unknown = JSON.parse(event.data);
        if (data && typeof data === 'object' && 'topic' in data && data.topic === 'queue' && (!('sessionId' in data) || data.sessionId === undefined || data.sessionId === sessionId)) load();
      } catch { /* Ignore malformed frames. */ }
    });
    return () => { controller.abort(); stream.close(); };
  }, [sessionId, revision, refresh]);
  const running = jobs.some(job => job.status === 'running');
  return <div className="queue-status" aria-live="polite">{jobs.filter(job => job.status === 'queued').map(job => <div key={job.turnId}><Icon name="hourglass" size={14} /><span>{job.options.mode === 'interrupt' ? t('현재 실행을 중단한 뒤 전달', 'Waiting to interrupt') : running ? t('현재 실행이 끝나면 전달', 'Sent when the current run ends') : t('실행 순서를 기다리는 중', 'Waiting for a free slot')}: {job.text}</span><button type="button" className="sand-icon-button" disabled={Boolean(cancelling)} aria-label={t('대기 메시지 취소', 'Cancel queued message')} title={t('대기 메시지 취소', 'Cancel queued message')} onClick={() => { setCancelling(job.turnId); void api(`/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(job.turnId)}`, { method: 'DELETE' }).then(() => setRefresh(value => value + 1)).catch(cause => setError(errorMessage(cause))).finally(() => setCancelling('')); }}><Icon name={cancelling === job.turnId ? 'loading' : 'close'} size={14} /></button></div>)}{error && <p role="alert">{error}</p>}</div>;
}

const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';
const formatButtons: { kind: FormatKind; icon: IconName; ko: string; en: string; keys: string }[] = [
  { kind: 'bold', icon: 'text-b', ko: '굵게', en: 'Bold', keys: `${shortcut}B` },
  { kind: 'italic', icon: 'text-italic', ko: '기울임', en: 'Italic', keys: `${shortcut}I` },
  { kind: 'code', icon: 'code', ko: '코드', en: 'Code', keys: `${shortcut}E` },
  { kind: 'link', icon: 'link', ko: '링크', en: 'Link', keys: `${shortcut}Shift+U` },
  { kind: 'quote', icon: 'quote', ko: '인용', en: 'Quote', keys: `${shortcut}Shift+9` },
  { kind: 'bullet', icon: 'list-bullets', ko: '글머리 목록', en: 'Bulleted list', keys: `${shortcut}Shift+8` },
  { kind: 'numbered', icon: 'list-numbers', ko: '번호 목록', en: 'Numbered list', keys: `${shortcut}Shift+7` },
];
/** Markdown formatting controls; mousedown is cancelled so the textarea keeps its selection. */
export function FormatToolbar({ disabled, onFormat, t }: { disabled: boolean; onFormat: (kind: FormatKind) => void; t: Translate }) {
  return <div className="format-toolbar" role="toolbar" aria-label={t('서식', 'Formatting')}>{formatButtons.map(({ kind, icon, ko, en, keys }) => <button key={kind} type="button" disabled={disabled} title={`${t(ko, en)} · ${keys}`} aria-label={`${t(ko, en)} (${keys})`} onMouseDown={event => event.preventDefault()} onClick={() => onFormat(kind)}><Icon name={icon} size={14} /></button>)}</div>;
}

export function ReferenceChips({ recipient, skill, onRemoveRecipient, onRemoveSkill, t }: { recipient?: string; skill?: { name: string; known: boolean }; onRemoveRecipient: () => void; onRemoveSkill: () => void; t: Translate }) {
  if (!recipient && !skill) return null;
  return <div className="reference-chips">
    {recipient && <span className="reference-chip"><Icon name="at" size={12} /><span>{t('전달 대상', 'Hand off to')}: <strong>{recipient}</strong></span><button type="button" onClick={onRemoveRecipient} aria-label={t('전달 취소', 'Cancel handoff')}><Icon name="close" size={12} /></button></span>}
    {skill && <span className={`reference-chip${skill.known ? '' : ' unknown'}`} title={skill.known ? t('메시지가 이 스킬의 지침으로 실행됩니다.', 'The message runs with this skill’s instructions.') : t('입력창에서 사용 가능 여부를 확인하세요.', 'Check availability in the composer.')}><Icon name="skills" size={12} /><span>{t('스킬', 'Skill')}: <strong>{skill.name}</strong>{!skill.known && ` · ${t('확인 필요', 'check availability')}`}</span><button type="button" onClick={onRemoveSkill} aria-label={t('스킬 참조 제거', 'Remove skill reference')}><Icon name="close" size={12} /></button></span>}
  </div>;
}

export interface AttachmentRef { id: string; name: string; size: number; status: 'pending' | 'failed' | 'attached'; error?: string }
/** Pictures show as thumbnails once uploaded (as they will in the sent message); other files as chips. */
export function AttachmentChips({ items, sessionId, onRemove, onRetry, t }: { items: AttachmentRef[]; sessionId?: string; onRemove: (id: string) => void; onRetry: (id: string) => void; t: Translate }) {
  if (!items.length) return null;
  return <ul className="attachment-chips" aria-label={t('다음 메시지에 첨부할 파일', 'Files attached to the next message')}>{items.map(item => item.status === 'attached' && sessionId && isImageName(item.name)
    ? <li key={item.id} className="attachment-thumb" title={item.name}>
      <img src={artifactContentUrl(sessionId, item.name)} alt={item.name} />
      <button type="button" onClick={() => onRemove(item.id)} aria-label={`${item.name}: ${t('첨부 목록에서 제거', 'Remove from attachments')}`} title={t('메시지 참조에서 제거 (업로드된 파일은 작업 공간에 남습니다)', 'Remove reference (the uploaded file stays in the workspace)')}><Icon name="close" size={12} /></button>
    </li>
    : <li key={item.id} className={`attachment-chip ${item.status}`} title={item.error || item.name}>
    <Icon name={item.status === 'pending' ? 'loading' : item.status === 'failed' ? 'warning' : 'file'} size={14} />
    <span className="attachment-name">{item.name}</span>
    <small>{item.status === 'pending' ? t('업로드 중', 'Uploading') : item.status === 'failed' ? item.error || t('실패', 'Failed') : `${Math.max(1, Math.round(item.size / 1024)).toLocaleString()} KB`}</small>
    {item.status === 'failed' && <button type="button" onClick={() => onRetry(item.id)} aria-label={`${item.name}: ${t('다시 업로드', 'Retry upload')}`} title={t('다시 업로드', 'Retry upload')}><Icon name="arrow-ccw" size={12} /></button>}
    {item.status !== 'pending' && <button type="button" onClick={() => onRemove(item.id)} aria-label={`${item.name}: ${t('첨부 목록에서 제거', 'Remove from attachments')}`} title={item.status === 'attached' ? t('메시지 참조에서 제거 (업로드된 파일은 작업 공간에 남습니다)', 'Remove reference (the uploaded file stays in the workspace)') : t('제거', 'Remove')}><Icon name="close" size={12} /></button>}
  </li>)}</ul>;
}

/** A send the server never accepted. Execution failures of accepted turns appear in the transcript instead. */
export interface FailedSend {
  id: string; sessionId: string; text: string; attachments: string[]; replyTo?: { eventId: number; text: string };
  recipient?: string; mode: 'queue' | 'interrupt'; pageComments?: PageCommentDraft[]; error: string; at: string;
}
export function FailedSendCards({ items, busy, recipientLabel, onResend, onEdit, onDelete, t, locale }: { items: FailedSend[]; busy: string; recipientLabel: (id: string) => string; onResend: (item: FailedSend) => void; onEdit: (item: FailedSend) => void; onDelete: (id: string) => void; t: Translate; locale: Locale }) {
  return <>{items.map(item => <article key={item.id} className="failed-send" aria-label={t('전송되지 않은 메시지', 'Message not sent')}>
    <p className="failed-send-text">{item.text}</p>
    <header><Icon name="warning" size={14} /><strong>{t('전송되지 않음', 'Not sent')}</strong><span>{t('봇에 전달되지 않음 · 작업은 시작되지 않았음', 'It never reached the agent. Unlike an execution error, nothing has run yet.')}</span><time dateTime={item.at}>{new Date(item.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time></header>
    {item.recipient && <p className="failed-send-meta">{t('전달 대상', 'Hand off to')}: {recipientLabel(item.recipient)}</p>}
    {item.replyTo && <p className="failed-send-meta">{t('답장', 'Reply')}: {item.replyTo.text.slice(0, 120)}</p>}
    {item.attachments.length > 0 && <p className="failed-send-meta">{t('첨부', 'Attachments')}: {item.attachments.join(', ')}</p>}
    <p className="failed-send-error">{item.error}</p>
    <div>
      <button type="button" className="sand-button" data-variant="ghost" disabled={Boolean(busy)} onClick={() => onResend(item)}><Icon name={busy === item.id ? 'loading' : 'arrow-ccw'} size={14} />{t('다시 보내기', 'Resend')}</button>
      <button type="button" className="sand-button" data-variant="ghost" disabled={Boolean(busy)} onClick={() => onEdit(item)}><Icon name="pencil" size={14} />{t('입력창에서 고치기', 'Edit in composer')}</button>
      <button type="button" className="sand-button" data-variant="ghost" disabled={Boolean(busy)} onClick={() => onDelete(item.id)}><Icon name="trash" size={14} />{t('삭제', 'Delete')}</button>
    </div>
  </article>)}</>;
}
