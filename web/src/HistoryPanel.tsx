import { useEffect, useRef, useState } from 'react';
import type { ClaudeChatsAction, ClaudeChatsStatus } from '../../shared/desktop';
import { historySourceLabels, type HistoryMessage, type HistorySessionDetail, type HistorySessionSummary, type HistorySource, type HistorySourceStatus } from '../../shared/agent-history';
import { Icon } from './Icon';
import MessageMarkdown from './MessageMarkdown';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './history-panel.css';

const PAGE = 50;
const formatTime = (value: string, t: Translate) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(t('ko-KR', 'en-US'), { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};
const json = (body: unknown): RequestInit => ({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const roleLabel = (message: HistoryMessage, source: HistorySource, t: Translate): string => message.role === 'user' ? t('사용자', 'User')
  : message.role === 'tool' ? t('작업 단계', 'Tool steps') : message.role === 'summary' ? t('진행 요약', 'Progress summary') : historySourceLabels[source];

/** Settings › 지난 대화 기록: turn local Claude Code / Codex / GJC session indexing on or off, then search and read past sessions. */
export function HistoryPanel({ t }: { t: Translate }) {
  const [sources, setSources] = useState<HistorySourceStatus[] | null>(null);
  const [busy, setBusy] = useState<HistorySource | 'sync' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const importer = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<HistorySource | ''>('');
  const [list, setList] = useState<{ sessions: HistorySessionSummary[]; hasMore: boolean } | null>(null);
  const [open, setOpen] = useState<HistorySessionDetail | null>(null);
  const enabled = sources?.some(source => source.enabled) ?? false;

  const reloadSources = () => api<{ sources: HistorySourceStatus[] }>('/api/history/sources').then(result => setSources(result.sources)).catch(cause => setError(errorMessage(cause)));
  useEffect(() => { void reloadSources(); }, []);
  const load = async (offset: number, signal?: AbortSignal) => {
    const params = new URLSearchParams({ limit: String(PAGE), offset: String(offset), ...(query.trim() ? { q: query.trim() } : {}), ...(filter ? { source: filter } : {}) });
    const result = await api<{ sessions: HistorySessionSummary[]; hasMore: boolean }>(`/api/history/sessions?${params}`, { signal });
    setList(current => offset && current ? { sessions: [...current.sessions, ...result.sessions], hasMore: result.hasMore } : result);
  };
  useEffect(() => {
    if (!enabled) { setList(null); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => { void load(0, controller.signal).catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)); }); }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [enabled, query, filter, sources]);

  const toggle = async (source: HistorySourceStatus, on: boolean) => {
    if (on && source.imported) { importer.current?.click(); return; }
    if (on && !source.home && !window.confirm(t(
      `${source.label}의 지난 작업 기록 전체를 색인합니다.\n켜 둔 동안 봇이 읽기 전용으로 열람 (봇별로 끌 수 있음)\n원본을 지워도 색인은 유지, 끄면 색인 삭제`,
      `Indexes every past ${source.label} session.\nWhile on, bots can read it read-only (switchable per bot)\nThe index outlives deleted originals and is erased when turned off`,
    ))) return;
    if (on && source.home && !window.confirm(t(
      `${source.label}의 지난 세션 전체를 색인합니다 (모든 프로젝트 포함).\n켜 둔 동안 봇이 이 기록과 ${source.home} 폴더를 읽기 전용으로 열람 (봇별로 끌 수 있음)\n폴더 범위: 지침·규칙·스킬·메모리·설정·프롬프트 기록 (인증 정보·캐시 제외)\n원본을 지워도 색인은 유지, 끄면 색인 삭제`,
      `Indexes every past ${source.label} session (all projects).\nWhile on, bots can read it and the ${source.home} folder read-only (switchable per bot)\nFolder scope: instructions, rules, skills, memories, settings, prompt history (no credentials or caches)\nThe index outlives deleted originals and is erased when turned off`,
    ))) return;
    setBusy(source.id); setError('');
    try { setSources((await api<{ sources: HistorySourceStatus[] }>(`/api/history/sources/${source.id}`, json({ enabled: on }))).sources); setOpen(null); }
    catch (cause) { setError(errorMessage(cause)); } finally { setBusy(null); }
  };
  const importExport = async (file: File | undefined) => {
    if (!file) return;
    setBusy('claude-web'); setError(''); setNotice('');
    try {
      const result = await api<{ imported: number; sources: HistorySourceStatus[] }>('/api/history/import/claude-web', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
      setSources(result.sources); setOpen(null);
      setNotice(t(`claude.ai 대화·프로젝트 ${result.imported}개 가져옴`, `Imported ${result.imported} claude.ai chats and projects.`));
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(null); }
  };
  const refresh = async () => {
    setBusy('sync'); setError('');
    try { setSources((await api<{ sources: HistorySourceStatus[] }>('/api/history/sync', { method: 'POST' })).sources); }
    catch (cause) { setError(errorMessage(cause)); } finally { setBusy(null); }
  };
  const show = async (id: string, offset = 0) => {
    setError('');
    try {
      const detail = await api<HistorySessionDetail>(`/api/history/sessions/${encodeURIComponent(id)}?offset=${offset}&limit=200`);
      setOpen(current => offset && current ? { ...detail, messages: [...current.messages, ...detail.messages] } : detail);
    } catch (cause) { setError(errorMessage(cause)); }
  };

  if (open) {
    const { session } = open;
    return <section className="native-panel history-panel" aria-label={t('지난 대화', 'Past session')}>
      <div className="history-head">
        <button type="button" className="gk-icon-button" onClick={() => setOpen(null)} aria-label={t('목록으로', 'Back to list')} title={t('목록으로', 'Back to list')}><Icon name="arrow-left" size={16} /></button>
        <div><strong className="history-title">{session.title}</strong><small>{historySourceLabels[session.source]} · {session.cwd || t('폴더 정보 없음', 'No folder')}{session.branch ? ` · ${session.branch}` : ''} · {formatTime(session.updatedAt, t)}</small></div>
      </div>
      {error && <p role="alert" className="native-error">{error}</p>}
      <ol className="history-messages">
        {open.messages.map((message, index) => <li key={index} className={message.role}>
          <small>{roleLabel(message, session.source, t)}{message.at ? ` · ${formatTime(message.at, t)}` : ''}</small>
          {message.role === 'assistant' || message.role === 'summary' ? <MessageMarkdown className="message-content markdown" text={message.text} t={t} />
            : message.role === 'tool' ? <pre className="message-content history-steps">{message.text}</pre> : <div className="message-content message-text">{message.text}</div>}
        </li>)}
      </ol>
      {open.messages.length < open.total && <button type="button" onClick={() => void show(session.id, open.messages.length)}>{t(`더 보기 (${open.total - open.messages.length}개 남음)`, `Show more (${open.total - open.messages.length} left)`)}</button>}
    </section>;
  }

  const help = t(
    '이 컴퓨터의 지난 세션 모음 (Claude Code·Claude 데스크톱·Codex·GJC·OMP, 읽기 전용)\n보관: 대화·작업 단계·진행 요약 (도구 출력·추론 내용 제외)\n켠 출처: 봇이 홈 폴더의 지침·규칙·스킬·메모리·설정도 읽기 전용으로 열람 (인증 정보·캐시·브라우저 상태 제외)\n최초 1회 전체 읽기, 이후 추가분만 읽음\nClaude 채팅(claude.ai·Claude 데스크톱 채팅): 서버에만 있어서 [claude.ai 로그인] 한 번이면 30분마다 자동으로 가져옴 (또는 데이터 내보내기 파일 업로드)\n※ Claude Code는 30일 지난 세션 파일을 지우지만 색인본은 유지',
    'Past sessions on this computer (Claude Code, Claude Desktop, Codex, GJC, OMP; read-only)\nKept: conversation, tool steps, progress summaries (no tool output or reasoning)\nTurned-on sources: bots can also read the home folder (instructions, rules, skills, memories, settings; no credentials, caches or browser state)\nRead in full once, then only new parts\nClaude chats (claude.ai and Claude desktop chats): they live only on the server, so sign in once with [claude.ai login] and they import every 30 minutes (or upload the data export file)\n※ Claude Code deletes session files after 30 days; the index keeps them',
  ).split('\n');
  return <section className="native-panel history-panel" aria-label={t('지난 대화 기록', 'Past sessions')}>
    <p>{help.flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p>
    {error && <p role="alert" className="native-error">{error}</p>}
    {!sources ? <p role="status">{t('불러오는 중…', 'Loading…')}</p> : <div className="gk-card product-toggles">
      {sources.map(source => <label key={source.id}>
        <span>
          <strong>{source.label} {source.enabled && <span className="gk-badge ok">{t(`세션 ${source.sessions}개`, `${source.sessions} sessions`)}</span>}{!source.exists && <span className="gk-badge">{t('기록 폴더 없음', 'No folder')}</span>}</strong>
          <small>{source.imported ? t('claude.ai 데이터 내보내기 zip(또는 conversations.json) 업로드 · 켜면 파일 선택', 'Upload the claude.ai data export zip (or conversations.json) · turning on asks for the file') : <code>{source.home || source.root}</code>}{source.syncedAt ? ` · ${t('마지막 확인', 'Checked')} ${formatTime(source.syncedAt, t)}` : ''}</small>
          {source.error && <small className="history-error">{source.error}</small>}
        </span>
        {source.id === 'claude-web' && window.agentDeskDesktop && <ClaudeChatsControl t={t} onImported={() => void reloadSources()} />}
        {source.imported && source.enabled && <button type="button" disabled={busy !== null} onClick={event => { event.preventDefault(); importer.current?.click(); }}><Icon name="cloud-upload" size={14} /> {t('파일로 가져오기', 'Import a file')}</button>}
        <input type="checkbox" checked={source.enabled} disabled={busy !== null} onChange={event => void toggle(source, event.target.checked)} />
      </label>)}
    </div>}
    <input ref={importer} type="file" accept=".zip,.json,application/zip,application/json" hidden onChange={event => { void importExport(event.target.files?.[0]); event.target.value = ''; }} />
    {notice && <p role="status">{notice}</p>}
    {busy && busy !== 'sync' && <p role="status">{t('세션 파일을 읽는 중…', 'Reading session files…')}</p>}
    {enabled && <>
      <div className="native-actions">
        <label>{t('검색', 'Search')}<input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={t('제목, 폴더, 대화 내용 (띄어 쓴 단어 모두 포함)', 'Title, folder or text (all words)')} /></label>
        <label>{t('출처', 'Source')}<select value={filter} onChange={event => setFilter(event.target.value as HistorySource | '')}>
          <option value="">{t('전체', 'All')}</option>
          {sources?.filter(source => source.enabled).map(source => <option key={source.id} value={source.id}>{source.label}</option>)}
        </select></label>
        <button type="button" onClick={() => void refresh()} disabled={busy !== null}><Icon name="refresh" size={14} /> {t('새로 읽기', 'Refresh')}</button>
      </div>
      {!list ? <p role="status">{t('불러오는 중…', 'Loading…')}</p> : !list.sessions.length ? <p className="gk-empty">{query.trim() ? t('일치하는 세션 없음', 'No matching sessions') : t('색인된 세션 없음', 'No indexed sessions')}</p> : <ul className="history-list">
        {list.sessions.map(session => <li key={session.id}><button type="button" onClick={() => void show(session.id)}>
          <strong>{session.title}</strong>
          <small>
            <span className="gk-badge">{historySourceLabels[session.source]}</span>
            {session.missing && <span className="gk-badge warn" title={t('원본 삭제됨 · 색인 사본만 유지', 'Original deleted · indexed copy kept')}>{t('원본 삭제됨', 'Original deleted')}</span>}
            {formatTime(session.updatedAt, t)} · {t(`메시지 ${session.messageCount}개`, `${session.messageCount} messages`)} · {session.cwd}
          </small>
          {session.snippet && <span className="history-snippet">{session.snippet}</span>}
        </button></li>)}
      </ul>}
      {list?.hasMore && <button type="button" onClick={() => void load(list.sessions.length).catch(cause => setError(errorMessage(cause)))}>{t('더 보기', 'Show more')}</button>}
    </>}
  </section>;
}

/** Desktop only: keeps Claude chats imported through the app's own claude.ai login (desktop/claude-chats.ts). */
function ClaudeChatsControl({ t, onImported }: { t: Translate; onImported(): void }) {
  const bridge = window.agentDeskDesktop!;
  const [status, setStatus] = useState<ClaudeChatsStatus | null>(null);
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    const show = (next: ClaudeChatsStatus) => {
      setStatus(next);
      if (next.syncedAt && next.syncedAt !== last.current) { last.current = next.syncedAt; onImported(); }
    };
    void bridge.claudeChats('status').then(show);
    return bridge.onClaudeChats(show);
  }, []);
  const run = (action: ClaudeChatsAction) => (event: React.MouseEvent) => { event.preventDefault(); void bridge.claudeChats(action).then(setStatus); };
  if (!status) return null;
  return <span className="history-claude-chats">
    {status.syncing ? <small role="status">{t('Claude 채팅 가져오는 중…', 'Importing Claude chats…')}</small>
      : status.error ? <small className="history-error">{t('자동 가져오기 실패', 'Automatic import failed')}: {status.error}</small>
      : status.loggedIn ? <small>{t('claude.ai 로그인됨 · 30분마다 자동으로 가져옴', 'Signed in to claude.ai · imports every 30 minutes')}{status.syncedAt ? ` · ${t('마지막', 'last')} ${formatTime(status.syncedAt, t)}` : ''}</small>
      : null}
    {status.loggedIn
      ? <><button type="button" disabled={status.syncing} onClick={run('sync')}><Icon name="refresh" size={14} /> {t('지금 가져오기', 'Import now')}</button>
        <button type="button" disabled={status.syncing} onClick={run('logout')}>{t('로그아웃', 'Sign out')}</button></>
      : <button type="button" disabled={status.syncing} onClick={run('login')}>{t('claude.ai 로그인', 'Sign in to claude.ai')}</button>}
  </span>;
}
