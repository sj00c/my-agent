import { useCallback, useState } from 'react';
import { DeviceLogin } from './ConnectorsPanel';
import { Icon } from './Icon';
import { SECURE_STORE } from './platform';
import type { ListenerConnection, ListenerState } from '../../shared/automation';

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}
export const listenerStateLabel: Record<ListenerState, string> = {
  listening: '수신 중', idle: '대기 (연결된 루틴 없음)', error: '오류', disconnected: '연결 끊김',
};
const when = (value: string | null) => value ? new Date(value).toLocaleString() : '없음';
/** The Plugins → GitHub login recipe: signing in here is the same login, so bots' GitHub tools connect with it. */
const githubLogin = { catalogId: 'github', recipeId: 'login' } as const;
const credentialLabel: Record<ListenerConnection['credentialSource'], string> = { plugin: '플러그인 GitHub 로그인', token: '개인 액세스 토큰', 'gh-cli': 'gh CLI 토큰' };

/**
 * GitHub account connections used by provider-triggered routines. The default is the Plugins → GitHub login (one code
 * login, linked automatically); a personal access token or the gh CLI token is an optional alternative.
 */
export function EventSourcesPanel({ connections, onChanged }: { connections: ListenerConnection[]; onChanged: () => Promise<void> }) {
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
  const signedIn = useCallback((flowId: string) => void act(async () => {
    await request('/api/connectors/connect', 'POST', { ...githubLogin, source: 'device', flowId });
    setNotice('GitHub 계정을 연결했습니다. 루틴 편집기에서 이 계정을 이벤트 트리거로 선택하세요.');
  }), [onChanged]); // act only uses state setters and onChanged.
  const hasLogin = connections.some(connection => connection.credentialSource === 'plugin');
  const connect = (importGhToken: boolean) => {
    if (importGhToken && !window.confirm(`GitHub CLI(gh)에 로그인된 github.com 계정의 토큰을 읽어 My-bot이 ${SECURE_STORE}에 저장합니다. 이 토큰은 gh 로그인과 같은 권한을 가집니다. 계속할까요?`)) return;
    void act(async () => {
      await request('/api/listeners', 'POST', importGhToken ? { provider: 'github', label, importGhToken: true, confirmed: true } : { provider: 'github', label, token });
      setToken(''); setLabel(''); setNotice('연결했습니다. 루틴 편집기에서 이 계정을 이벤트 트리거로 선택하세요.');
    });
  };
  return <section className="automation-use event-sources" aria-label="이벤트 소스 연결">
    <h3><Icon name="cable" size={16} />이벤트 소스 연결</h3>
    <p>공개 URL 없이 이 컴퓨터에서 동작합니다. GitHub는 약 1분마다 변경분을 확인합니다(커서 저장·중복 제거). 플러그인 → GitHub에 로그인한 계정은 자동으로 여기에 연결됩니다. 로그인 정보는 {SECURE_STORE}에만 있고 봇에게 전달되지 않습니다. My-bot이 켜져 있어야 합니다.</p>
    {error && <p className="automation-message" role="alert">{error}</p>}{notice && <p className="automation-message" role="status">{notice}</p>}
    <ul className="event-source-list">
      {connections.map(connection => <li key={connection.id}>
        <div className="event-source-head"><strong>{connection.label}</strong><span className={`event-source-state ${connection.state}`}>{listenerStateLabel[connection.state]}</span></div>
        <small>GitHub · {connection.account ?? '알 수 없는 계정'} · {credentialLabel[connection.credentialSource]} · 루틴 {connection.subscriptions}개</small>
        <small>마지막 확인: {when(connection.lastPolledAt)} · 마지막 이벤트: {when(connection.lastEventAt)}{connection.scopes ? ` · scopes: ${connection.scopes.join(', ') || '없음'}` : ''}</small>
        {connection.error && <p role="status">{connection.error}</p>}
        <details><summary>접근 가능한 저장소 {connection.grants.length}{connection.grantsTruncated ? '+' : ''}개</summary><ul>{connection.grants.map(grant => <li key={grant.id}><code>{grant.name}</code></li>)}</ul>{connection.grantsTruncated && <small>목록이 잘렸습니다. 목록에 없는 저장소도 직접 입력할 수 있습니다.</small>}</details>
        <div className="automation-actions">
          <button type="button" disabled={busy} onClick={() => void act(async () => { await request(`/api/listeners/${connection.id}/refresh`, 'POST', {}); setNotice('계정과 권한을 다시 확인했습니다.'); })}><Icon name="refresh" size={14} />권한 새로고침</button>
          <button type="button" disabled={busy || connection.subscriptions === 0} onClick={() => void act(async () => { await request(`/api/listeners/${connection.id}/poll`, 'POST', {}); setNotice('지금 확인했습니다.'); })}>지금 확인</button>
          {connection.credentialSource !== 'plugin' && <button type="button" disabled={busy} onClick={() => { setReplacing(replacing === connection.id ? null : connection.id); setReplacement(''); }}>토큰 교체</button>}
          {connection.credentialSource !== 'plugin' && <button type="button" disabled={busy} onClick={() => { if (window.confirm(`이 연결을 삭제할까요? ${SECURE_STORE}의 토큰이 지워지고, 이 연결을 쓰는 루틴은 일시정지됩니다.`)) void act(async () => { const data = await request<{ pausedRoutines: number }>(`/api/listeners/${connection.id}`, 'DELETE'); setNotice(`연결을 삭제했습니다. 일시정지된 루틴: ${data.pausedRoutines}개`); }); }}><Icon name="trash" size={14} />삭제</button>}
        </div>
        {connection.credentialSource === 'plugin' && <small>로그아웃이나 다른 계정 로그인은 플러그인 → GitHub에서 합니다.</small>}
        {replacing === connection.id && <form className="automation-row" onSubmit={event => { event.preventDefault(); void act(async () => { await request(`/api/listeners/${connection.id}`, 'PATCH', { token: replacement }); setReplacing(null); setReplacement(''); setNotice('토큰을 교체했습니다.'); }); }}>
          <label>새 토큰<input type="password" autoComplete="off" spellCheck={false} required value={replacement} onChange={event => setReplacement(event.target.value)} /></label>
          <button type="submit" disabled={busy}>저장</button>
          <button type="button" disabled={busy} onClick={() => { if (window.confirm('gh CLI 토큰으로 교체할까요? 같은 GitHub 계정이어야 합니다.')) void act(async () => { await request(`/api/listeners/${connection.id}`, 'PATCH', { importGhToken: true, confirmed: true }); setReplacing(null); setNotice('gh CLI 토큰으로 교체했습니다.'); }); }}>gh CLI에서 가져오기</button>
        </form>}
      </li>)}
    </ul>
    {!hasLogin && <div className="event-source-add">
      <DeviceLogin name="GitHub" target={githubLogin} disabled={busy} onApproved={signedIn} />
      <small>화면의 코드를 GitHub 페이지에 입력하고 승인하면 끝납니다. 플러그인 → GitHub과 같은 로그인이라 봇의 GitHub 도구도 함께 연결됩니다.</small>
    </div>}
    <details className="event-source-alternative"><summary>다른 방법: 개인 액세스 토큰 또는 gh CLI (선택)</summary>
    <form className="event-source-add" onSubmit={event => { event.preventDefault(); connect(false); }}>
      <label>이름 (선택)<input value={label} maxLength={80} placeholder="GitHub · 회사 계정" onChange={event => setLabel(event.target.value)} /></label>
      <label>GitHub personal access token<input type="password" autoComplete="off" spellCheck={false} value={token} required placeholder="github_pat_… 또는 ghp_…" onChange={event => setToken(event.target.value)} /></label>
      <small>Fine-grained 토큰은 Metadata·Issues·Pull requests 읽기 권한이면 됩니다. “내 GitHub 알림” 이벤트는 notifications 범위가 있는 classic 토큰이 필요합니다.</small>
      <div className="automation-actions">
        <button type="submit" disabled={busy}>연결</button>
        <button type="button" disabled={busy} onClick={() => connect(true)}>gh CLI 토큰 가져오기…</button>
      </div>
    </form>
    </details>
  </section>;
}
