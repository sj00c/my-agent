import { useEffect, useState } from 'react';
import type { OnePasswordAccount, OnePasswordBotVault, OnePasswordGrantInfo, OnePasswordItem, OnePasswordMove, OnePasswordStatus, OnePasswordVault } from '../../shared/credentials';
import { api, errorMessage } from './use-session';
import './connectors.css';

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const MOVE_STATE: Record<OnePasswordMove['state'], string> = { preview: '미리보기', running: '이동 중', completed: '완료', partial: '일부 실패', cancelled: '취소됨' };
const ITEM_STATE: Record<OnePasswordMove['items'][number]['status'], string> = { pending: '대기', moving: '이동 중', moved: '이동됨', failed: '실패' };
interface UseRecord { id: string; itemTitle: string; field: string; target: string; delivery: string; result: string; at: string }

function MovePanel({ move, busy, act }: { move: OnePasswordMove; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean> }) {
  const moved = move.items.filter(item => item.status === 'moved').length, failed = move.items.filter(item => item.status === 'failed').length;
  return <article className="connector-card">
    <div className="connector-title"><h3>{move.from.name} → {move.to.name}</h3><span>{MOVE_STATE[move.state]}</span></div>
    <p><progress max={move.items.length || 1} value={moved + failed} /> {moved}/{move.items.length} 이동{failed ? ` · ${failed} 실패` : ''}</p>
    {move.state === 'preview' && <p><small>아래 {move.items.length}개 항목을 이동합니다. 항목 값은 표시하지 않으며, 시작하기 전에는 아무것도 바뀌지 않습니다.</small></p>}
    <ul>{move.items.map(item => <li key={item.itemId}><small>{item.title || item.itemId} · {ITEM_STATE[item.status]}{item.error ? ` — ${item.error}` : ''}</small></li>)}</ul>
    <div className="connector-actions">
      {move.state === 'preview' && <button disabled={busy || !move.items.length} onClick={() => void act(() => api(`/api/onepassword/moves/${move.id}/start`, json('POST', {})))}>이동 시작</button>}
      {(move.state === 'partial' || move.state === 'cancelled') && <button disabled={busy} onClick={() => void act(() => api(`/api/onepassword/moves/${move.id}/retry`, json('POST', {})))}>실패·남은 항목 다시 시도</button>}
      <button disabled={busy} onClick={() => void act(() => api(`/api/onepassword/moves/${move.id}`, { method: 'DELETE' }))}>{move.state === 'running' ? '중지' : '기록 닫기'}</button>
    </div>
  </article>;
}

