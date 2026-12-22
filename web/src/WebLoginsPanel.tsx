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

const kistOrigin = 'https://nsso.kist.re.kr';

function LoginForm({ login, kist, bots, busy, onSubmit, onCancel, t }: { login?: WebLoginInfo; kist?: boolean; bots: ProductBot[]; busy: boolean; onSubmit(body: Record<string, unknown>): Promise<boolean>; onCancel(): void; t: Translate }) {
  const [label, setLabel] = useState(login?.label ?? (kist ? t('KIST 통합로그인', 'KIST SSO') : ''));
  const [origins, setOrigins] = useState(login?.origins.join('\n') ?? (kist ? kistOrigin : ''));
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [limited, setLimited] = useState(login ? !login.allBots : false);
  const [botIds, setBotIds] = useState<string[]>(login?.botIds ?? []);
  return <form className="settings-account-form" onSubmit={event => {
    event.preventDefault();
    const body: Record<string, unknown> = { label, origins: origins.split(/[\s,]+/).filter(Boolean), botIds: limited ? botIds : [] };
    if (username) body.username = username;
    if (password) body.password = password;
    void onSubmit(body).then(saved => { if (saved) { setUsername(''); setPassword(''); } });
  }}>
    <label>{t('이름', 'Name')}<input required autoFocus autoComplete="off" value={label} maxLength={60} onChange={event => setLabel(event.target.value)} placeholder={t('예: 회사 통합로그인', 'e.g. Company SSO')} /></label>
    <label>{t('사이트 주소', 'Site address')}<textarea required rows={2} value={origins} onChange={event => setOrigins(event.target.value)} placeholder="https://sso.example.com" /><small>{t('https만 · 한 줄에 하나 · 이 주소에서만 입력됨', 'https only · one per line · filled only on these addresses')}</small></label>
    <label>{t('아이디', 'Username')}<input required={!login} autoComplete="off" value={username} maxLength={256} onChange={event => setUsername(event.target.value)} placeholder={login ? t(`현재 ${login.usernameHint || '저장됨'} · 바꿀 때만 입력`, `Now ${login.usernameHint || 'saved'} · enter only to change`) : undefined} /></label>
    <label>{t('비밀번호', 'Password')}<input required={!login} type="password" autoComplete="new-password" value={password} maxLength={512} onChange={event => setPassword(event.target.value)} placeholder={login ? t('바꿀 때만 입력', 'Enter only to change') : undefined} /></label>
    <label>{t('사용할 봇', 'Bots')}<select value={limited ? 'some' : 'all'} onChange={event => setLimited(event.target.value === 'some')}><option value="all">{t('모든 봇', 'All bots')}</option><option value="some">{t('일부 봇', 'Some bots')}</option></select></label>
    {limited && <fieldset>{!bots.length && <p><small>{t('봇 목록을 불러오지 못함', 'Could not load the bot list')}</small></p>}
      {bots.map(bot => <label className="connector-check" key={bot.id}><input type="checkbox" checked={botIds.includes(bot.id)} onChange={event => setBotIds(current => event.target.checked ? [...current, bot.id] : current.filter(id => id !== bot.id))} />{botName(bot)}</label>)}
    </fieldset>}
    <div className="connector-actions"><button disabled={busy || limited && !botIds.length}>{t('저장', 'Save')}</button><button type="button" onClick={onCancel}>{t('취소', 'Cancel')}</button></div>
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
  const [adding, setAdding] = useState<false | 'kist' | 'custom'>(false);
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
  const host = (origin: string) => { try { return new URL(origin).host; } catch { return origin; } };
  return <section aria-label={t('웹 로그인', 'Web logins')}>
    <ul className="settings-facts">
      <li>{t('봇 브라우저가 등록한 사이트에서 대신 로그인', 'The bot browser signs in on the registered sites')}</li>
      <li>{t(`${SECURE_STORE}에 보관 · 봇은 아이디·비밀번호를 볼 수 없음`, `Kept in ${SECURE_STORE} · the bot cannot see the username or password`)}</li>
      <li>{t('OTP·보안 문자는 직접 입력', 'OTP and CAPTCHA are entered by you')}</li>
    </ul>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {!supported && <p role="alert">{t(`${SECURE_STORE} 필요 · 평문 저장 안 함`, `${SECURE_STORE} required · never stored as plain text`)}</p>}
    <div className="gk-card settings-list">
      {!logins.length && <p className="settings-empty">{t('저장된 웹 로그인 없음', 'No saved web logins')}</p>}
      {logins.map(login => <div key={login.id} className="settings-list-item">
        <div className="settings-account-row">
          <div><strong>{login.label}</strong><small>{login.origins.map(host).join(' · ')} · {t('아이디', 'username')} {login.usernameHint || '••••••'}</small></div>
          <span className="gk-badge">{login.allBots ? t('모든 봇', 'All bots') : login.botIds.map(id => names.get(id) ?? id).join(', ') || t('허용된 봇 없음', 'No bots allowed')}</span>
          <button type="button" disabled={busy} onClick={() => { setAdding(false); setEditing(editing === login.id ? null : login.id); }}>{t('편집', 'Edit')}</button>
          <button type="button" disabled={busy} onClick={() => { if (window.confirm(t(`${login.label} 로그인 삭제`, `Delete the ${login.label} login?`))) void act(() => api(`/api/web-logins/${login.id}`, { method: 'DELETE' })); }}>{t('삭제', 'Delete')}</button>
        </div>
        {editing === login.id && <LoginForm t={t} key={login.updatedAt} login={login} bots={bots} busy={busy} onSubmit={body => act(() => api(`/api/web-logins/${login.id}`, json('PUT', body))).then(saved => { if (saved) setEditing(null); return saved; })} onCancel={() => setEditing(null)} />}
      </div>)}
      {adding ? <LoginForm t={t} kist={adding === 'kist'} bots={bots} busy={busy || !supported} onSubmit={body => act(() => api('/api/web-logins', json('POST', body))).then(saved => { if (saved) setAdding(false); return saved; })} onCancel={() => setAdding(false)} />
        : <>
          {!logins.some(login => login.origins.includes(kistOrigin)) && <button type="button" className="settings-add" disabled={!supported} onClick={() => { setEditing(null); setAdding('kist'); }}>{t('+ KIST 통합로그인', '+ KIST SSO')} · {host(kistOrigin)}</button>}
          <button type="button" className="settings-add" disabled={!supported} onClick={() => { setEditing(null); setAdding('custom'); }}>{t('+ 웹 로그인 추가', '+ Add a web login')}</button>
        </>}
    </div>
  </section>;
}
