import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { PAGE_ACTION_MESSAGE, PAGE_COMMENT_MODE_MESSAGE, PAGE_COMMENT_TEXT_MAX, PAGE_COMMENTS_MAX, PAGE_PART_MESSAGE, ROUTINE_MISSING, type Page, type PageButton } from '../../shared/pages';
import { addPageComment, pageCommentCount } from './page-comments';
import { visualThemeMessage, type VisualFrameMessage } from '../../shared/artifacts';
import { watchFeatures } from './activity';
import { CabinetOpenButtons } from './CabinetPanel';
import { currentColorTheme, useColorTheme } from './color-theme';
import { useEscapeLayer } from './escapeStack';
import { Icon } from './Icon';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './cabinet.css';

const moment = (iso: string, locale: string) => new Date(iso).toLocaleString(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export const pageVisualUrl = (id: string, version: number, theme: string) => `/api/pages/${encodeURIComponent(id)}/visual?theme=${theme}&v=${version}`;

/**
 * A 맞춤 화면 in a modal: the page runs in the same opaque-origin sandbox as visual documents (scripts only, no network,
 * no access to this app); the trusted header around it carries the title, when and by whom it was last updated, and the
 * links back to the 서류함.
 */
export function PageView({ pageId, t, locale, onClose }: { pageId: string; t: Translate; locale: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const theme = useColorTheme();
  const [initialTheme] = useState(currentColorTheme);
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const load = useCallback(() => api<{ page: Page }>(`/api/pages/${encodeURIComponent(pageId)}`).then(result => { setPage(result.page); setError(''); }).catch(reason => setError(errorMessage(reason))), [pageId]);
  useEffect(() => {
    const element = dialog.current, previous = document.activeElement;
    element?.showModal();
    void load();
    return () => { element?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [load]);
  const [commenting, setCommenting] = useState(false);
  const [picked, setPicked] = useState<{ partId: string; excerpt: string; label: string } | null>(null);
  const looking = useRef(false);
  useEscapeLayer(true, () => { if (editing) setEditing(false); else if (commenting) setCommenting(false); else onClose(); }, 'dialog');
  const sendMode = useCallback(() => frame.current?.contentWindow?.postMessage({ type: PAGE_COMMENT_MODE_MESSAGE, on: commenting }, '*'), [commenting]);
  useEffect(sendMode, [sendMode]);
  // ⌘/Ctrl+Shift+C toggles comment mode while the focus is in the app (keys typed inside the page stay in the page).
  useEffect(() => {
    if (!page?.sessionId) return;
    const onKey = (event: KeyboardEvent) => { if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'c') { event.preventDefault(); setCommenting(value => !value); } };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [page?.sessionId]);
  // A picked part counts only from this frame, while the user is in it, in comment mode, one check at a time; its label comes from the server, never from the page.
  useEffect(() => {
    if (!commenting) return;
    const onMessage = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (event.source !== frame.current?.contentWindow || document.activeElement !== frame.current || picked || looking.current) return;
      if (!data || typeof data !== 'object' || !('type' in data) || data.type !== PAGE_PART_MESSAGE) return;
      if (!('partId' in data) || typeof data.partId !== 'string' || !('excerpt' in data) || typeof data.excerpt !== 'string') return;
      const { partId, excerpt } = data;
      looking.current = true;
      void api<{ label: string }>(`/api/pages/${encodeURIComponent(pageId)}/parts/${encodeURIComponent(partId)}?excerpt=${encodeURIComponent(excerpt)}`)
        .then(result => { setError(''); setPicked({ partId, excerpt, label: result.label }); })
        .catch(reason => setError(errorMessage(reason)))
        .finally(() => { looking.current = false; });
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, [commenting, picked, pageId]);
  const [pressing, setPressing] = useState<PageButton | null>(null);
  const [notice, setNotice] = useState('');
  const lastPress = useRef(0);
  // A press from the page counts only from its own frame, while the user is in it and not in comment mode, one per 2 s,
  // with no confirm open, and for one of the page's recorded buttons; anything else is dropped without a word.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (!page || commenting || event.source !== frame.current?.contentWindow || document.activeElement !== frame.current) return;
      if (!data || typeof data !== 'object' || !('type' in data) || data.type !== PAGE_ACTION_MESSAGE || !('actionId' in data)) return;
      const action = page.actions.find(item => item.id === data.actionId);
      if (!action || pressing || Date.now() - lastPress.current < 2000 || !page.sessionId) return;
      lastPress.current = Date.now();
      if (action.routineName === null) { setNotice(''); setError(ROUTINE_MISSING); return; }
      setPressing(action);
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, [page, pressing, commenting]);
  async function run(action: PageButton) {
    setPressing(null);
    try {
      await api(`/api/pages/${encodeURIComponent(pageId)}/actions/${encodeURIComponent(action.id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: true }) });
      setError(''); setNotice(t(`자동화 "${action.routineName}"을 시작했습니다. 승인 요청이 오면 확인하세요.`, `Started routine "${action.routineName}". Check for its approval request.`));
    } catch (reason) { setNotice(''); setError(errorMessage(reason)); }
  }
  const sendTheme = useCallback(() => {
    const message: VisualFrameMessage = { type: visualThemeMessage, theme };
    frame.current?.contentWindow?.postMessage(message, '*');
  }, [theme]);
  useEffect(sendTheme, [sendTheme]);

  async function rename(event: FormEvent) {
    event.preventDefault();
    const next = title.trim();
    if (!page || !next || next === page.title) { setEditing(false); return; }
    try {
      const result = await api<{ page: Page }>(`/api/pages/${encodeURIComponent(page.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: next }) });
      setPage(result.page); setEditing(false); setError('');
    } catch (reason) { setError(errorMessage(reason)); }
  }

  const by = page?.updatedBy.startsWith('routine:') ? t('자동화', 'routine') : page?.ownerTitle;
  // Portalled to <body>: opened from the 서류함 it would otherwise sit inside the plugins dialog and pick up its styles.
  return createPortal(<dialog ref={dialog} className="modal page-modal" aria-label={page?.title ?? t('맞춤 화면', 'Page')} onCancel={event => event.preventDefault()}>
    <div className="modal-heading page-heading">
      <div>
        {editing ? <form onSubmit={event => void rename(event)}>
          <input className="text-input" value={title} maxLength={80} autoFocus aria-label={t('화면 제목', 'Page title')} onChange={event => setTitle(event.target.value)} onBlur={event => void rename(event)} />
        </form> : <h2><button type="button" className="page-title" title={t('눌러서 제목 바꾸기', 'Click to rename')} disabled={!page} onClick={() => { setTitle(page?.title ?? ''); setEditing(true); }}>{page?.title ?? t('맞춤 화면', 'Page')}</button></h2>}
        {page && <p className="page-meta">
          {t(`갱신 ${moment(page.updatedAt, locale)} · v${page.version} · ${by}`, `Updated ${moment(page.updatedAt, locale)} · v${page.version} · ${by}`)}
          {page.requestTitle && <> · {t('관련 요청', 'Related request')}: {page.requestTitle}</>}
          {!page.sessionId && <> · {t('봇이 삭제되어 버튼이 꺼짐', 'Bot deleted; buttons are off')}</>}
        </p>}
      </div>
      <div className="page-heading-actions">
        {page?.sessionId && page.file && <button className={`button secondary${commenting ? ' active' : ''}`} type="button" aria-pressed={commenting} title={t('의견 달 부분 고르기 (⌘/Ctrl+Shift+C)', 'Pick a part to comment on (⌘/Ctrl+Shift+C)')} onClick={() => setCommenting(value => !value)}>{commenting ? t('의견 달기 끝', 'Done commenting') : t('의견 달기', 'Comment')}</button>}
        <button className="icon-button" type="button" aria-label={t('맞춤 화면 닫기', 'Close page')} onClick={onClose}><Icon name="close" size={18} /></button>
      </div>
    </div>
    {commenting && !picked && <p className="page-notice">{t('화면에서 의견을 달 부분을 누르세요. 글자를 드래그하면 그 부분을 인용합니다.', 'Click the part of the page to comment on. Drag over text to quote it.')}</p>}
    {picked && page?.sessionId && <PartComment page={page} sessionId={page.sessionId} picked={picked} t={t} onDone={added => { setPicked(null); if (added) setNotice(t(`의견을 담았습니다. '${page.ownerTitle}' 대화 입력창에서 보내세요.`, `Comment added. Send it from the '${page.ownerTitle}' composer.`)); }} />}
    {error && <p className="connector-error" role="alert">{error}</p>}
    {notice && <p className="page-notice" role="status">{notice}</p>}
    {pressing && <PressConfirm action={pressing} t={t} onRun={() => void run(pressing)} onCancel={() => setPressing(null)} />}
    {page && (page.file
      ? <iframe ref={frame} className="page-frame" title={page.title} src={pageVisualUrl(page.id, page.version, initialTheme)} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={() => { sendTheme(); sendMode(); }} />
      : <p className="page-missing">{t('이 화면의 파일이 서류함에 없습니다. 봇에게 다시 만들어 달라고 하세요.', 'This page\'s file is no longer in the cabinet. Ask the bot to make it again.')}</p>)}
    {page?.file && <CabinetOpenButtons fileId={page.file.fileId} name={page.file.path.split(/[\\/]/).pop()} withFolder />}
  </dialog>, document.body);
}

/** The comment box for a picked part: the label and quote come from the server check, the text only from this box. */
function PartComment({ page, sessionId, picked, t, onDone }: { page: Page; sessionId: string; picked: { partId: string; excerpt: string; label: string }; t: Translate; onDone: (added: boolean) => void }) {
  const [text, setText] = useState('');
  const full = pageCommentCount(sessionId) >= PAGE_COMMENTS_MAX;
  useEscapeLayer(true, () => onDone(false), 'dialog');
  function add(event: FormEvent) {
    event.preventDefault();
    if (!text.trim() || full) return;
    addPageComment(sessionId, { id: crypto.randomUUID(), pageId: page.id, pageTitle: page.title, partId: picked.partId, excerpt: picked.excerpt, label: picked.label, text: text.trim() });
    onDone(true);
  }
  return <form className="page-comment" onSubmit={add}>
    <strong>{t(`'${picked.label}'에 대한 의견`, `Comment on '${picked.label}'`)}</strong>
    {picked.excerpt && <blockquote>{picked.excerpt}</blockquote>}
    <textarea className="text-input" value={text} maxLength={PAGE_COMMENT_TEXT_MAX} rows={3} autoFocus aria-label={t('의견', 'Comment')} onChange={event => setText(event.target.value)} />
    {full && <p className="connector-error">{t(`의견은 한 번에 ${PAGE_COMMENTS_MAX}개까지 보낼 수 있습니다. 먼저 보내세요.`, `Up to ${PAGE_COMMENTS_MAX} comments per message. Send these first.`)}</p>}
    <div className="modal-actions">
      <button className="button secondary" type="button" onClick={() => onDone(false)}>{t('취소', 'Cancel')}</button>
      <button className="button primary" type="submit" disabled={!text.trim() || full}>{t('담기', 'Add')}</button>
    </div>
  </form>;
}

/** `자동화 "<이름>"을 지금 실행할까요?` — [실행] only takes a click after 500 ms, so a press the page timed under the pointer cannot confirm itself. */
function PressConfirm({ action, t, onRun, onCancel }: { action: PageButton; t: Translate; onRun: () => void; onCancel: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
    const timer = window.setTimeout(() => setArmed(true), 500);
    return () => window.clearTimeout(timer);
  }, []);
  useEscapeLayer(true, onCancel, 'dialog');
  return <dialog ref={dialog} className="modal page-confirm" aria-label={t('버튼 실행 확인', 'Confirm button')} onCancel={event => event.preventDefault()}>
    <p>{t(`자동화 "${action.routineName}"을 지금 실행할까요?`, `Run routine "${action.routineName}" now?`)}</p>
    <div className="modal-actions">
      <button className="button secondary" type="button" onClick={onCancel}>{t('취소', 'Cancel')}</button>
      <button className="button primary" type="button" disabled={!armed} onClick={onRun}>{t('실행', 'Run')}</button>
    </div>
  </dialog>;
}

/** The chat card for a page a tool call saved; an older card says when the page was updated after it. */
export function PageCard({ pageId, version, t, locale }: { pageId: string; version: number; t: Translate; locale: string }) {
  const [page, setPage] = useState<Page | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () => void api<{ page: Page }>(`/api/pages/${encodeURIComponent(pageId)}`).then(result => { if (alive) setPage(result.page); }).catch(() => undefined);
    load();
    const stop = watchFeatures(topic => { if (topic === 'pages') load(); }, load);
    return () => { alive = false; stop(); };
  }, [pageId]);
  const newer = page && page.version > version;
  return <div className="deliverable-card page-card">
    <strong>{t('맞춤 화면', 'Page')} · {page?.title ?? '…'}</strong>
    <small>{newer ? t(`아래에서 갱신됨 · 지금 v${page.version}`, `Updated below · now v${page.version}`) : `v${version}`}</small>
    <div className="connector-actions"><button type="button" onClick={() => setOpen(true)}>{t('열기', 'Open')}</button></div>
    {open && <PageView pageId={pageId} t={t} locale={locale} onClose={() => setOpen(false)} />}
  </div>;
}

/** The 맞춤 화면 section of the 서류함: every page, newest first. */
export function PagesSection({ t, locale }: { t: Translate; locale: string }) {
  const [pages, setPages] = useState<Page[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => void api<{ pages: Page[] }>('/api/pages').then(result => { if (alive) setPages(result.pages); }).catch(() => undefined);
    load();
    const stop = watchFeatures(topic => { if (topic === 'pages') load(); }, load);
    return () => { alive = false; stop(); };
  }, []);
  if (!pages.length) return null;
  return <div className="connector-card page-list">
    <h3>{t('맞춤 화면', 'Pages')}</h3>
    <ul className="cabinet-tasks">{pages.map(page => <li key={page.id}>
      <button type="button" className="cabinet-task" onClick={() => setOpen(page.id)}>
        <span className="cabinet-task-title">{page.title}</span>
        <small>{page.ownerTitle} · v{page.version} · {moment(page.updatedAt, locale)}</small>
      </button>
    </li>)}</ul>
    {open && <PageView pageId={open} t={t} locale={locale} onClose={() => setOpen(null)} />}
  </div>;
}
