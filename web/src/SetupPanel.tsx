import { useCallback, useEffect, useRef, useState } from 'react';
import { blockingItems, fixAllSteps, type SetupId, type SetupItem, type SetupJob, type SetupStatus } from '../../shared/setup';
import { openActivity } from './activity';
import { Icon } from './Icon';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './setup-panel.css';

const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** The readiness checklist, refreshed on `setup` feature events and every few seconds while a fix is running. */
function useSetupStatus(fresh: boolean) {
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
  unsupported: { ko: '해당 없음', en: 'Not applicable', tone: '' },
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
 * First-run banner: shown while a required item is missing (until dismissed for this set of items) and opens
 * Settings → 준비 상태. `onSettled` runs when a fix finishes so the caller can refresh its own health state.
 */
export function SetupReadinessBanner({ hidden, onOpen, onAccounts, onSettled, t }: { hidden: boolean; onOpen: () => void; onAccounts: () => void; onSettled: () => void; t: Translate }) {
  const { status, running, load } = useSetupStatus(false);
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem('my-bot:setup-banner') ?? '');
  const finished = status?.jobs.filter(job => job.finishedAt).map(job => `${job.id}@${job.finishedAt}`).join(',') ?? '';
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  const seen = useRef('');
  useEffect(() => {
    if (finished && seen.current && finished !== seen.current) settledRef.current();
    seen.current = finished;
  }, [finished]);
  const blocking = status ? blockingItems(status.items) : [];
  const key = blocking.map(entry => entry.id).join(',');
  if (hidden || !((blocking.length && dismissed !== key) || status?.run?.state === 'running')) return null;
  return <div className="setup-banner" role="status">
    <Icon name="warning" size={14} />
    <p>{blocking.length ? t(`이 PC에서 봇을 쓰려면 준비가 필요합니다: ${blocking.map(entry => entry.label).join(', ')}`, `This PC needs setup before bots can run: ${blocking.map(entry => entry.label).join(', ')}`) : t('이 PC를 준비하고 있습니다.', 'Setting up this PC.')}</p>
    <button type="button" onClick={onOpen}>{t('자세히', 'Details')} <Icon name="arrow-right" size={12} /></button>
    <button type="button" aria-label={t('배너 닫기', 'Dismiss')} title={t('배너 닫기', 'Dismiss')} onClick={() => { sessionStorage.setItem('my-bot:setup-banner', key); setDismissed(key); }}><Icon name="close" size={12} /></button>
    <FixAll status={status} running={running} onChanged={() => load(false)} onAccounts={onAccounts} compact t={t} />
  </div>;
}

/**
 * "한 번에 준비": one confirmation listing every step that will run (and what Windows may ask), then the overall run
 * state; per-step progress shows on each item.
 */
function FixAll({ status, running, onChanged, onAccounts, compact = false, t }: { status: SetupStatus | null; running: boolean; onChanged: () => Promise<void>; onAccounts: () => void; compact?: boolean; t: Translate }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const steps = status ? fixAllSteps(status.items) : [];
  const run = status?.run;
  const post = async (route: string) => {
    setBusy(true); setError(''); setConfirming(false);
    try { await api(route, { method: 'POST' }); await onChanged(); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  };
  const windowsPrompt = steps.some(step => step.id === 'wsl' || step.id === 'docker');
  return <div className={`setup-fix-all${compact ? ' compact' : ''}`}>
    <div className="gk-row">
      <button type="button" className="gk-primary" disabled={!status || running || busy || !steps.length} onClick={() => setConfirming(true)}>
        <Icon name={run?.state === 'running' ? 'loading' : 'wrench'} size={14} />{t('한 번에 준비', 'Set up everything')}
      </button>
      {run?.state === 'running' && <button type="button" onClick={() => void post('/api/setup/fix-all/cancel')} disabled={busy}>{t('모두 중지', 'Stop all')}</button>}
      {!compact && status && !running && !steps.length && <small>{t('자동으로 준비할 항목이 없습니다. 남은 항목은 각 안내를 따라 주세요.', 'Nothing left to set up automatically. Follow the guidance on any remaining item.')}</small>}
    </div>
    {confirming && <div className="setup-confirm" role="alertdialog" aria-label={t('한 번에 준비', 'Set up everything')}>
      <p>{t('다음 순서로 진행합니다:', 'These steps run in order:')}</p>
      <ol>{steps.map(step => <li key={step.id}>{step.label} — {step.fix?.label}</li>)}</ol>
      <ul>
        {windowsPrompt && <li>{t('Windows 관리자 확인 창이 뜰 수 있습니다. 내용을 확인하고 "예"를 누르세요.', 'Windows may ask for administrator permission; review it and choose Yes.')}</li>}
        {windowsPrompt && <li>{t('재부팅이 필요한 설치는 모두 마친 뒤 한 번만 멈춥니다. 재부팅 후 My-bot을 열면 남은 준비를 자동으로 이어서 진행합니다.', 'Installs that need a restart all run first, then the run stops once; after restarting, open My-bot and it continues by itself.')}</li>}
        {steps.some(step => step.id === 'images') && <li>{t('봇 이미지는 디스크를 약 4GB 쓰고 몇 분에서 30분까지 걸릴 수 있습니다.', 'Bot images use about 4 GB of disk and take minutes to half an hour.')}</li>}
        <li>{t('로그인과 한글 보안 모듈(선택)은 계정·라이선스 때문에 따로 진행합니다.', 'Sign-in and the optional Hancom security module stay separate (account and licence).')}</li>
      </ul>
      <div className="gk-row">
        <button type="button" className="gk-primary" onClick={() => void post('/api/setup/fix-all')}>{t('계속', 'Continue')}</button>
        <button type="button" onClick={() => setConfirming(false)}>{t('취소', 'Cancel')}</button>
      </div>
    </div>}
    {run && <div className="setup-run" data-state={run.state} role={run.state === 'failed' ? 'alert' : 'status'}>
      {run.state === 'running' && <Icon name="loading" size={14} />}
      <span>{run.message}</span>
      {run.state !== 'running' && run.needsLogin && <button type="button" onClick={onAccounts}>{t('로그인 화면 열기', 'Open sign-in')}</button>}
    </div>}
    {error && <p className="setup-panel-error" role="alert">{error}</p>}
  </div>;
}
