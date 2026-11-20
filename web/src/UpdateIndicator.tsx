import { useCallback, useEffect, useRef, useState } from 'react';
import type { DevChannel, LocalUpdateStatus } from '../../shared/preferences';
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

const short = (sha: string) => sha.slice(0, 7);
const when = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

function CiBadge({ git }: { git: DevChannel }) {
  const text = { success: 'CI 통과', failure: 'CI 실패', pending: 'CI 진행 중', none: git.ahead ? '푸시 안 됨' : 'CI 없음', unknown: 'CI 확인 못 함' }[git.ci];
  const body = <span className={`update-ci ${git.ci}`}>{git.ci === 'pending' ? <Icon name="loading" size={12} /> : <i aria-hidden="true" />}{text}</span>;
  return git.ciUrl ? <a href={git.ciUrl} target="_blank" rel="noreferrer">{body}</a> : body;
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

  const act = async (action: 'check' | 'apply' | 'restart') => {
    setBusy(true); setError('');
    try {
      if (action === 'restart') {
        if (!window.agentDeskDesktop) throw new Error('데스크톱 앱에서만 재시작할 수 있습니다.');
        await window.agentDeskDesktop.restartForUpdate();
      } else setStatus(await api<LocalUpdateStatus>(`/api/preferences/update/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: action === 'apply' }) }));
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); }
  };

  // Packaged installs have no checkout (no git) and cannot rebuild; the icon appears after the first check.
  if (!status || (!status.git && (status.state === 'unchecked' || status.state === 'current'))) return null;
  const tone = updateTone(status);
  const git = status.git;
  const incoming = git?.following ? git.behind : 0;
  const label = { none: '최신 버전', ready: '업데이트 준비됨: 재시작하면 적용', available: incoming ? `업데이트 있음: 새 커밋 ${incoming}개` : git?.dirty ? '커밋 안 한 변경 반영 가능' : '실행 중인 앱이 이전 빌드: 빌드해서 반영', pending: 'CI가 끝나면 업데이트할 수 있음', failed: '업데이트할 수 없음', building: '업데이트 빌드 중' }[tone];
  const installable = status.state === 'available' && !git?.blocked;

  return <div className="update-indicator" onBlur={event => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setOpen(false); }}>
    <button ref={trigger} type="button" className={`sand-icon-button update-trigger tone-${tone}`} aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Icon name={tone === 'building' ? 'loading' : 'cloud-download'} size={16} />
      {tone !== 'none' && tone !== 'building' && <i className="update-dot" aria-hidden="true" />}
    </button>
    {open && <div className="update-panel" role="dialog" aria-label="업데이트" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); trigger.current?.focus(); } }}>
      <div className="update-heading">
        <div><strong>{label}</strong><small>{git ? `${git.branch ?? '분리된 HEAD'} · 실행 중 ${short(git.head)}${git.following ? ' · origin/dev 따라가는 중' : ' · dev가 아니라 원격 업데이트 안 받음'}` : `버전 ${status.version}`}</small></div>
        <button type="button" className="sand-icon-button" aria-label="다시 확인" title="지금 확인" disabled={busy || status.state === 'building'} onClick={() => void act('check')}><Icon name={busy ? 'loading' : 'refresh'} size={14} /></button>
      </div>
      {git && incoming > 0 && <ul className="update-commits">
        {git.incoming.map(item => <li key={item.sha}><code>{short(item.sha)}</code><span>{item.subject}</span><time dateTime={item.date}>{when(item.date)}</time></li>)}
        {git.behind > git.incoming.length && <li className="update-more">외 {git.behind - git.incoming.length}개</li>}
      </ul>}
      {git && <div className="update-meta">
        {git.target && <span>{incoming ? '설치할 커밋' : '지금 커밋'} <code>{short(git.target.sha)}</code></span>}
        <CiBadge git={git} />
        {git.ahead > 0 && <span>푸시 안 한 커밋 {git.ahead}개</span>}
        {git.dirty && <span>커밋 안 한 변경 있음</span>}
      </div>}
      {status.state === 'available' && !incoming && <p className="update-note">로컬 소스가 실행 중인 빌드와 다릅니다.</p>}
      {(status.state === 'building' || status.state === 'failed' || status.state === 'ready') && <p className="update-note" role="status">{status.message}</p>}
      {git?.blocked && <p className={`update-note${git.ci === 'pending' ? '' : ' warn'}`} role="status">{git.blocked}</p>}
      {git?.error && <p className="update-note">{git.error}</p>}
      {error && <p className="update-note warn" role="alert">{error}</p>}
      <div className="update-actions">
        {status.state === 'ready'
          ? <button type="button" className="sand-button" data-variant="primary" disabled={busy || !canRestart} title={canRestart ? '봇 작업이 없을 때 새 빌드로 바꾸고 다시 엽니다. 대화와 설정은 그대로입니다.' : '이 창을 띄운 데스크톱 앱이 서버를 직접 실행 중일 때만 재시작할 수 있습니다.'} onClick={() => void act('restart')}>재시작해서 적용</button>
          : status.state === 'available' || status.state === 'failed'
            ? <button type="button" className="sand-button" data-variant="primary" disabled={busy || !installable && status.state !== 'failed'} onClick={() => void act('apply')}>{status.state === 'failed' ? '다시 빌드' : incoming ? '받아서 빌드' : '빌드'}</button>
            : <span />}
        {status.checkedAt && <small>확인 {when(status.checkedAt)}</small>}
      </div>
    </div>}
  </div>;
}
