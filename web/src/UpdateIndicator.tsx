import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalUpdateStatus } from '../../shared/preferences';
import { openActivity } from './activity';
import { Icon } from './Icon';
import { api, errorMessage } from './use-session';

/** Whether the header shows the button: something can be installed, is being installed, or failed and can be retried. */
export function updateShown(status: LocalUpdateStatus | null): boolean {
  if (!status) return false;
  if (status.state === 'ready' || status.state === 'building' || status.state === 'failed') return true;
  return status.state === 'available' && !status.git?.blocked;
}

/**
 * One header button, shown only when there is an update: pressing it pulls (fast-forward), builds and restarts into the new
 * build, waiting for busy bots. What changed lives in the dev history on GitHub, not here.
 */
export function UpdateIndicator() {
  const [status, setStatus] = useState<LocalUpdateStatus | null>(null);
  const [error, setError] = useState('');
  const [updating, setUpdating] = useState(false);
  const [waiting, setWaiting] = useState(false);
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

  const started = useRef(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!updating || !status || status.state === 'building') return;
    // A build this press started failed: stop instead of rebuilding in a loop.
    if (status.state === 'failed' && started.current) { started.current = false; setUpdating(false); setError(status.message); return; }
    let cancelled = false;
    void (async () => {
      try {
        if (status.state === 'ready') {
          if (!window.agentDeskDesktop) throw new Error('빌드는 끝났어요. 데스크톱 앱에서 누르면 재시작까지 합니다.');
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
      }
    })();
    return () => { cancelled = true; };
  }, [updating, status?.state, attempt, load]);

  if (!updateShown(status)) return null;
  const working = updating || status!.state === 'building';
  const problem = working ? '' : error || (status!.state === 'failed' ? status!.message : '');
  const title = waiting ? '봇 작업이 끝나면 이어서 진행해요.' : working ? '업데이트 중이에요. 끝나면 자동으로 재시작해요.' : problem || '받기·빌드·재시작을 한 번에 합니다. 대화와 설정은 그대로입니다.';
  return <button type="button" className={`sand-button update-button${problem ? ' failed' : ''}`} data-variant="primary" disabled={working} title={title} aria-label={title}
    onClick={() => { setError(''); setUpdating(true); }}>
    {working && <Icon name="loading" size={14} />}{working ? 'Updating…' : 'Restart to update'}
  </button>;
}
