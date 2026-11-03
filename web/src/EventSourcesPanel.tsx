import { useState } from 'react';
import { Icon } from './Icon';
import { SECURE_STORE } from './platform';
import type { ListenerConnection, ListenerState, SlackStatus } from '../../shared/automation';

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}
export const listenerStateLabel: Record<ListenerState | SlackStatus['state'], string> = {
  listening: '수신 중', idle: '대기 (연결된 루틴 없음)', error: '오류', disconnected: '연결 끊김',
  connecting: '연결 중', connected: '연결됨', missing_scopes: '권한(scope) 부족', wrong_workspace: '다른 워크스페이스', reinstall_needed: '앱 재설치 필요',
};
const when = (value: string | null) => value ? new Date(value).toLocaleString() : '없음';

/** GitHub/Linear account connections used by provider-triggered routines. Slack is managed in the Slack bot page. */
export function EventSourcesPanel({ connections, slack, onChanged }: { connections: ListenerConnection[]; slack: SlackStatus | null; onChanged: () => Promise<void> }) {
  const [provider, setProvider] = useState<'github' | 'linear'>('github');
  const [label, setLabel] = useState('');
  const [token, setToken] = useState('');
  const [replacing, setReplacing] = useState<string | null>(null);
  const [replacement, setReplacement] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const act = async (operation: () => Promise<void>) => {
    setBusy(true); setError(''); setNotice('');
    try { await operation(); await onChanged(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); }
  };
  const connect = (importGhToken: boolean) => {
    if (importGhToken && !window.confirm(`GitHub CLI(gh)에 로그인된 github.com 계정의 토큰을 읽어 My-bot이 ${SECURE_STORE}에 저장합니다. 이 토큰은 gh 로그인과 같은 권한을 가집니다. 계속할까요?`)) return;
    void act(async () => {
      await request('/api/listeners', 'POST', importGhToken ? { provider: 'github', label, importGhToken: true, confirmed: true } : { provider, label, token });
      setToken(''); setLabel(''); setNotice('연결했습니다. 루틴 편집기에서 이 계정을 이벤트 트리거로 선택하세요.');
    });
  };
  return <section className="automation-use event-sources" aria-label="이벤트 소스 연결">
    <h3><Icon name="cable" size={16} />이벤트 소스 연결</h3>
    <p>공개 URL 없이 이 컴퓨터에서 동작합니다. GitHub·Linear는 약 1분마다 변경분을 확인하고(커서 저장·중복 제거), Slack은 Socket Mode로 실시간 수신합니다. 토큰은 {SECURE_STORE}에만 저장되며 봇에게 전달되지 않습니다. My-bot이 켜져 있어야 합니다.</p>
    {error && <p className="automation-message" role="alert">{error}</p>}{notice && <p className="automation-message" role="status">{notice}</p>}
    <ul className="event-source-list">
      {connections.map(connection => <li key={connection.id}>
        <div className="event-source-head"><strong>{connection.label}</strong><span className={`event-source-state ${connection.state}`}>{listenerStateLabel[connection.state]}</span></div>
        <small>{connection.provider === 'github' ? 'GitHub' : 'Linear'} · {connection.account ?? '알 수 없는 계정'}{connection.workspace ? ` · ${connection.workspace}` : ''}{connection.credentialSource === 'gh-cli' ? ' · gh CLI 토큰' : ''} · 루틴 {connection.subscriptions}개</small>
        <small>마지막 확인: {when(connection.lastPolledAt)} · 마지막 이벤트: {when(connection.lastEventAt)}{connection.scopes ? ` · scopes: ${connection.scopes.join(', ') || '없음'}` : ''}</small>
        {connection.error && <p role="status">{connection.error}</p>}
        <details><summary>{connection.provider === 'github' ? '접근 가능한 저장소' : '접근 가능한 팀'} {connection.grants.length}{connection.grantsTruncated ? '+' : ''}개</summary><ul>{connection.grants.map(grant => <li key={grant.id}><code>{grant.name}</code></li>)}</ul>{connection.grantsTruncated && <small>목록이 잘렸습니다. 목록에 없는 저장소도 직접 입력할 수 있습니다.</small>}</details>
        <div className="automation-actions">
          <button type="button" disabled={busy} onClick={() => void act(async () => { await request(`/api/listeners/${connection.id}/refresh`, 'POST', {}); setNotice('계정과 권한을 다시 확인했습니다.'); })}><Icon name="refresh" size={14} />권한 새로고침</button>
          <button type="button" disabled={busy || connection.subscriptions === 0} onClick={() => void act(async () => { await request(`/api/listeners/${connection.id}/poll`, 'POST', {}); setNotice('지금 확인했습니다.'); })}>지금 확인</button>
          <button type="button" disabled={busy} onClick={() => { setReplacing(replacing === connection.id ? null : connection.id); setReplacement(''); }}>토큰 교체</button>
          <button type="button" disabled={busy} onClick={() => { if (window.confirm(`이 연결을 삭제할까요? ${SECURE_STORE}의 토큰이 지워지고, 이 연결을 쓰는 루틴은 일시정지됩니다.`)) void act(async () => { const data = await request<{ pausedRoutines: number }>(`/api/listeners/${connection.id}`, 'DELETE'); setNotice(`연결을 삭제했습니다. 일시정지된 루틴: ${data.pausedRoutines}개`); }); }}><Icon name="trash" size={14} />삭제</button>
        </div>
        {replacing === connection.id && <form className="automation-row" onSubmit={event => { event.preventDefault(); void act(async () => { await request(`/api/listeners/${connection.id}`, 'PATCH', { token: replacement }); setReplacing(null); setReplacement(''); setNotice('토큰을 교체했습니다.'); }); }}>
          <label>새 토큰<input type="password" autoComplete="off" spellCheck={false} required value={replacement} onChange={event => setReplacement(event.target.value)} /></label>
          <button type="submit" disabled={busy}>저장</button>
          {connection.provider === 'github' && <button type="button" disabled={busy} onClick={() => { if (window.confirm('gh CLI 토큰으로 교체할까요? 같은 GitHub 계정이어야 합니다.')) void act(async () => { await request(`/api/listeners/${connection.id}`, 'PATCH', { importGhToken: true, confirmed: true }); setReplacing(null); setNotice('gh CLI 토큰으로 교체했습니다.'); }); }}>gh CLI에서 가져오기</button>}
        </form>}
      </li>)}
      <li>
        <div className="event-source-head"><strong>Slack{slack?.teamName ? ` · ${slack.teamName}` : ''}</strong><span className={`event-source-state ${slack?.state ?? 'disconnected'}`}>{listenerStateLabel[slack?.state ?? 'disconnected']}</span></div>
        <small>{slack?.configured ? `봇이 들어가 있는 채널 ${slack.channels.length}개 · 연결 ID: slack` : 'Slack은 “Slack 봇” 화면에서 내 Slack 앱 토큰으로 연결합니다.'}</small>
        {slack?.error && <p role="status">{slack.error}</p>}
      </li>
    </ul>
    <form className="event-source-add" onSubmit={event => { event.preventDefault(); connect(false); }}>
      <div className="automation-row">
        <label>서비스<select value={provider} onChange={event => setProvider(event.target.value as 'github' | 'linear')}><option value="github">GitHub</option><option value="linear">Linear</option></select></label>
        <label>이름 (선택)<input value={label} maxLength={80} placeholder={provider === 'github' ? 'GitHub · 회사 계정' : 'Linear · 팀'} onChange={event => setLabel(event.target.value)} /></label>
      </div>
      <label>{provider === 'github' ? 'GitHub personal access token' : 'Linear personal API key'}<input type="password" autoComplete="off" spellCheck={false} value={token} required placeholder={provider === 'github' ? 'github_pat_… 또는 ghp_…' : 'lin_api_…'} onChange={event => setToken(event.target.value)} /></label>
      <small>{provider === 'github' ? 'Fine-grained 토큰은 Metadata·Issues·Pull requests 읽기 권한이면 됩니다. “내 GitHub 알림” 이벤트는 notifications 범위가 있는 classic 토큰이 필요합니다.' : 'Linear → Settings → Security & access → Personal API keys에서 만든 키입니다. 읽기 권한이면 충분합니다.'}</small>
      <div className="automation-actions">
        <button type="submit" disabled={busy}>연결</button>
        {provider === 'github' && <button type="button" disabled={busy} onClick={() => connect(true)}>gh CLI 토큰 가져오기…</button>}
      </div>
    </form>
  </section>;
}
