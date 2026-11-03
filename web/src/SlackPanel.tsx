import { useCallback, useEffect, useState } from 'react';
import { Icon } from './Icon';
import { SECURE_STORE } from './platform';
import type { SlackStatus } from '../../shared/automation';
import type { Session } from '../../shared/types';
import { listenerStateLabel } from './EventSourcesPanel';
import './automation-panel.css';

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok && !data.status) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}
const stateHelp: Partial<Record<SlackStatus['state'], string>> = {
  connected: 'Socket Mode로 연결되어 있습니다. 허용된 사용자의 DM·멘션·연결된 스레드의 후속 메시지를 선택한 봇이 처리하고, 최종 답변을 같은 스레드에 올립니다.',
  missing_scopes: 'Slack 앱의 OAuth & Permissions에 필요한 bot scope를 추가하고(또는 매니페스트로 다시 만들고) 워크스페이스에 재설치한 뒤 다시 연결하세요.',
  wrong_workspace: '붙여넣은 토큰이 기존과 다른 워크스페이스의 것입니다. 원래 워크스페이스 토큰을 다시 넣거나, 봇을 새 워크스페이스로 옮기세요.',
  reinstall_needed: '앱이 제거되었거나 토큰이 취소되었습니다. Slack 앱을 워크스페이스에 다시 설치하고 새 Bot 토큰을 붙여넣으세요.',
  disconnected: '연결되어 있지 않습니다. My-bot이 실행 중일 때만 Slack 메시지를 받습니다.',
};

