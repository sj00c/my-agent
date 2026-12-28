import { useCallback, useEffect, useState } from 'react';
import { formatDay, formatDeadline, isKoreanDocumentName, previewType, type CabinetFile, type CabinetHistoryEntry, type CabinetOpenRequest, type CabinetRole, type CabinetStatus, type CabinetSweep, type CabinetTask, type CabinetTaskDetail, type FileState } from '../../shared/cabinet';
import { resolveTimezone, type Preferences } from '../../shared/preferences';
import { openActivity } from './activity';
import { Icon } from './Icon';
import { PagesSection } from './PageView';
import { useShellPreferences } from './shell-locale';
import type { SessionDetail } from '../../shared/types';
import { api, errorMessage } from './use-session';
import './connectors.css';
import './cabinet.css';

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const statusLabels: Record<CabinetStatus, string> = { received: '받음', in_progress: '진행 중', delivered: '전달함', done: '완료' };
const stateLabels: Record<FileState, string> = { ok: '', evicted: '내려받는 중/iCloud', missing: '찾을 수 없음', changed: '바깥에서 수정됨', conflict: 'iCloud 충돌' };
const sections: { role: CabinetRole; title: string }[] = [
  { role: 'received', title: '받은 파일' }, { role: 'deliverable', title: '결과물' }, { role: 'previous', title: '이전 판' }, { role: 'legacy', title: '이전 작업' },
];

