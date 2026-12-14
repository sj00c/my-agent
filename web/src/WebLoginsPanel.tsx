import { watchFeatures } from './activity';
import { useEffect, useState } from 'react';
import type { WebLoginInfo } from '../../shared/credentials';
import type { ProductBot } from '../../shared/product';
import { api, errorMessage } from './use-session';
import { SECURE_STORE } from './platform';
import type { Translate } from './shell-locale';
import './connectors.css';

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const botName = (bot: ProductBot) => bot.profile.label || bot.title || bot.id;

function LoginForm({ login, bots, busy, onSubmit, onCancel, t }: { login?: WebLoginInfo; bots: ProductBot[]; busy: boolean; onSubmit(body: Record<string, unknown>): Promise<boolean>; onCancel?: () => void; t: Translate }) {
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
    <label>{t('이름', 'Name')}<input required autoComplete="off" value={label} maxLength={60} onChange={event => setLabel(event.target.value)} placeholder="KIST 통합로그인" /></label>
    <label>{t('사이트 주소 (한 줄에 하나, https만)', 'Site address (one per line, https only)')}<textarea required rows={2} value={origins} onChange={event => setOrigins(event.target.value)} placeholder="https://nsso.kist.re.kr" /></label>
    <small>{t('봇 브라우저의 현재 탭 주소가 등록한 주소와 같을 때만 입력됨', 'Filled only when the bot browser’s current tab matches a registered address')}</small>
    <label>{t('아이디', 'Username')}{login && <small> ({t(`바꿀 때만 입력 · 현재 ${login.usernameHint || '저장됨'}`, `enter only to change · now ${login.usernameHint || 'saved'}`)})</small>}<input required={!login} autoComplete="off" value={username} maxLength={256} onChange={event => setUsername(event.target.value)} /></label>
    <label>{t('비밀번호', 'Password')}{login && <small> ({t('바꿀 때만 입력 · 저장된 값은 표시되지 않음', 'enter only to change · the saved value is never shown')})</small>}<input required={!login} type="password" autoComplete="new-password" value={password} maxLength={512} onChange={event => setPassword(event.target.value)} /></label>
    <label className="connector-check"><input type="checkbox" checked={limited} onChange={event => setLimited(event.target.checked)} />{t('일부 봇만 사용 (해제 시 모든 봇)', 'Only some bots (off: all bots)')}</label>
    {limited && <fieldset>{!bots.length && <p><small>{t('봇 목록을 불러오지 못함', 'Could not load the bot list')}</small></p>}
      {bots.map(bot => <label className="connector-check" key={bot.id}><input type="checkbox" checked={botIds.includes(bot.id)} onChange={event => setBotIds(current => event.target.checked ? [...current, bot.id] : current.filter(id => id !== bot.id))} />{botName(bot)}</label>)}
    </fieldset>}
    <div className="connector-actions"><button disabled={busy || limited && !botIds.length}>{login ? t('변경 저장', 'Save changes') : t(`${SECURE_STORE}에 저장`, `Save in ${SECURE_STORE}`)}</button>{onCancel && <button type="button" onClick={onCancel}>{t('취소', 'Cancel')}</button>}</div>
  </form>;
}

/** Saved logins the bot browser fills on the registered sites. Username and password live only in the secure store. */
export function WebLoginsPanel({ t }: { t: Translate }) {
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
    reload();
    const stop = watchFeatures(topic => { if (topic === 'web-logins') reload(); }, reload);
    void api<{ bots: ProductBot[] }>('/api/product/bots').then(roster => { if (!disposed) setBots(roster.bots); }).catch(() => undefined);
    return () => { disposed = true; stop(); };
  }, []);
  async function act(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true); setError('');
    try { await action(); await load(); return true; }
    catch (reason) { setError(errorMessage(reason)); return false; }
    finally { setBusy(false); }
  }
  const names = new Map(bots.map(bot => [bot.id, botName(bot)]));
  return <section aria-label={t('웹 로그인', 'Web logins')}>
    <p>{t(`회사 SSO 등 자주 쓰는 사이트를 한 번 저장 → 봇이 로그인 화면에서 직접 로그인 (${SECURE_STORE}에 보관)`, `Save a frequently used site such as company SSO once → the bot logs in on the sign-in page (kept in ${SECURE_STORE})`)}</p>
    <p>{t('봇은 값을 볼 수 없음 · 등록한 사이트에서만 입력됨 · OTP·보안 문자는 직접 처리', 'The bot cannot see the values · filled only on registered sites · OTP and CAPTCHA are handled by you')}</p>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {!supported && <p role="alert">{t(`${SECURE_STORE} 필요 · 평문 저장은 하지 않음`, `${SECURE_STORE} required · plaintext storage is never used`)}</p>}
    <details className="connector-card"><summary>{t('웹 로그인 추가', 'Add a web login')}</summary><LoginForm t={t} bots={bots} busy={busy || !supported} onSubmit={body => act(() => api('/api/web-logins', json('POST', body)))} /></details>
    {!logins.length && <p>{t('저장된 웹 로그인 없음', 'No saved web logins')}</p>}
    {logins.map(login => <article className="connector-card" key={login.id}>
      <div className="connector-title"><h3>{login.label}</h3><span>{login.allBots ? t('모든 봇', 'All bots') : login.botIds.map(id => names.get(id) ?? id).join(', ') || t('허용된 봇 없음', 'No bots allowed')}</span></div>
      <p>{login.origins.join(', ')}</p>
      <p><small>{t('아이디', 'Username')} {login.usernameHint || '••••••'} · {t('비밀번호', 'Password')} •••••••• · {t('수정', 'Updated')} {new Date(login.updatedAt).toLocaleString()}</small></p>
      <div className="connector-actions"><button disabled={busy} onClick={() => setEditing(editing === login.id ? null : login.id)}>{t('편집', 'Edit')}</button><button disabled={busy} onClick={() => { if (window.confirm(t(`${login.label} 로그인을 ${SECURE_STORE}에서 삭제합니다.`, `Delete the ${login.label} login from ${SECURE_STORE}?`))) void act(() => api(`/api/web-logins/${login.id}`, { method: 'DELETE' })); }}>{t('삭제', 'Delete')}</button></div>
      {editing === login.id && <LoginForm t={t} key={login.updatedAt} login={login} bots={bots} busy={busy} onSubmit={body => act(() => api(`/api/web-logins/${login.id}`, json('PUT', body))).then(saved => { if (saved) setEditing(null); return saved; })} onCancel={() => setEditing(null)} />}
    </article>)}
  </section>;
}
