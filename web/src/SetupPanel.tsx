import { useCallback, useEffect, useRef, useState } from 'react';
import { fixAllSteps, type SetupId, type SetupItem, type SetupJob, type SetupStatus } from '../../shared/setup';
import { openActivity } from './activity';
import { Icon } from './Icon';
import { THIS_COMPUTER } from './platform';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './setup-panel.css';

/** Server messages are one fact per line: show each line on its own row. */
export const lines = (text: string) => text.split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line]);
const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** The readiness checklist, refreshed on `setup` feature events and every few seconds while a fix is running. */
export function useSetupStatus(fresh: boolean) {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const load = useCallback(async (recheck: boolean, signal?: AbortSignal) => {
    if (recheck) setChecking(true);
    try {
      const next = await api<SetupStatus>(`/api/setup/status${recheck ? '?fresh=1' : ''}`, { signal });
      if (!signal?.aborted) { setStatus(next); setError(''); }
    } catch (cause) {
      if (!signal?.aborted) setError(errorMessage(cause));
    } finally {
      if (recheck && !signal?.aborted) setChecking(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void load(fresh, controller.signal);
    const activity = openActivity();
    activity.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'setup') void load(false); } catch { /* ignore malformed events */ }
    });
    return () => { controller.abort(); activity.close(); };
  }, [fresh, load]);
  const running = Boolean(status?.run?.state === 'running' || status?.jobs.some(job => job.state === 'running'));
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => { if (!document.hidden) void load(false); }, 3000);
    return () => window.clearInterval(timer);
  }, [running, load]);
  return { status, error, checking, running, load };
}
export type SetupHook = ReturnType<typeof useSetupStatus>;

const STATE_BADGE: Record<SetupItem['state'], { ko: string; en: string; tone: string }> = {
  ok: { ko: '준비됨', en: 'Ready', tone: ' ok' },
  missing: { ko: '없음', en: 'Missing', tone: ' warn' },
  action: { ko: '조치 필요', en: 'Action needed', tone: ' warn' },
};

interface BrowserStorageCandidate { id: string; kind: 'profile' | 'workspace'; size: string }
interface BrowserStorageLane { key: string; title: string }
interface BrowserStorageInventory { candidates: BrowserStorageCandidate[]; lanes: BrowserStorageLane[] }

