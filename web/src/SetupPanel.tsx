import { useCallback, useEffect, useRef, useState } from 'react';
import { fixAllSteps, type SetupId, type SetupItem, type SetupJob, type SetupStatus } from '../../shared/setup';
import { openActivity } from './activity';
import { Icon } from './Icon';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './setup-panel.css';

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
    const timer = window.setInterval(() => { void load(false); }, 3000);
    return () => window.clearInterval(timer);
  }, [running, load]);
  return { status, error, checking, running, load };
}

const STATE_BADGE: Record<SetupItem['state'], { ko: string; en: string; tone: string }> = {
  ok: { ko: '준비됨', en: 'Ready', tone: ' ok' },
  missing: { ko: '없음', en: 'Missing', tone: ' warn' },
  action: { ko: '조치 필요', en: 'Action needed', tone: ' warn' },
};

/** Settings → 준비 상태: what this PC still needs, each with its own explicit fix button. */
export function SetupPanel({ t, onAccounts }: { t: Translate; onAccounts: () => void }) {
  const { status, error, checking, running, load } = useSetupStatus(true);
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
  return <section className="setup-panel" aria-label={t('준비 상태', 'Readiness')}>
    <div className="gk-row setup-panel-head">
      <p>{t('봇을 실행하고 문서를 만들기 위해 이 PC에 필요한 것들입니다. 설치·변경은 버튼을 누를 때만 진행됩니다.', 'What this PC needs to run bots and build documents. Nothing is installed or changed until you click.')}</p>
      <button type="button" onClick={() => void load(true)} disabled={checking}><Icon name={checking ? 'loading' : 'refresh'} size={14} />{t('다시 확인', 'Check again')}</button>
    </div>
    <FixAll status={status} running={running} onChanged={() => load(false)} onAccounts={onAccounts} t={t} />
    {error && <p className="setup-panel-error" role="alert">{error}</p>}
    {!status ? <p role="status">{t('이 PC를 확인하는 중…', 'Checking this PC…')}</p> : <div className="gk-card setup-list">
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
          <p className="setup-item-detail">{item.detail}</p>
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
            <p>{item.id === 'images'
              ? t('Docker 이미지를 이 PC에 저장합니다. 몇 분에서 수십 분이 걸리고 디스크를 몇 GB 사용합니다. 계속할까요?', 'This stores Docker images on this PC. It takes minutes to tens of minutes and several GB of disk. Continue?')
              : t('이 PC에 프로그램을 설치하거나 시스템 설정을 바꿉니다. Windows 관리자 권한 확인 창이 뜨면 내용을 확인하고 "예"를 누르세요. 계속할까요?', 'This installs software or changes system settings. If Windows asks for administrator permission, review it and choose Yes. Continue?')}</p>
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
  </section>;
}

function SetupJobView({ job, onCancel, cancelling, t }: { job: SetupJob; onCancel: () => void; cancelling: boolean; t: Translate }) {
  const log = useRef<HTMLPreElement>(null);
  useEffect(() => { const element = log.current; if (element) element.scrollTop = element.scrollHeight; }, [job.log.length]);
  const running = job.state === 'running';
  return <div className="setup-job" data-state={job.state}>
    <div className="gk-row">
      {running && <Icon name="loading" size={14} />}
      <span role={job.state === 'failed' ? 'alert' : 'status'}>{job.message}</span>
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
  const images = steps.some(step => step.id === 'images');
  return <div className={`setup-fix-all${compact ? ' compact' : ''}`}>
    {offer && <button type="button" className="gk-primary" disabled={busy} onClick={() => void post('/api/setup/fix-all')}>
      <Icon name={busy ? 'loading' : 'wrench'} size={14} />{run?.state === 'failed' || run?.state === 'cancelled' ? t('다시 시도', 'Try again') : t('한 번에 준비', 'Set up everything')}
    </button>}
    {offer && (installs || images) && <ul className="setup-fix-all-notes">
      {installs && <li>{t('Windows 관리자 확인 창이 뜨면 "예"를 누르세요.', 'When Windows asks for administrator permission, choose Yes.')}</li>}
      {/* Docker Desktop installs only after the restart that finishes the WSL install (server/setup.ts runSteps). */}
      {installs && <li>{consents.length > 1
        ? t('WSL을 설치하고 PC를 다시 시작한 뒤, 한 번에 준비를 한 번 더 눌러 Docker Desktop을 설치하고 다시 시작합니다. 그 뒤 My-bot을 열면 나머지를 이어서 합니다.', 'It installs WSL and you restart; then press this button again to install Docker Desktop and restart once more. Open My-bot again and it continues by itself.')
        : t('설치가 끝나면 PC를 한 번 다시 시작합니다. 그 뒤 My-bot을 열면 나머지를 이어서 합니다.', 'After the install, restart this PC once. Open My-bot again and it continues by itself.')}</li>}
      {images && <li>{t('봇 이미지는 디스크를 약 4GB 쓰고 몇 분에서 30분까지 걸립니다.', 'Bot images use about 4 GB of disk and take minutes to half an hour.')}</li>}
    </ul>}
    {!compact && status && !running && !steps.length && <small>{t('자동으로 준비할 항목이 없습니다. 남은 항목은 각 안내를 따라 주세요.', 'Nothing left to set up automatically. Follow the guidance on any remaining item.')}</small>}
    {run && <div className="setup-run" data-state={run.state} role={run.state === 'failed' ? 'alert' : 'status'}>
      {run.state === 'running' && <Icon name="loading" size={14} />}
      <span>{run.message}</span>
      {run.state === 'running' && <button type="button" onClick={() => void post('/api/setup/fix-all/cancel')} disabled={busy}>{t('중지', 'Stop')}</button>}
      {run.state !== 'running' && run.needsLogin && <button type="button" onClick={onAccounts}>{t('로그인 화면 열기', 'Open sign-in')}</button>}
    </div>}
    {error && <p className="setup-panel-error" role="alert">{error}</p>}
  </div>;
}