export function SlackPanel({ sessionId }: { sessionId: string | null }) {
  const [status, setStatus] = useState<SlackStatus | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [manifest, setManifest] = useState<{ manifest: unknown; createUrl: string } | null>(null);
  const [botToken, setBotToken] = useState('');
  const [appToken, setAppToken] = useState('');
  const [handler, setHandler] = useState('');
  const [allowed, setAllowed] = useState('');
  const [editingTokens, setEditingTokens] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const apply = useCallback((next: SlackStatus) => { setStatus(next); setAllowed(next.allowedUserIds.join(', ')); setHandler(current => next.handlerSessionId ?? current); }, []);
  useEffect(() => {
    let alive = true;
    const refresh = () => request<{ status: SlackStatus }>('/api/slack').then(data => { if (alive) setStatus(data.status); }).catch(reason => { if (alive) setError(String(reason)); });
    request<{ status: SlackStatus }>('/api/slack').then(data => { if (alive) apply(data.status); }).catch(reason => { if (alive) setError(String(reason)); });
    request<{ sessions: Session[] }>('/api/sessions').then(data => { if (alive) setSessions(data.sessions); }).catch(() => {});
    request<{ manifest: unknown; createUrl: string }>('/api/slack/manifest').then(data => { if (alive) setManifest(data); }).catch(() => {});
    const interval = window.setInterval(() => { void refresh(); }, 5000);
    return () => { alive = false; window.clearInterval(interval); };
  }, [apply]);
  useEffect(() => { setHandler(current => current || sessionId || ''); }, [sessionId]);
  const act = async (operation: () => Promise<void>) => {
    setBusy(true); setError(''); setNotice('');
    try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); }
  };
  const call = async (path: string, method: string, body?: unknown, done?: string): Promise<boolean> => {
    let ok = false;
    await act(async () => {
      const data = await request<{ status: SlackStatus; error?: string }>(path, method, body);
      apply(data.status);
      ok = !data.error && !['wrong_workspace', 'missing_scopes', 'reinstall_needed', 'error'].includes(data.status.state);
      if (!ok) setError(data.error ?? data.status.error ?? listenerStateLabel[data.status.state]); else if (done) setNotice(done);
    });
    return ok;
  };
  const title = (id: string) => sessions.find(session => session.id === id)?.title ?? id;
  const allowedIds = allowed.split(',').map(item => item.trim()).filter(Boolean);
  const showTokens = !status?.configured || editingTokens;
  return <section className="automation-panel" aria-label="Slack 봇">
    <header className="automation-heading"><div><h2><Icon name="comment" size={20} />Slack 봇</h2><p>내 Slack 앱으로 My-bot의 로컬 봇과 대화합니다. 공개 URL 없이 Socket Mode로 연결되며 토큰은 {SECURE_STORE}에 저장됩니다.</p></div>
      <button type="button" disabled={busy} aria-label="새로고침" onClick={() => void act(async () => { apply((await request<{ status: SlackStatus }>('/api/slack')).status); })}><Icon name="refresh" size={16} /></button></header>
    {error && <p className="automation-message" role="alert">{error}</p>}{notice && <p className="automation-message" role="status">{notice}</p>}
    {status && <section className="automation-use slack-status">
      <div className="event-source-head"><h3>{status.teamName ? `워크스페이스: ${status.teamName}` : 'Slack 연결'}</h3><span className={`event-source-state ${status.state}`}>{listenerStateLabel[status.state]}</span></div>
      {stateHelp[status.state] && <p>{stateHelp[status.state]}</p>}
      {status.error && <p role="status">{status.error}</p>}
      {status.missingScopes.length > 0 && <p>필수 scope 누락: <code>{status.missingScopes.join(', ')}</code></p>}
      {status.missingOptionalScopes.length > 0 && <p>선택 scope 누락(채널 이벤트·채널 목록·반응·이름 표시가 제한됨): <code>{status.missingOptionalScopes.join(', ')}</code></p>}
      {status.pendingTeam && <div className="automation-actions"><button type="button" disabled={busy} onClick={() => { if (window.confirm(`봇을 ${status.pendingTeam!.name} 워크스페이스로 옮길까요? 기존 스레드 연결은 모두 지워지고, Slack 이벤트 루틴은 일시정지됩니다.`)) void call('/api/slack/move', 'POST', { confirmed: true }, '새 워크스페이스로 옮겼습니다.'); }}>{status.pendingTeam.name}(으)로 옮기기</button></div>}
      {status.configured && <div className="automation-actions">
        {status.state !== 'connected' && <button type="button" disabled={busy} onClick={() => void call('/api/slack/connect', 'POST', {}, '다시 연결했습니다.')}>다시 연결</button>}
        {status.enabled && <button type="button" disabled={busy} onClick={() => void call('/api/slack/disconnect', 'POST', {}, `연결을 끊었습니다. 토큰은 ${SECURE_STORE}에 남아 있습니다.`)}><Icon name="debug-disconnect" size={14} />연결 끊기</button>}
        <button type="button" disabled={busy} onClick={() => void call('/api/slack/refresh', 'POST', {}, '채널 목록을 새로 불러왔습니다.')}>채널 새로고침</button>
        <button type="button" disabled={busy} onClick={() => setEditingTokens(!editingTokens)}>토큰 교체</button>
        <button type="button" disabled={busy} onClick={() => { if (window.confirm(`Slack 연결을 완전히 삭제할까요? ${SECURE_STORE}의 토큰, 스레드 연결, 설정이 지워지고 Slack 이벤트 루틴은 일시정지됩니다. Slack 앱 자체는 api.slack.com에서 따로 삭제하세요.`)) void call('/api/slack', 'DELETE', undefined, 'Slack 연결을 삭제했습니다.'); }}><Icon name="trash" size={14} />삭제(잊기)</button>
      </div>}
    </section>}

    {showTokens && <section className="automation-use">
      <h3>1. Slack 앱 만들기</h3>
      <ol className="slack-steps">
        <li>아래 매니페스트를 복사한 뒤 <a href={manifest?.createUrl ?? 'https://api.slack.com/apps?new_app=1'} target="_blank" rel="noreferrer">Slack 앱 만들기<Icon name="link-external" size={12} /></a> → <b>From a manifest</b> → 워크스페이스 선택 → 붙여넣기.</li>
        <li><b>Basic Information → App-Level Tokens</b>에서 <code>connections:write</code> 범위로 토큰을 만들고 <code>xapp-…</code> 값을 복사합니다.</li>
        <li><b>Install App</b>으로 워크스페이스에 설치한 뒤 <b>OAuth &amp; Permissions</b>의 <code>xoxb-…</code> Bot User OAuth Token을 복사합니다.</li>
        <li>봇과 대화하려면 Slack에서 앱에 DM을 보내거나, 채널에 <code>/invite @My-bot</code>으로 초대한 뒤 멘션하세요.</li>
      </ol>
      <div className="automation-actions"><button type="button" disabled={!manifest} onClick={() => void act(async () => { await navigator.clipboard.writeText(JSON.stringify(manifest!.manifest, null, 2)); setNotice('매니페스트 JSON을 복사했습니다.'); })}><Icon name="copy" size={14} />매니페스트 JSON 복사</button></div>
      <details className="automation-details"><summary>매니페스트 보기</summary><pre className="automation-preview">{manifest ? JSON.stringify(manifest.manifest, null, 2) : '불러오는 중…'}</pre></details>
      <h3>2. 토큰 연결</h3>
      <form onSubmit={event => { event.preventDefault(); void call('/api/slack/connect', 'POST', { botToken, appToken, ...(handler ? { handlerSessionId: handler } : {}) }, 'Slack에 연결했습니다.').then(ok => { if (ok) { setBotToken(''); setAppToken(''); setEditingTokens(false); } }); }}>
        <label>Bot User OAuth Token<input type="password" autoComplete="off" spellCheck={false} required value={botToken} placeholder="xoxb-…" onChange={event => setBotToken(event.target.value)} /></label>
        <label>App-Level Token<input type="password" autoComplete="off" spellCheck={false} required value={appToken} placeholder="xapp-…" onChange={event => setAppToken(event.target.value)} /></label>
        <label>메시지를 처리할 봇<select value={handler} onChange={event => setHandler(event.target.value)}><option value="">나중에 선택</option>{sessions.map(session => <option key={session.id} value={session.id}>{session.title}</option>)}</select></label>
        <div className="automation-actions"><button type="submit" disabled={busy}>연결</button>{editingTokens && <button type="button" onClick={() => setEditingTokens(false)}>취소</button>}</div>
      </form>
    </section>}

    {status?.configured && <section className="automation-use">
      <h3>봇과 허용된 사용자</h3>
      <p>Slack 메시지는 신뢰할 수 없는 외부 입력으로 전달됩니다. 허용 목록에 있는 Slack member ID가 보낸 메시지만 봇에게 전달되며, 승인은 항상 My-bot 앱에서 합니다. Slack 프로필 → ⋮ → <b>Copy member ID</b>로 내 ID를 확인하세요.</p>
      <form onSubmit={event => { event.preventDefault(); void call('/api/slack/settings', 'PATCH', { handlerSessionId: handler || null, allowedUserIds: allowedIds }, '설정을 저장했습니다.'); }}>
        <label>새 스레드를 처리할 봇<select value={handler} onChange={event => setHandler(event.target.value)}><option value="">선택 안 함 (메시지 처리 안 함)</option>{sessions.map(session => <option key={session.id} value={session.id}>{session.title}</option>)}</select><small>이미 시작된 스레드는 처음 연결된 봇이 계속 처리합니다.</small></label>
        <label>허용된 Slack member ID (쉼표로 구분)<input value={allowed} spellCheck={false} placeholder="U0123456789" onChange={event => setAllowed(event.target.value)} /></label>
        {status.ignoredSenders.length > 0 && <div className="slack-ignored"><small>허용되지 않아 무시된 최근 발신자:</small>{status.ignoredSenders.map(sender => <button type="button" key={sender.userId} disabled={busy} onClick={() => void call('/api/slack/settings', 'PATCH', { allowedUserIds: [...new Set([...allowedIds, sender.userId])] }, `${sender.name ?? sender.userId}을(를) 허용했습니다.`)}>허용: {sender.name ? `${sender.name} (${sender.userId})` : sender.userId}</button>)}</div>}
        {!status.allowedUserIds.length && <p role="status">허용된 사용자가 없어 모든 메시지를 무시합니다. 봇에게 DM을 보낸 뒤 위 목록에서 본인을 허용하세요.</p>}
        <div className="automation-actions"><button type="submit" disabled={busy}>저장</button></div>
      </form>
    </section>}

    {status?.configured && <section className="automation-use">
      <h3>스레드 ↔ 봇 연결</h3>
      <p>각 Slack 스레드는 처음 메시지를 받은 봇 대화에 묶입니다. 연결을 해제하면 다음 메시지부터 현재 선택한 봇이 처리합니다.</p>
      {!status.threads.length ? <p>아직 연결된 스레드가 없습니다.</p> : <ol className="automation-history">{status.threads.map(thread => <li key={`${thread.channelId}/${thread.threadTs}`}><div><strong>{status.channels.find(channel => channel.id === thread.channelId)?.name ?? thread.channelId}</strong><span>{title(thread.sessionId)} · {new Date(thread.lastMessageAt).toLocaleString()}</span></div><small>스레드 {thread.threadTs}</small><div className="automation-actions"><button type="button" disabled={busy} onClick={() => void call(`/api/slack/threads/${encodeURIComponent(thread.channelId)}/${encodeURIComponent(thread.threadTs)}`, 'DELETE', undefined, '스레드 연결을 해제했습니다.')}>연결 해제</button></div></li>)}</ol>}
      <p>Slack 이벤트로 루틴을 실행하려면 루틴 화면에서 “연결된 서비스 이벤트”를 고르고 계정으로 Slack을 선택하세요.</p>
    </section>}
    <p className="automation-help">실제 연결 확인에는 사용자의 Slack 워크스페이스와 앱이 필요합니다. My-bot이 꺼져 있으면 Slack 메시지를 받을 수 없습니다.</p>
  </section>;
}