const formatSize = (size: number) => size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;
const sweepSeenKey = 'mybot.cabinetSweepSeen';
/** `12/9 18:00` in the user's time zone. */
const formatMoment = (iso: string, timeZone: string) => {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('month')}/${part('day')} ${part('hour')}:${part('minute')}`;
};
const historyLine = (entry: CabinetHistoryEntry, timeZone: string) => {
  const change = entry.action === 'created' ? '등록'
    : entry.action === 'merged' ? '중복으로 정리'
      : entry.action === 'moved' ? '결과물 위치 옮김'
      : entry.action === 'handed' ? '받은 요청 봇에 넘김'
      : `${entry.from ? statusLabels[entry.from] : '-'} → ${entry.to ? statusLabels[entry.to] : '-'}`;
  const tail = entry.action === 'status' ? [change, entry.reason] : [`${change}${entry.reason ? ` · ${entry.reason}` : ''}`];
  return [formatMoment(entry.at, timeZone), entry.actorName, ...tail].filter(Boolean).join(' · ');
};
const toDateInput = (iso: string, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

/** Native open buttons for one 서류함 file or request folder; a plain browser shows the absolute path instead. */
/** `withFolder` adds a folder button for a file: [요청 폴더 열기] for the request folder it belongs to, [결과물 폴더 열기] when it sits in a chat day folder `output/<day>`. */
export function CabinetOpenButtons({ fileId, taskId, name, withFolder = false }: { fileId?: string; taskId?: string; name?: string; withFolder?: boolean }) {
  const bridge = typeof window === 'undefined' ? undefined : window.agentDeskDesktop;
  const [error, setError] = useState('');
  const [location, setLocation] = useState<{ path?: string; folder: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const target = fileId ? `files/${fileId}` : `tasks/${taskId}`;
  useEffect(() => {
    if ((bridge && !withFolder) || (!fileId && !taskId)) return;
    let alive = true;
    void api<{ path?: string; folder: string }>(`/api/cabinet/${target}/location`).then(result => { if (alive) setLocation(result); }).catch(reason => { if (alive) setError(errorMessage(reason)); });
    return () => { alive = false; };
  }, [bridge, fileId, taskId, target, withFolder]);
  const open = async (request: CabinetOpenRequest) => {
    if (!bridge) return;
    setBusy(true); setError('');
    try { await bridge.openCabinet(request); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  };
  const folderLabel = location && /[\\/]output[\\/]\d{4}-\d{2}-\d{2}$/.test(location.folder) ? '결과물 폴더 열기' : '요청 폴더 열기';
  const revealLabel = bridge?.platform === 'win32' ? '탐색기에서 보기' : 'Finder에서 보기';
  return <div className="cabinet-open">
    {bridge ? <div className="connector-actions">
      {fileId && name && isKoreanDocumentName(name) && <button type="button" disabled={busy} onClick={() => void open({ fileId, action: 'open-hancom' })}>한컴으로 열기</button>}
      {fileId && <button type="button" disabled={busy} onClick={() => void open({ fileId, action: 'reveal' })}>{revealLabel}</button>}
      {fileId && withFolder && <button type="button" disabled={busy} onClick={() => void open({ fileId, action: 'open-folder' })}>{folderLabel}</button>}
      {!fileId && taskId && <button type="button" disabled={busy} onClick={() => void open({ taskId, action: 'open-folder' })}>요청 폴더 열기</button>}
    </div> : location && <small className="cabinet-path">{location.path ?? location.folder}</small>}
    {error && <p className="connector-error" role="alert">{error}</p>}
  </div>;
}

function OpenOutputButton({ root }: { root: string }) {
  const bridge = window.agentDeskDesktop;
  const [message, setMessage] = useState('');
  const path = `${root}${root.includes('\\') ? '\\' : '/'}output`;
  const open = async () => {
    try {
      if (bridge) await bridge.openCabinet({ action: 'open-output' });
      else {
        await navigator.clipboard.writeText(path);
        setMessage(`복사됨 · ${path}`);
      }
    } catch (error) { setMessage(bridge ? errorMessage(error) : `직접 복사하세요: ${path}`); }
  };
  return <>
    <button type="button" disabled={!bridge && !root} onClick={() => void open()}>{bridge ? '결과물 폴더 열기' : '결과물 폴더 경로 복사'}</button>
    {message && <p role="status">{message}</p>}
  </>;
}

type Preview = { kind: 'text'; text: string } | { kind: 'image' | 'pdf'; url: string };

/** On-demand preview of one file: text in a pre, images as img, PDFs in a sandboxed iframe. Korean documents open in Hancom instead. */
function FilePreview({ file }: { file: CabinetFile }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const url = preview && preview.kind !== 'text' ? preview.url : '';
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  const load = async () => {
    setLoading(true); setError('');
    try {
      const response = await fetch(`/api/cabinet/files/${encodeURIComponent(file.id)}/preview`);
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error || `미리보기 불러오기 실패 (HTTP ${response.status})`);
      }
      const type = response.headers.get('Content-Type') ?? '';
      if (type.startsWith('text/')) setPreview({ kind: 'text', text: await response.text() });
      else setPreview({ kind: type === 'application/pdf' ? 'pdf' : 'image', url: URL.createObjectURL(await response.blob()) });
    } catch (reason) { setError(errorMessage(reason)); } finally { setLoading(false); }
  };
  if (isKoreanDocumentName(file.name) || file.state === 'missing') return null;
  return <div className="cabinet-preview">
    {preview
      ? <>
        <button type="button" onClick={() => setPreview(null)}>미리보기 닫기</button>
        {preview.kind === 'text' && <pre className="cabinet-draft">{preview.text}</pre>}
        {preview.kind === 'image' && <img src={preview.url} alt={file.name} style={{ maxWidth: '100%' }} />}
        {preview.kind === 'pdf' && <iframe src={preview.url} title={file.name} sandbox="" style={{ width: '100%', height: 480, border: 0 }} />}
      </>
      : <button type="button" disabled={loading} onClick={() => void load()}>{loading ? '불러오는 중…' : '미리보기'}</button>}
    {error && <p className="connector-error" role="alert">{error}</p>}
  </div>;
}

/** "이 요청으로 작업": ties the bot's latest user message (its turn) to this request, so its files and results are filed here. */
function BindLatestTurn({ task, onBound }: { task: CabinetTask; onBound: () => void }) {
  const [latest, setLatest] = useState<{ sessionId: string; turnId: string; text: string } | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pick = async () => {
    setBusy(true); setError(''); setMessage('');
    try {
      const detail = await api<SessionDetail>(`/api/sessions/${encodeURIComponent(task.owner)}`);
      const user = detail.events.findLast(event => event.type === 'user' && (event.source === undefined || event.source === 'user' || event.source === 'voice'));
      if (!user || user.type !== 'user') throw new Error('이 봇에 사용자 메시지 없음');
      setLatest({ sessionId: task.owner, turnId: user.turnId, text: user.text });
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  };
  const bind = async () => {
    if (!latest) return;
    setBusy(true); setError('');
    try {
      await api<{ task: CabinetTask }>(`/api/cabinet/tasks/${encodeURIComponent(task.id)}/bind`, json('POST', { turnId: latest.turnId, sessionId: latest.sessionId }));
      setMessage('연결됨: 이 메시지로 받은 파일 → 이 요청 폴더로 이동 · 이후 결과물도 여기에 저장');
      setLatest(null); onBound();
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  };
  return <div className="cabinet-bind">
    {!latest && <button type="button" disabled={busy} onClick={() => void pick()}>이 요청으로 작업</button>}
    {latest && <div className="connector-card">
      <p><small>{task.ownerTitle ?? '봇'}의 가장 최근 메시지 → 이 요청에 연결</small></p>
      <pre className="cabinet-draft">{latest.text.length > 300 ? `${latest.text.slice(0, 300)}…` : latest.text}</pre>
      <div className="connector-actions">
        <button type="button" disabled={busy} onClick={() => void bind()}>연결</button>
        <button type="button" disabled={busy} onClick={() => setLatest(null)}>취소</button>
      </div>
    </div>}
    {message && <p role="status"><small>{message}</small></p>}
    {error && <p className="connector-error" role="alert">{error}</p>}
  </div>;
}

function FileRow({ file, busy, onRegister }: { file: CabinetFile; busy: boolean; onRegister: (file: CabinetFile) => void }) {
  const needsRegister = file.role === 'legacy' || file.role === 'previous' || file.state === 'changed';
  return <li className="cabinet-file">
    <div className="cabinet-file-head">
      <strong>{file.name}</strong><small>{formatSize(file.size)}</small>
      {file.state !== 'ok' && <span className="cabinet-badge" data-state={file.state}>{stateLabels[file.state]}</span>}
      {file.role === 'legacy' && <span className="cabinet-badge" data-state="legacy">보내려면 수정본 등록</span>}
    </div>
    <div className="connector-actions">
      <CabinetOpenButtons fileId={file.id} name={file.name} />
      {needsRegister && <button type="button" disabled={busy} onClick={() => onRegister(file)}>수정본 등록</button>}
    </div>
    {previewType(file.name) && <FilePreview file={file} />}
  </li>;
}

function TaskDetail({ id, timeZone, onBack, onChanged }: { id: string; timeZone: string; onBack: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<CabinetTaskDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<CabinetTaskDetail>(`/api/cabinet/tasks/${encodeURIComponent(id)}`).then(setDetail).catch(reason => setError(errorMessage(reason))), [id]);
  useEffect(() => {
    void load();
    const events = openActivity();
    events.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'cabinet') void load(); } catch { /* Ignore malformed frames. */ }
    });
    return () => events.close();
  }, [load]);
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await action(); await load(); onChanged(); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  };
  if (!detail) return <section className="connections-panel cabinet-panel">
    <button type="button" className="connector-back" onClick={onBack}>← 서류함</button>
    {error ? <p className="connector-error" role="alert">{error}</p> : <p>불러오는 중…</p>}
  </section>;
  const { task, files } = detail;
  const patch = (body: { status?: CabinetStatus; deadline?: string | null }) => act(() => api(`/api/cabinet/tasks/${encodeURIComponent(task.id)}`, json('PATCH', body)));
  return <section className="connections-panel cabinet-panel" aria-label="서류함 요청">
    <button type="button" className="connector-back" onClick={onBack}>← 서류함</button>
    <header>
      <div className="connector-title"><h3>{task.title}</h3><span>{statusLabels[task.status]}</span></div>
      <p><small>{formatDay(task.dated, timeZone)}{task.ownerTitle ? ` · ${task.ownerTitle}` : ''}{task.deadline ? ` · 마감 ${formatDeadline(task.deadline, timeZone)}` : ''}</small></p>
    </header>
    {error && <p className="connector-error" role="alert">{error}</p>}
    <div className="connector-actions">
      {task.status === 'done'
        ? <button type="button" disabled={busy} onClick={() => void patch({ status: 'in_progress' })}>다시 열기</button>
        : <button type="button" disabled={busy} onClick={() => void patch({ status: 'done' })}><Icon name="check" size={14} /> 완료</button>}
      <CabinetOpenButtons taskId={task.id} />
      <label className="cabinet-deadline">마감
        <input type="date" disabled={busy} value={task.deadline ? toDateInput(task.deadline, timeZone) : ''} onChange={event => {
          const value = event.target.value;
          if (!value) { void patch({ deadline: null }); return; }
          const date = new Date(`${value}T00:00:00`);
          if (!Number.isNaN(date.getTime())) void patch({ deadline: date.toISOString() });
        }} />
      </label>
      {task.deadline && <button type="button" disabled={busy} onClick={() => void patch({ deadline: null })}>마감 지우기</button>}
    </div>
    <BindLatestTurn task={task} onBound={() => { void load(); onChanged(); }} />
    {task.summary && <div className="connector-card"><h3>요약</h3><p>{task.summary}</p></div>}
    {task.proposed.length > 0 && <div className="connector-card"><h3>제안한 값</h3><ul>{task.proposed.map((item, index) => <li key={index}>{item}</li>)}</ul></div>}
    {task.confirm.length > 0 && <div className="connector-card"><h3>확인 필요</h3><ul>{task.confirm.map((item, index) => <li key={index}>{item}</li>)}</ul></div>}
    {task.replyDraft && <div className="connector-card"><h3>답장 초안</h3><pre className="cabinet-draft">{task.replyDraft}</pre></div>}
    {sections.map(({ role, title }) => {
      const group = files.filter(file => file.role === role);
      if (!group.length) return null;
      const list = <ul className="cabinet-files">{group.map(file => <FileRow key={file.id} file={file} busy={busy} onRegister={target => void act(() => api(`/api/cabinet/files/${encodeURIComponent(target.id)}/reregister`, { method: 'POST' }))} />)}</ul>;
      return role === 'previous'
        ? <details key={role} className="connector-card"><summary>{title} ({group.length})</summary>{list}</details>
        : <div key={role} className="connector-card"><h3>{title}</h3>{list}</div>;
    })}
    {!files.length && <p><small>파일 없음</small></p>}
    {detail.history.length > 0 && <div className="connector-card"><h3>변경 기록</h3><ul>{[...detail.history].reverse().map((entry, index) => <li key={index}>{historyLine(entry, timeZone)}</li>)}</ul></div>}
  </section>;
}

export function CabinetPanel() {
  const { t, locale } = useShellPreferences();
  const [tasks, setTasks] = useState<CabinetTask[]>([]);
  const [root, setRoot] = useState('');
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [sweep, setSweep] = useState<CabinetSweep | null>(null);
  const [sweepSeen, setSweepSeen] = useState(() => window.localStorage.getItem(sweepSeenKey) ?? '');
  const [timeZone, setTimeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const load = useCallback(() => api<{ cabinetRoot: string; tasks: CabinetTask[] }>('/api/cabinet/tasks').then(result => { setRoot(result.cabinetRoot); setTasks(result.tasks); setError(''); setLoaded(true); }).catch(reason => { setError(errorMessage(reason)); setLoaded(true); }), []);
  const loadSweep = useCallback(() => api<{ sweep: CabinetSweep | null }>('/api/cabinet/sweeps/latest').then(result => setSweep(result.sweep)).catch(() => undefined), []);
  useEffect(() => {
    let alive = true;
    void load();
    void loadSweep();
    void api<Preferences>('/api/preferences').then(preferences => { if (alive) setTimeZone(resolveTimezone(preferences)); }).catch(() => undefined);
    const events = openActivity();
    events.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'cabinet') void load(); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'cabinet-sweep') void loadSweep(); } catch { /* Ignore malformed frames. */ }
    });
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => { alive = false; events.close(); window.removeEventListener('focus', onFocus); };
  }, [load, loadSweep]);
  if (selected) return <TaskDetail id={selected} timeZone={timeZone} onBack={() => setSelected(null)} onChanged={() => void load()} />;
  const sorted = [...tasks].sort((a, b) => b.dated.localeCompare(a.dated) || b.updatedAt.localeCompare(a.updatedAt));
  return <section className="connections-panel cabinet-panel" aria-label="서류함">
    <header><p>받은 파일과 결과물을 요청별로 모았어요. 봇을 삭제해도 파일은 남습니다.</p>
      <OpenOutputButton root={root} />
      {root && <details><summary>저장 위치</summary><code>{root}</code></details>}
    </header>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {sweep && sweep.at > sweepSeen && <div className="connector-card" role="status">
      <h3>자동 정리 {sweep.closed.length}건 · {formatMoment(sweep.at, timeZone)}</h3>
      <ul className="cabinet-sweep">{sweep.closed.map(item => <li key={item.taskId}>- {item.title} ({item.reason})</li>)}</ul>
      <div className="connector-actions"><button type="button" onClick={() => { window.localStorage.setItem(sweepSeenKey, sweep.at); setSweepSeen(sweep.at); }}>확인</button></div>
    </div>}
    <PagesSection t={t} locale={locale} />
    {loaded && !error && !sorted.length && <p>서류함 비어 있음</p>}
    <ul className="cabinet-tasks">{sorted.map(task => <li key={task.id}>
      <button type="button" className="cabinet-task" onClick={() => setSelected(task.id)}>
        <span className="cabinet-task-date">{formatDay(task.dated, timeZone)}</span>
        <span className="cabinet-task-title">{task.title}</span>
        <small>{task.ownerTitle ?? ''}{task.deadline ? `${task.ownerTitle ? ' · ' : ''}마감 ${formatDeadline(task.deadline, timeZone)}` : ''}</small>
        <span className="cabinet-badge" data-status={task.status}>{statusLabels[task.status]}</span>
      </button>
    </li>)}</ul>
  </section>;
}
