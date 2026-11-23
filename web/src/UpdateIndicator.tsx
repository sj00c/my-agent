import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalUpdateStatus } from '../../shared/preferences';
import { openActivity } from './activity';
import { Icon } from './Icon';
import { api, errorMessage } from './use-session';

type Tone = 'none' | 'ready' | 'available' | 'pending' | 'failed' | 'building';

/** What the header icon says at a glance. */
export function updateTone(status: LocalUpdateStatus | null): Tone {
  if (!status) return 'none';
  if (status.state === 'building') return 'building';
  if (status.state === 'ready') return 'ready';
  if (status.state === 'failed') return 'failed';
  if (status.state !== 'available') return 'none';
  const git = status.git;
  if (git?.ci === 'failure' && git.blocked) return 'failed';
  if (git?.ci === 'pending' && git.blocked) return 'pending';
  return git?.blocked ? 'failed' : 'available';
}

/**
 * Header icon for this app's own updates: new commits pushed to origin/dev (installed only after their GitHub CI passes) and
 * local source edits that differ from the running build. One button pulls (fast-forward), builds, and then restarts when idle.
 */
export function UpdateIndicator() {
  const [status, setStatus] = useState<LocalUpdateStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [canRestart, setCanRestart] = useState(false);
  // One press runs the whole update: pull/build, then restart into the new build. Steps that must wait for bots to go idle retry on their own.
  const [updating, setUpdating] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const load = useCallback(() => api<LocalUpdateStatus>('/api/preferences/update/status').then(setStatus), []);
  useEffect(() => {
    void load().catch(() => undefined);
    const activity = openActivity();
    activity.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'local-update') void load().catch(() => undefined); } catch { /* ignore malformed events */ }
    });
    return () => activity.close();
  }, [load]);
  useEffect(() => {
    if (status?.state !== 'building') return;
    const timer = window.setInterval(() => { void load().catch(() => undefined); }, 2000);
    return () => clearInterval(timer);
  }, [status?.state, load]);
  useEffect(() => {
    if (!open) return;
    void window.agentDeskDesktop?.nativeStatus().then(native => setCanRestart(native.canRestart)).catch(() => setCanRestart(false));
  }, [open, status?.state]);

  const started = useRef(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!updating || !status || status.state === 'building') return;
    // A build this press started failed: stop instead of rebuilding in a loop; the failure message stays on screen.
    if (status.state === 'failed' && started.current) { started.current = false; setUpdating(false); return; }
    let cancelled = false;
    void (async () => {
      setBusy(true); setError('');
      try {
        if (status.state === 'ready') {
          if (!window.agentDeskDesktop) throw new Error('빌드는 끝났어요. 데스크톱 앱에서 열면 재시작까지 자동으로 합니다.');
          await window.agentDeskDesktop.restartForUpdate();
        } else if (status.state === 'available' || status.state === 'failed') {
          const next = await api<LocalUpdateStatus>('/api/preferences/update/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
          started.current = true;
          setStatus(next);
        } else setUpdating(false);
        setWaiting(false);
      } catch (cause) {
        if (cancelled) return;
        const message = errorMessage(cause);
        // Pulling, building and restarting all refuse while a bot works; try again until they are idle.
        if (/Wait for all/.test(message)) {
          setWaiting(true);
          window.setTimeout(() => { void load().catch(() => undefined).finally(() => setAttempt(value => value + 1)); }, 5000);
        } else { setError(message); setWaiting(false); setUpdating(false); started.current = false; }
      } finally { setBusy(false); }
    })();
    return () => { cancelled = true; };
  }, [updating, status?.state, attempt, load]);



  // Packaged installs have no checkout (no git) and cannot rebuild; the icon appears after the first check.
  if (!status || (!status.git && (status.state === 'unchecked' || status.state === 'current'))) return null;
  const tone = updateTone(status);
  const git = status.git;
  const label = { none: '최신 버전', ready: '업데이트 준비됨', available: '업데이트 있음', pending: '업데이트 준비 중', failed: '업데이트할 수 없음', building: '업데이트 중' }[tone];
  const installable = status.state === 'available' && !git?.blocked;
  const actionable = status.state === 'ready' || status.state === 'available' || status.state === 'failed' || status.state === 'building';
  // Only a reason the button cannot finish is shown; what is being installed is not the user's concern here.
  const problem = error || (status.state === 'failed' && !updating ? status.message : '') || (status.state === 'available' && git?.blocked) || '';

  return <div className="update-indicator" onBlur={event => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setOpen(false); }}>
    <button ref={trigger} type="button" className={`sand-icon-button update-trigger tone-${tone}`} aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Icon name={tone === 'building' ? 'loading' : 'cloud-download'} size={16} />
      {tone !== 'none' && tone !== 'building' && <i className="update-dot" aria-hidden="true" />}
    </button>
    {open && <div className="update-panel" role="dialog" aria-label="업데이트" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); trigger.current?.focus(); } }}>
      <button type="button" className="sand-button" data-variant="primary"
        disabled={!actionable || updating || busy || status.state === 'building' || status.state === 'available' && !installable || status.state === 'ready' && !canRestart}
        title={waiting ? '봇 작업이 끝나면 이어서 진행해요.' : '받기·빌드·재시작을 한 번에 합니다. 대화와 설정은 그대로입니다.'}
        onClick={() => { setError(''); setUpdating(true); }}>{!actionable ? '최신 버전' : updating || status.state === 'building' ? '업데이트 중…' : '업데이트'}</button>
      {problem && <p className="update-note warn" role="alert">{problem}</p>}
    </div>}
  </div>;
}