/** Settings → 준비 상태: what this PC still needs, each with its own explicit fix button. */
export function SetupPanel({ setup, t, onAccounts }: { setup: SetupHook; t: Translate; onAccounts: () => void }) {
  const { status, error, checking, running, load } = setup;
  // The app's one shared status; opening the page asks for a fresh check.
  useEffect(() => { void load(true); }, [load]);
  const [confirming, setConfirming] = useState<SetupId | null>(null);
  const [busy, setBusy] = useState<SetupId | null>(null);
  const [actionError, setActionError] = useState<{ id: SetupId; message: string } | null>(null);
  const [modulePath, setModulePath] = useState('');
  const act = async (id: SetupId, route: 'fix' | 'cancel', body: Record<string, unknown> = {}) => {
    setBusy(id); setActionError(null); setConfirming(null);
    try { await api(`/api/setup/${route}`, json({ id, ...body })); await load(false); }
    catch (cause) { setActionError({ id, message: errorMessage(cause) }); }
    finally { setBusy(null); }
  };
  const pick = async () => {
    setBusy('hancom-security'); setActionError(null);
    try {
      const result = await api<{ path: string | null }>('/api/setup/pick', json({ id: 'hancom-security' }));
      if (result.path) setModulePath(result.path);
    } catch (cause) { setActionError({ id: 'hancom-security', message: errorMessage(cause) }); }
    finally { setBusy(null); }
  };
  const jobOf = (id: SetupId) => status?.jobs.find(job => job.id === id);
  return <section className="setup-panel" aria-label={t('시스템 상태', 'System status')}>
    <div className="gk-row setup-panel-head">
      <p>{t('봇 실행·문서 작성에 필요한 항목 (설치는 버튼을 누를 때만 진행)', 'Needed to run bots and build documents (installs only when you click)')}</p>
      <button type="button" onClick={() => void load(true)} disabled={checking}><Icon name={checking ? 'loading' : 'refresh'} size={14} />{t('다시 확인', 'Check again')}</button>
    </div>
    <FixAll status={status} running={running} onChanged={() => load(false)} onAccounts={onAccounts} t={t} />
    {error && <p className="setup-panel-error" role="alert">{error}</p>}
    {!status ? <p role="status">{t(`${THIS_COMPUTER}를 확인하는 중…`, 'Checking this computer…')}</p> : <div className="gk-card setup-list">
      {status.items.map(item => {
        const badge = STATE_BADGE[item.state];
        const job = jobOf(item.id);
        const fix = item.fix;
        const jobRunning = job?.state === 'running';
        return <div key={item.id} className="setup-item" data-state={item.state}>
          <div className="setup-item-head">
            <strong>{item.label}</strong>
            {item.optional && <span className="gk-badge">{t('선택', 'Optional')}</span>}
            <span className={`gk-badge${badge.tone}`}>{t(badge.ko, badge.en)}</span>
          </div>
          <p className="setup-item-detail">{lines(item.detail)}</p>
          {fix && !jobRunning && item.state !== 'ok' && <div className="gk-row setup-item-actions">
            {fix.kind === 'manual' && fix.target === 'accounts' && <button type="button" onClick={onAccounts}><Icon name="arrow-right" size={14} />{fix.label}</button>}
            {fix.url && <a className="gk-button" href={fix.url} target="_blank" rel="noopener noreferrer"><Icon name="globe" size={14} />{fix.needsPath ? t('한컴디벨로퍼 열기', 'Open Hancom Developer') : fix.label}</a>}
            {fix.kind === 'manual' && !fix.url && !fix.target && <small>{fix.label}</small>}
            {fix.kind !== 'manual' && !fix.needsPath && confirming !== item.id && <button type="button" className="gk-primary" disabled={running || busy !== null}
              onClick={() => fix.kind === 'consent' ? setConfirming(item.id) : void act(item.id, 'fix')}>{busy === item.id ? <Icon name="loading" size={14} /> : <Icon name="wrench" size={14} />}{fix.label}</button>}
          </div>}
          {fix?.needsPath && !jobRunning && item.state !== 'ok' && <form className="setup-module-form" onSubmit={event => { event.preventDefault(); void act(item.id, 'fix', { path: modulePath }); }}>
            <label htmlFor="setup-module-path">{t('보안 모듈 DLL 경로', 'Security module DLL path')}</label>
            <div className="gk-row">
              <input id="setup-module-path" value={modulePath} onChange={event => setModulePath(event.target.value)} placeholder="C:\Users\…\FilePathCheckerModuleExample.dll" spellCheck={false} autoComplete="off" />
              <button type="button" onClick={() => void pick()} disabled={busy !== null}>{t('파일 선택…', 'Choose file…')}</button>
              <button type="submit" disabled={running || busy !== null || !modulePath.trim()}>{busy === item.id ? <Icon name="loading" size={14} /> : null}{fix.label}</button>
            </div>
          </form>}
          {confirming === item.id && fix && <div className="setup-confirm" role="alertdialog" aria-label={fix.label}>
            <p>{item.id === 'images' || item.id === 'computer'
              ? t('봇 이미지 저장: 몇 분~수십 분 소요, 디스크 몇 GB 사용. 계속합니까?', 'Stores bot images: minutes to tens of minutes, several GB of disk. Continue?')
              : t('프로그램 설치·시스템 설정 변경. 관리자 확인 창이 뜨면 "예" 선택. 계속합니까?', 'Installs software or changes system settings. If asked for administrator permission, choose Yes. Continue?')}</p>
            <div className="gk-row">
              <button type="button" className="gk-primary" onClick={() => void act(item.id, 'fix')}>{t('계속', 'Continue')}</button>
              <button type="button" onClick={() => setConfirming(null)}>{t('취소', 'Cancel')}</button>
            </div>
          </div>}
          {actionError?.id === item.id && <p className="setup-panel-error" role="alert">{actionError.message}</p>}
          {job && <SetupJobView job={job} onCancel={() => void act(item.id, 'cancel')} cancelling={busy === item.id} t={t} />}
        </div>;
      })}
    </div>}
    <BrowserStoragePanel t={t} />
  </section>;
}

