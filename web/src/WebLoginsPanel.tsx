import { useEffect, useState } from 'react';
import type { WebLoginInfo } from '../../shared/credentials';
import type { ProductBot } from '../../shared/product';
import { api, errorMessage } from './use-session';
import { SECURE_STORE } from './platform';
import './connectors.css';

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const botName = (bot: ProductBot) => bot.profile.label || bot.title || bot.id;

function LoginForm({ login, bots, busy, onSubmit, onCancel }: { login?: WebLoginInfo; bots: ProductBot[]; busy: boolean; onSubmit(body: Record<string, unknown>): Promise<boolean>; onCancel?: () => void }) {
  const [label, setLabel] = useState(login?.label ?? '');
  const [origins, setOrigins] = useState(login?.origins.join('\n') ?? '');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [limited, setLimited] = useState(login ? !login.allBots : false);
  const [botIds, setBotIds] = useState<string[]>(login?.botIds ?? []);
  return <form onSubmit={event => {
    event.preventDefault();
    const body: Record<string, unknown> = { label, origins: origins.split(/[\s,]+/).filter(Boolean), botIds: limited ? botIds : [] };
    if (username) body.username = username;
    if (password) body.password = password;
    void onSubmit(body).then(saved => { if (saved) { setUsername(''); setPassword(''); if (!login) { setLabel(''); setOrigins(''); setLimited(false); setBotIds([]); } } });
  }}>
    <label>이름<input required autoComplete="off" value={label} maxLength={60} onChange={event => setLabel(event.target.value)} placeholder="KIST 통합로그인" /></label>
    <label>사이트 주소 (한 줄에 하나, https만)<textarea required rows={2} value={origins} onChange={event => setOrigins(event.target.value)} placeholder="https://nsso.kist.re.kr" /></label>
    <small>주소의 출처(https://호스트)만 저장하며, 봇 브라우저의 현재 탭이 이 출처와 정확히 같을 때만 입력됩니다.</small>
    <label>아이디{login && <small> (바꿀 때만 입력 · 현재 {login.usernameHint || '저장됨'})</small>}<input required={!login} autoComplete="off" value={username} maxLength={256} onChange={event => setUsername(event.target.value)} /></label>
    <label>비밀번호{login && <small> (바꿀 때만 입력 · 저장된 값은 다시 보여주지 않습니다)</small>}<input required={!login} type="password" autoComplete="new-password" value={password} maxLength={512} onChange={event => setPassword(event.target.value)} /></label>
    <label className="connector-check"><input type="checkbox" checked={limited} onChange={event => setLimited(event.target.checked)} />일부 봇만 사용 (해제 시 모든 봇)</label>
    {limited && <fieldset>{!bots.length && <p><small>봇 목록을 불러오지 못했습니다.</small></p>}
      {bots.map(bot => <label className="connector-check" key={bot.id}><input type="checkbox" checked={botIds.includes(bot.id)} onChange={event => setBotIds(current => event.target.checked ? [...current, bot.id] : current.filter(id => id !== bot.id))} />{botName(bot)}</label>)}
    </fieldset>}
    <div className="connector-actions"><button disabled={busy || limited && !botIds.length}>{login ? '변경 저장' : `${SECURE_STORE}에 로그인 저장`}</button>{onCancel && <button type="button" onClick={onCancel}>취소</button>}</div>
  </form>;
}

export function WebLoginsPanel() {
  const [logins, setLogins] = useState<WebLoginInfo[]>([]);
  const [bots, setBots] = useState<ProductBot[]>([]);
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  async function load() {
    const vault = await api<{ logins: WebLoginInfo[]; supported: boolean }>('/api/web-logins');
    setLogins(vault.logins); setSupported(vault.supported);
  }
  useEffect(() => {
    let disposed = false;
    const reload = () => { void api<{ logins: WebLoginInfo[]; supported: boolean }>('/api/web-logins').then(vault => { if (!disposed) { setLogins(vault.logins); setSupported(vault.supported); } }).catch(reason => { if (!disposed) setError(errorMessage(reason)); }); };
    reload(); const timer = setInterval(reload, 6000);
    void api<{ bots: ProductBot[] }>('/api/product/bots').then(roster => { if (!disposed) setBots(roster.bots); }).catch(() => undefined);
    return () => { disposed = true; clearInterval(timer); };
  }, []);
  async function act(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true); setError('');
    try { await action(); await load(); return true; }
    catch (reason) { setError(errorMessage(reason)); return false; }
    finally { setBusy(false); }
  }
  const names = new Map(bots.map(bot => [bot.id, botName(bot)]));
  return <section aria-label="웹 로그인">
    <p>회사 SSO처럼 자주 쓰는 사이트의 아이디·비밀번호를 한 번 저장해 두면, 봇이 로그인 화면에서 직접 로그인합니다. 아이디·비밀번호는 {SECURE_STORE}에만 저장됩니다. <strong>봇은 값을 보지 못하고 이 사이트에서만 입력됩니다.</strong> 입력할 때마다 로그인 이름과 사이트가 승인 카드에 표시되고, 인증 번호(OTP)·보안 문자가 나오면 봇이 실시간 화면에서 직접 처리해 달라고 요청합니다.</p>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {!supported && <p role="alert">웹 로그인 저장에는 {SECURE_STORE} 사용이 필요합니다. 평문 대체 저장소는 사용하지 않습니다.</p>}
    <details className="connector-card"><summary>웹 로그인 추가</summary><LoginForm bots={bots} busy={busy || !supported} onSubmit={body => act(() => api('/api/web-logins', json('POST', body)))} /></details>
    <h3>저장된 웹 로그인</h3>
    {!logins.length && <p>저장된 웹 로그인이 없습니다.</p>}
    {logins.map(login => <article className="connector-card" key={login.id}>
      <div className="connector-title"><h3>{login.label}</h3><span>{login.allBots ? '모든 봇' : login.botIds.map(id => names.get(id) ?? id).join(', ') || '허용된 봇 없음'}</span></div>
      <p>{login.origins.join(', ')}</p>
      <p><small>아이디 {login.usernameHint || '••••••'} · 비밀번호 •••••••• · 수정 {new Date(login.updatedAt).toLocaleString()}</small></p>
      <div className="connector-actions"><button disabled={busy} onClick={() => setEditing(editing === login.id ? null : login.id)}>편집</button><button disabled={busy} onClick={() => { if (window.confirm(`${login.label} 로그인을 ${SECURE_STORE}에서 삭제할까요?`)) void act(() => api(`/api/web-logins/${login.id}`, { method: 'DELETE' })); }}>삭제</button></div>
      {editing === login.id && <LoginForm key={login.updatedAt} login={login} bots={bots} busy={busy} onSubmit={body => act(() => api(`/api/web-logins/${login.id}`, json('PUT', body))).then(saved => { if (saved) setEditing(null); return saved; })} onCancel={() => setEditing(null)} />}
    </article>)}
  </section>;
}
