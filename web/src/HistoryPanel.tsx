import { useEffect, useRef, useState } from 'react';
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

  useEffect(() => { void api<{ sources: HistorySourceStatus[] }>('/api/history/sources').then(result => setSources(result.sources)).catch(cause => setError(errorMessage(cause))); }, []);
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
      `${source.label}의 지난 작업 기록을 모두 읽어 이 앱에 색인합니다. 켜 둔 동안 봇이 이 기록을 읽기 전용으로 볼 수 있습니다(봇별로 끌 수 있음). 원본이 지워져도 색인은 남고, 끄면 색인을 지웁니다.`,
      `This reads every past ${source.label} session and indexes it in this app. While on, bots can read it read-only (switchable per bot). The index outlives deleted originals and is erased when turned off.`,
    ))) return;
    if (on && source.home && !window.confirm(t(
      `${source.label}의 지난 세션을 모두 읽어 이 앱에 색인합니다. 모든 프로젝트의 대화가 포함되며, 켜 둔 동안 봇이 이 기록과 ${source.home} 폴더(지침·규칙·스킬·메모리·설정·프롬프트 기록, 인증 정보와 캐시 제외)를 읽기 전용으로 볼 수 있습니다(봇별로 끌 수 있음). 원본이 지워져도 색인은 남고, 끄면 색인을 지웁니다.`,
      `This reads every past ${source.label} session and indexes it in this app. It includes conversations from all projects, and while on, bots can read it and the ${source.home} folder (instructions, rules, skills, memories, settings, prompt history; never credentials or caches) read-only (switchable per bot). The index outlives deleted originals and is erased when turned off.`,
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
      setNotice(t(`claude.ai 대화·프로젝트 ${result.imported}개를 가져왔습니다.`, `Imported ${result.imported} claude.ai chats and projects.`));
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

  return <section className="native-panel history-panel" aria-label={t('지난 대화 기록', 'Past sessions')}>
    <p>{t('이 컴퓨터에서 Claude Code·Claude 데스크톱·Codex·GJC·OMP로 나눈 지난 세션을 읽기 전용으로 모아 찾아봅니다. 대화와 함께 도구를 어떻게 썼는지(작업 단계)와 진행 요약도 남기고, 도구 출력과 추론 내용은 남기지 않습니다. 켠 출처는 홈 폴더(~/.claude·~/.codex·~/.gjc·~/.omp)의 지침·규칙·스킬·메모리·설정·프롬프트 기록도 봇이 읽기 전용으로 볼 수 있고, 인증 정보·캐시·브라우저 상태는 보이지 않으며 토큰 모양의 값은 가립니다. 켠 출처만 처음에 한 번 모두 읽고, 그 뒤에는 새로 추가된 부분만 읽습니다. 기본적으로 Claude Code는 30일이 지난 세션 파일을 지우지만 이미 색인한 내용은 남습니다. Claude 데스크톱의 Cowork 작업은 앱 폴더에서 읽고, claude.ai 채팅처럼 서버에만 있는 대화와 프로젝트는 claude.ai의 데이터 내보내기 파일을 올려 가져옵니다.', 'Collects past Claude Code, Claude Desktop, Codex, GJC and OMP sessions from this computer, read-only. Besides the conversation it keeps how tools were used (tool steps) and progress summaries; tool output and reasoning are not kept. A turned-on source also lets bots read its home folder (~/.claude, ~/.codex, ~/.gjc, ~/.omp): instructions, rules, skills, memories, settings and prompt history; credentials, caches and browser state stay hidden and token-like values are masked. A source is read in full once when turned on; later only appended parts are read. Claude Code deletes session files after 30 days by default, but indexed sessions remain. Claude Desktop Cowork tasks are read from the app folder; server-only claude.ai chats and projects come in by uploading the claude.ai data export.')}</p>
    {error && <p role="alert" className="native-error">{error}</p>}
    {!sources ? <p role="status">{t('불러오는 중…', 'Loading…')}</p> : <div className="gk-card product-toggles">
      {sources.map(source => <label key={source.id}>
        <span>
          <strong>{source.label} {source.enabled && <span className="gk-badge ok">{t(`세션 ${source.sessions}개`, `${source.sessions} sessions`)}</span>}{!source.exists && <span className="gk-badge">{t('기록 폴더 없음', 'No folder')}</span>}</strong>
          <small>{source.imported ? t('claude.ai 설정 › 개인정보 › 데이터 내보내기로 메일 받은 zip(또는 conversations.json)을 올립니다. 켜면 파일을 고릅니다.', 'Upload the zip (or conversations.json) from claude.ai Settings › Privacy › Export data. Turning it on asks for the file.') : <code>{source.home || source.root}</code>}{source.syncedAt ? ` · ${t('마지막 확인', 'Checked')} ${formatTime(source.syncedAt, t)}` : ''}</small>
          {source.error && <small className="history-error">{source.error}</small>}
        </span>
        {source.imported && source.enabled && <button type="button" disabled={busy !== null} onClick={event => { event.preventDefault(); importer.current?.click(); }}><Icon name="cloud-upload" size={14} /> {t('다시 가져오기', 'Import again')}</button>}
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
      {!list ? <p role="status">{t('불러오는 중…', 'Loading…')}</p> : !list.sessions.length ? <p className="gk-empty">{query.trim() ? t('찾는 세션이 없습니다.', 'No matching sessions.') : t('색인된 세션이 없습니다.', 'No indexed sessions.')}</p> : <ul className="history-list">
        {list.sessions.map(session => <li key={session.id}><button type="button" onClick={() => void show(session.id)}>
          <strong>{session.title}</strong>
          <small>
            <span className="gk-badge">{historySourceLabels[session.source]}</span>
            {session.missing && <span className="gk-badge warn" title={t('원본 파일은 지워졌고 색인한 사본만 남아 있습니다.', 'The original file was deleted; the indexed copy remains.')}>{t('원본 삭제됨', 'Original deleted')}</span>}
            {formatTime(session.updatedAt, t)} · {t(`메시지 ${session.messageCount}개`, `${session.messageCount} messages`)} · {session.cwd}
          </small>
          {session.snippet && <span className="history-snippet">{session.snippet}</span>}
        </button></li>)}
      </ul>}
      {list?.hasMore && <button type="button" onClick={() => void load(list.sessions.length).catch(cause => setError(errorMessage(cause)))}>{t('더 보기', 'Show more')}</button>}
    </>}
  </section>;
}