function BrowserStoragePanel({ t }: { t: Translate }) {
  const [inventory, setInventory] = useState<BrowserStorageInventory | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const inspect = async () => {
    setChecking(true); setError(''); setInventory(null); setSelected([]); setConfirming(false);
    try { setInventory(await api<BrowserStorageInventory>('/api/computer/storage')); }
    catch (cause) { setError(`${errorMessage(cause)} ${t('다시 검사하세요.', 'Please check again.')}`); }
    finally { setChecking(false); }
  };
  const toggle = (id: string) => {
    setSelected(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id]);
    setConfirming(false);
  };
  const remove = async () => {
    if (!selected.length) return;
    setRemoving(true); setError(''); setNotice('');
    try {
      const result = await api<{ removed: string[] }>('/api/computer/storage/remove', json({ ids: selected, confirm: true }));
      setNotice(t(`${result.removed.length}개 저장 공간을 삭제했습니다.`, `${result.removed.length} storage volume(s) removed.`));
      await inspect();
    } catch (cause) {
      setInventory(null); setSelected([]); setConfirming(false);
      setError(`${errorMessage(cause)} ${t('상태를 확인하려면 다시 검사하세요.', 'Please check again to verify the state.')}`);
    } finally { setRemoving(false); }
  };

  return <section className="gk-card setup-storage" aria-label={t('브라우저 저장 공간 관리', 'Browser storage management')}>
    <h3>{t('미연결 브라우저 저장 공간', 'Unmatched browser storage')}</h3>
    <p>{t('현재 봇이나 컨테이너에 연결되지 않은 Docker 볼륨만 표시합니다. 같은 번호의 프로필과 작업 공간은 한 쌍입니다.', 'Only Docker volumes not linked to a current bot or container are shown. Matching codes pair a profile with its workspace.')}</p>
    <div className="gk-row">
      <button type="button" onClick={() => void inspect()} disabled={checking || removing}>
        <Icon name={checking ? 'loading' : 'refresh'} size={14} />{t('저장 공간 검사', 'Check storage')}
      </button>
      {inventory && inventory.candidates.length > 0 && <button type="button" onClick={() => setConfirming(true)} disabled={!selected.length || checking || removing}>
        {t('선택 항목 삭제', 'Remove selected')}
      </button>}
    </div>
    {error && <p className="setup-panel-error" role="alert">{error}</p>}
    {notice && <p className="setup-storage-notice" role="status">{notice}</p>}
    {checking && <p role="status">{t('저장 공간을 검사하는 중…', 'Checking storage…')}</p>}
    {selected.length >= 100 && <p role="status">{t('한 번에 100개까지 선택할 수 있습니다.', 'Select up to 100 at a time.')}</p>}
    {inventory && <>
      {inventory.candidates.length === 0
        ? <p>{t('삭제할 미연결 저장 공간이 없습니다.', 'No unmatched storage to remove.')}</p>
        : <div className="setup-storage-list">
          {inventory.candidates.map(candidate => {
            return <label className="setup-storage-item" key={candidate.id}>
              <input type="checkbox" checked={selected.includes(candidate.id)} disabled={removing || (selected.length >= 100 && !selected.includes(candidate.id))} onChange={() => toggle(candidate.id)} />
              <span>{candidate.kind === 'profile' ? t('프로필', 'Profile') : t('작업 공간', 'Workspace')} <code>{candidate.id.slice(0, 12)}</code></span>
              <small>{candidate.size}</small>
            </label>;
          })}
        </div>}
      <details className="setup-storage-lanes">
        <summary>{t('Docker mybot.lane 라벨 대조', 'Compare Docker mybot.lane labels')} ({inventory.lanes.length})</summary>
        {inventory.lanes.length
          ? <ul>{inventory.lanes.map(lane => <li key={lane.key}><span>{lane.title}</span><code>{lane.key}</code></li>)}</ul>
          : <p>{t('현재 mybot.lane 라벨이 없습니다.', 'No current mybot.lane labels.')}</p>}
      </details>
    </>}
    {confirming && <div className="setup-storage-confirm" role="alertdialog" aria-label={t('저장 공간 영구 삭제 확인', 'Confirm permanent storage removal')}>
      <p>{t('선택한 항목의 브라우저 로그인 정보와 파일이 영구 삭제되며 복구할 수 없습니다. 계속하시겠습니까?', 'The selected items’ browser sign-in data and files will be permanently deleted and cannot be recovered. Continue?')}</p>
      <div className="gk-row">
        <button type="button" className="gk-primary" onClick={() => void remove()} disabled={removing}>{removing ? <Icon name="loading" size={14} /> : null}{t('영구 삭제', 'Delete permanently')}</button>
        <button type="button" onClick={() => setConfirming(false)} disabled={removing}>{t('취소', 'Cancel')}</button>
      </div>
    </div>}
  </section>;
}