export function OnePasswordPanel({ sessionId }: { sessionId?: string }) {
  const [status, setStatus] = useState<OnePasswordStatus | null>(null);
  const [accounts, setAccounts] = useState<OnePasswordAccount[] | null>(null);
  const [vaults, setVaults] = useState<OnePasswordVault[]>([]);
  const [botVaults, setBotVaults] = useState<OnePasswordBotVault[]>([]);
  const [grants, setGrants] = useState<OnePasswordGrantInfo[]>([]);
  const [uses, setUses] = useState<UseRecord[]>([]);
  const [moves, setMoves] = useState<OnePasswordMove[]>([]);
  const [items, setItems] = useState<{ vaultId: string; items: OnePasswordItem[] } | null>(null);
  const [vaultName, setVaultName] = useState('');
  const [moveFrom, setMoveFrom] = useState('');
  const [moveTo, setMoveTo] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  async function refreshLight() {
    const [next, grantList, useList, moveList] = await Promise.all([
      api<OnePasswordStatus>('/api/onepassword/status'), api<{ grants: OnePasswordGrantInfo[] }>(`/api/onepassword/grants${query}`),
      api<{ uses: UseRecord[] }>(`/api/onepassword/uses${query}`), api<{ moves: OnePasswordMove[] }>('/api/onepassword/moves'),
    ]);
    setStatus(next); setGrants(grantList.grants); setUses(useList.uses); setMoves(moveList.moves);
    if (sessionId) setBotVaults((await api<{ vaults: OnePasswordBotVault[] }>(`/api/onepassword/bots/${sessionId}/vaults`)).vaults);
    return next;
  }
  // Vault listing may trigger a 1Password biometric prompt, so it only runs on connect or explicit refresh.
  async function loadVaults() { setVaults((await api<{ vaults: OnePasswordVault[] }>('/api/onepassword/vaults')).vaults); }
  useEffect(() => {
    let disposed = false;
    const reload = () => { void refreshLight().catch(reason => { if (!disposed) setError(errorMessage(reason)); }); };
    reload(); const timer = setInterval(reload, 5000);
    return () => { disposed = true; clearInterval(timer); };
  }, [query]);
  async function act(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true); setError('');
    try { await action(); await refreshLight(); return true; }
    catch (reason) { setError(errorMessage(reason)); return false; }
    finally { setBusy(false); }
  }
  const granted = new Set(botVaults.map(vault => vault.vaultId));
  const installed = status?.verified;
  return <section aria-label="1Password">
    <p>공식 1Password CLI(<code>op</code>)와 1Password 앱의 생체 인증 연동으로 연결합니다. 서비스 계정 토큰은 사용하지 않습니다. 봇은 허용된 보관함의 항목 이름·종류·웹사이트만 볼 수 있고, 값을 쓰려면 항목·대상 사이트(또는 환경)를 명시한 요청을 승인해야 합니다.</p>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {status && !status.supported && <p role="alert">1Password 연결은 macOS에서만 지원합니다.</p>}
    {status && <article className="connector-card">
      <div className="connector-title"><h3>1Password CLI</h3><span>{installed ? `설치됨 · v${status.version}` : status.cliPath ? '확인 실패' : '설치 필요'}</span></div>
      {status.error && <p className="connector-error">{status.error}</p>}
      {!status.desktopApp && <p><small>1Password 앱이 /Applications에 없습니다. 생체 인증 연동에는 1Password 8 앱이 필요합니다.</small></p>}
      {!installed && <>
        <p><small>설치 명령: <code>brew install --cask 1password-cli</code> — 직접 시작한 경우에만 실행되며, 설치된 실행 파일은 1Password 공식 코드 서명을 확인한 뒤 사용합니다.</small></p>
        <div className="connector-actions">
          <button disabled={busy || !status.canInstall || status.setup.state === 'installing'} onClick={() => void act(() => api('/api/onepassword/setup', json('POST', {})))}>Homebrew로 설치</button>
          {status.setup.state === 'installing' && <button onClick={() => void act(() => api('/api/onepassword/setup', { method: 'DELETE' }))}>설치 취소</button>}
        </div>
        {status.setup.state !== 'idle' && <p><small>설치 상태: {status.setup.state}{status.setup.error ? ` — ${status.setup.error}` : ''}</small></p>}
        {!status.canInstall && <p><small>Homebrew가 없습니다. 1Password 개발자 문서의 안내에 따라 CLI를 직접 설치하세요.</small></p>}
      </>}
      {installed && <p><small>1Password 앱 → 설정 → 개발자에서 “1Password CLI와 통합”을 켜야 합니다.</small></p>}
    </article>}
    {installed && !status?.connection && <article className="connector-card">
      <h3>계정 연결</h3>
      <div className="connector-actions"><button disabled={busy} onClick={() => void act(async () => setAccounts((await api<{ accounts: OnePasswordAccount[] }>('/api/onepassword/accounts')).accounts))}>1Password 앱의 계정 불러오기</button></div>
      {accounts && !accounts.length && <p>1Password 앱에 추가된 계정이 없습니다.</p>}
      {accounts?.map(account => <div className="connector-actions" key={account.accountUuid}><span>{account.email} · {account.url}</span><button disabled={busy} onClick={() => void act(async () => { await api('/api/onepassword/connect', json('POST', { accountUuid: account.accountUuid })); await loadVaults(); })}>연결 (1Password 앱에서 승인)</button></div>)}
    </article>}
    {status?.connection && <>
      <article className="connector-card">
        <div className="connector-title"><h3>{status.connection.email}</h3><span>연결됨</span></div>
        <p><small>{status.connection.url} · {new Date(status.connection.connectedAt).toLocaleString()} 연결</small></p>
        <div className="connector-actions">
          <button disabled={busy} onClick={() => void act(loadVaults)}>보관함 불러오기</button>
          <button disabled={busy} onClick={() => { if (window.confirm('1Password 연결을 해제할까요? 모든 봇의 보관함 권한과 사용 승인이 제거됩니다.')) void act(() => api('/api/onepassword/connect', { method: 'DELETE' })); }}>연결 해제</button>
        </div>
      </article>
      {vaults.length > 0 && <article className="connector-card">
        <h3>보관함</h3>
        {!sessionId && <p><small>봇을 선택하면 그 봇이 사용할 수 있는 보관함을 지정할 수 있습니다.</small></p>}
        {vaults.map(vault => <div key={vault.vaultId}>
          <div className="connector-actions">
            {sessionId ? <label className="connector-check"><input type="checkbox" disabled={busy} checked={granted.has(vault.vaultId)} onChange={event => {
              const next = event.target.checked ? [...granted, vault.vaultId] : [...granted].filter(id => id !== vault.vaultId);
              void act(() => api(`/api/onepassword/bots/${sessionId}/vaults`, json('PUT', { vaultIds: next })));
            }} />{vault.name} — 현재 봇이 사용 요청 가능</label> : <strong>{vault.name}</strong>}
            <button disabled={busy} onClick={() => void act(async () => setItems(items?.vaultId === vault.vaultId ? null : { vaultId: vault.vaultId, items: (await api<{ items: OnePasswordItem[] }>(`/api/onepassword/vaults/${vault.vaultId}/items`)).items }))}>{items?.vaultId === vault.vaultId ? '항목 닫기' : '항목 보기'}</button>
          </div>
          {items?.vaultId === vault.vaultId && <ul>{items.items.map(item => <li key={item.itemId}><small>{item.title} · {item.category}{item.urls[0] ? ` · ${item.urls[0]}` : ''}</small></li>)}{!items.items.length && <li><small>항목이 없습니다.</small></li>}</ul>}
        </div>)}
        <form onSubmit={event => { event.preventDefault(); void act(async () => { await api('/api/onepassword/vaults', json('POST', { name: vaultName })); setVaultName(''); await loadVaults(); }); }}>
          <label>새 보관함 이름<input required maxLength={100} value={vaultName} onChange={event => setVaultName(event.target.value)} placeholder="My-bot" /></label>
          <button disabled={busy}>보관함 만들기</button>
        </form>
      </article>}
      {vaults.length > 1 && <article className="connector-card">
        <h3>보관함 간 항목 이동</h3>
        <p><small>이전 보관함의 모든 항목을 새 보관함으로 옮깁니다. 먼저 미리보기로 대상 항목을 확인하고, 진행 상황과 실패 항목은 이곳에 남아 다시 시도할 수 있습니다.</small></p>
        <form onSubmit={event => { event.preventDefault(); void act(() => api('/api/onepassword/moves/preview', json('POST', { fromVaultId: moveFrom, toVaultId: moveTo }))); }}>
          <div className="connector-actions">
            <label>원본<select required value={moveFrom} onChange={event => setMoveFrom(event.target.value)}><option value="">선택</option>{vaults.map(vault => <option key={vault.vaultId} value={vault.vaultId}>{vault.name}</option>)}</select></label>
            <label>대상<select required value={moveTo} onChange={event => setMoveTo(event.target.value)}><option value="">선택</option>{vaults.filter(vault => vault.vaultId !== moveFrom).map(vault => <option key={vault.vaultId} value={vault.vaultId}>{vault.name}</option>)}</select></label>
          </div>
          <button disabled={busy || !moveFrom || !moveTo}>미리보기</button>
        </form>
      </article>}
      {moves.map(move => <MovePanel key={move.id} move={move} busy={busy} act={act} />)}
      {sessionId && botVaults.length > 0 && vaults.length === 0 && <p><small>현재 봇 허용 보관함: {botVaults.map(vault => vault.name).join(', ')}</small></p>}
    </>}
    {grants.length > 0 && <article className="connector-card">
      <h3>활성 사용 승인</h3>
      {grants.map(grant => <div className="connector-actions" key={grant.id}><span>{grant.itemTitle} ({grant.vaultName}) · {grant.field} · {grant.target} · {new Date(grant.expiresAt).toLocaleTimeString()}까지</span><button disabled={busy} onClick={() => void act(() => api(`/api/onepassword/grants/${grant.id}`, { method: 'DELETE' }))}>취소</button></div>)}
    </article>}
    {uses.length > 0 && <details className="connector-card"><summary>최근 1Password 사용 기록</summary><ul>{uses.map(use => <li key={use.id}><small>{new Date(use.at).toLocaleString()} · {use.itemTitle} · {use.field} · {use.target} · {use.delivery} · {use.result}</small></li>)}</ul></details>}
  </section>;
}