function SetupJobView({ job, onCancel, cancelling, t }: { job: SetupJob; onCancel: () => void; cancelling: boolean; t: Translate }) {
  const log = useRef<HTMLPreElement>(null);
  useEffect(() => { const element = log.current; if (element) element.scrollTop = element.scrollHeight; }, [job.log.length]);
  const running = job.state === 'running';
  return <div className="setup-job" data-state={job.state}>
    <div className="gk-row">
      {running && <Icon name="loading" size={14} />}
      <span role={job.state === 'failed' ? 'alert' : 'status'}>{lines(job.message)}</span>
      {running && <button type="button" onClick={onCancel} disabled={cancelling}>{t('중지', 'Stop')}</button>}
    </div>
    {job.log.length > 0 && (running
      ? <pre ref={log} className="setup-log">{job.log.join('\n')}</pre>
      : <details><summary>{t('작업 기록', 'Log')}</summary><pre ref={log} className="setup-log">{job.log.join('\n')}</pre></details>)}
  </div>;
}

/**
 * "한 번에 준비": one button that runs every step in order, with no second question. What the run will ask of the user
 * (the Windows administrator prompt, the restarts, disk and time) is written under the button before the click; the
 * run's own state replaces it afterwards, and per-step progress shows on each item. `compact` is the setup notice,
 * which words the leftover cases itself.
 */
export function FixAll({ status, running, onChanged, onAccounts, compact = false, t }: { status: SetupStatus | null; running: boolean; onChanged: () => Promise<void>; onAccounts: () => void; compact?: boolean; t: Translate }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const steps = status ? fixAllSteps(status.items) : [];
  const run = status?.run;
  const post = async (route: string) => {
    setBusy(true); setError('');
    try { await api(route, { method: 'POST' }); await onChanged(); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  };
  // After an install the steps stay "not ok" until Windows restarts: running them again would only reinstall.
  const offer = Boolean(status) && !running && run?.state !== 'restart' && steps.length > 0;
  const consents = steps.filter(step => (step.id === 'wsl' || step.id === 'docker') && step.fix?.kind === 'consent');
  const installs = consents.length > 0;
  const images = steps.some(step => step.id === 'images' || step.id === 'computer');
  return <div className={`setup-fix-all${compact ? ' compact' : ''}`}>
    {offer && <button type="button" className="gk-primary" disabled={busy} onClick={() => void post('/api/setup/fix-all')}>
      <Icon name={busy ? 'loading' : 'wrench'} size={14} />{run?.state === 'failed' || run?.state === 'cancelled' ? t('다시 시도', 'Try again') : t('한 번에 준비', 'Set up everything')}
    </button>}
    {offer && (installs || images) && <ul className="setup-fix-all-notes">
      {installs && <li>{t('관리자 확인 창이 뜨면 "예" 선택', 'If asked for administrator permission, choose Yes')}</li>}
      {/* Docker Desktop installs only after the restart that finishes the WSL install (server/setup.ts runSteps). */}
      {installs && <li>{consents.length > 1
        ? t('① WSL 설치 → PC 재시작 ② [한 번에 준비] 다시 클릭 → Docker Desktop 설치 → 재시작 ③ My-bot 실행 → 나머지 자동 진행', '① Install WSL → restart ② Click Set up everything again → install Docker Desktop → restart ③ Open My-bot → the rest continues')
        : t('설치 후 PC 재시작 1회 → My-bot 실행 시 나머지 자동 진행', 'Restart once after install → open My-bot and the rest continues')}</li>}
      {images && <li>{t('봇 이미지: 디스크 약 4GB · 새로 만들 때 보통 10~30분 소요', 'Bot images: about 4 GB of disk · building usually takes 10–30 minutes')}</li>}
    </ul>}
    {!compact && status && !running && !steps.length && <small>{t('자동 준비 항목 없음 · 남은 항목은 항목별 안내 참고', 'Nothing left to set up automatically · see each item for the rest')}</small>}
    {run && <div className="setup-run" data-state={run.state} role={run.state === 'failed' ? 'alert' : 'status'}>
      {run.state === 'running' && <Icon name="loading" size={14} />}
      <span>{lines(run.message)}</span>
      {run.state === 'running' && <button type="button" onClick={() => void post('/api/setup/fix-all/cancel')} disabled={busy}>{t('중지', 'Stop')}</button>}
      {run.state !== 'running' && run.needsLogin && <button type="button" onClick={onAccounts}>{t('로그인 화면 열기', 'Open sign-in')}</button>}
    </div>}
    {error && <p className="setup-panel-error" role="alert">{error}</p>}
  </div>;
}
