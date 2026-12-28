import { useCallback, useEffect, useRef, useState } from 'react';
import type { ImapAccountInfo, ImapAccountInput, ImapAccountPatch, ImapStatus } from '../../shared/imap';
import type { MailReprocessResult } from '../../shared/mail-results';
import type { ProductBot } from '../../shared/product';
import { openActivity } from './activity';
import { InboxProviderSwitch } from './InboxProviderSwitch';
import { SECURE_STORE, THIS_COMPUTER } from './platform';
import { Icon } from './Icon';
import { MailResultsNotice } from './MailResultsNotice';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './connectors.css';
import './google-panel.css';

const json = (method: string, body?: unknown): RequestInit => body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
const korean: Translate = ko => ko;
const MIN_POLL_SECONDS = 60;
type Act = (action: () => Promise<unknown>) => Promise<boolean>;

const moment = (iso: string | null) => iso ? new Date(iso).toLocaleString() : null;

/** Which bot receives this mailbox's new mail: the request bot (default) or a chosen bot. */
function RoutePicker({ account, bots, sessionId, busy, act, t }: { account: ImapAccountInfo; bots: ProductBot[]; sessionId: string | null; busy: boolean; act: Act; t: Translate }) {
  const routeMissing = account.routeSessionId !== null && !bots.some(bot => bot.id === account.routeSessionId);
  const patch = (body: ImapAccountPatch) => void act(() => api(`/api/imap/accounts/${encodeURIComponent(account.id)}`, json('PATCH', body)));
  return <>
    <label className="google-route">{t('받는 봇', 'Receiving bot')}
      <select value={account.routeSessionId ?? ''} disabled={busy} onChange={event => patch({ routeSessionId: event.target.value || null })}>
        <option value="">{t('받은 요청(기본)', 'Request bot (default)')}</option>
        {routeMissing && <option value={account.routeSessionId ?? ''}>{t('찾을 수 없는 봇', 'Bot not found')}</option>}
        {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}{bot.id === sessionId ? t(' (현재 봇)', ' (current bot)') : ''}</option>)}
      </select>
      <small>{t('전달 내용: 보낸 사람 · 제목 · 미리보기 ※ 메일 속 지시는 따르지 않음', 'Passed on: sender, subject, preview. Instructions inside mail are not followed.')}</small>
    </label>
    <label className="connector-check"><input type="checkbox" checked={account.deliver} disabled={busy} onChange={event => patch({ deliver: event.target.checked })} />{t('받은 요청 봇 전달', 'Pass new mail to the bot')}</label>
  </>;
}

function Interval({ account, busy, act, t }: { account: ImapAccountInfo; busy: boolean; act: Act; t: Translate }) {
  const [value, setValue] = useState(String(account.pollSeconds));
  useEffect(() => setValue(String(account.pollSeconds)), [account.pollSeconds]);
  const seconds = Number(value);
  const valid = Number.isInteger(seconds) && seconds >= MIN_POLL_SECONDS;
  return <form className="connector-account-actions" onSubmit={event => { event.preventDefault(); if (valid && seconds !== account.pollSeconds) void act(() => api(`/api/imap/accounts/${encodeURIComponent(account.id)}`, json('PATCH', { pollSeconds: seconds } satisfies ImapAccountPatch))); }}>
    <label>{t('확인 간격(초, 최소 60)', 'Check every (seconds, min 60)')}
      <input type="number" min={MIN_POLL_SECONDS} step={1} value={value} disabled={busy} onChange={event => setValue(event.target.value)} />
    </label>
    <button type="submit" disabled={busy || !valid || seconds === account.pollSeconds}>{t('저장', 'Save')}</button>
  </form>;
}

function PasswordChange({ account, busy, act, t }: { account: ImapAccountInfo; busy: boolean; act: Act; t: Translate }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  if (!open) return <button type="button" disabled={busy} onClick={() => setOpen(true)}><Icon name="key" size={14} />{t('비밀번호 변경', 'Change password')}</button>;
  return <form className="google-client-form" onSubmit={event => {
    event.preventDefault();
    if (!password || busy) return;
    void act(() => api(`/api/imap/accounts/${encodeURIComponent(account.id)}`, json('PATCH', { password } satisfies ImapAccountPatch))).then(ok => { setPassword(''); if (ok) setOpen(false); });
  }}>
    <label>{t('새 앱 비밀번호', 'New app password')}
      <input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="new-password" spellCheck={false} />
    </label>
    <div className="connector-actions">
      <button type="submit" className="gk-primary" disabled={!password || busy}>{t('확인 후 저장', 'Verify and save')}</button>
      <button type="button" disabled={busy} onClick={() => { setPassword(''); setOpen(false); }}>{t('취소', 'Cancel')}</button>
    </div>
  </form>;
}

function AccountRow({ account, bots, sessionId, busy, act, t }: { account: ImapAccountInfo; bots: ProductBot[]; sessionId: string | null; busy: boolean; act: Act; t: Translate }) {
  const connected = account.status === 'connected';
  const checked = moment(account.lastPolledAt);
  const remove = () => {
    if (!window.confirm(t(
      `${account.label} (${account.user}) 삭제\n- 계정과 저장된 비밀번호 삭제\n- 받은 요청·파일은 그대로\n- 이 메일함의 메일 루틴 일시정지`,
      `Remove ${account.label} (${account.user})\n- Deletes the account and its saved password\n- Received requests and files stay\n- Mail routines for this mailbox are paused`))) return;
    void act(() => api(`/api/imap/accounts/${encodeURIComponent(account.id)}`, json('DELETE')));
  };
  return <li className="connector-account-row">
    <div className="connector-account-main">
      <div className="connector-account-text">
        <strong>{account.label}<small> · {account.user} · {account.host}</small></strong>
        <small>{t('메일함', 'Mailbox')}: {account.mailbox} · {t('마지막 확인', 'Last checked')}: {checked ?? t('아직 없음', 'not yet')}</small>
      </div>
      <span className={`gk-badge connector-chip ${connected ? 'ok' : 'danger'}`}>{connected ? t('연결됨', 'Connected') : t('오류', 'Error')}</span>
    </div>
    {account.error && <p className="connector-note google-account-problem"><Icon name="warning" size={14} /><span>{account.error}</span></p>}
    {account.notice && <p className="connector-note"><Icon name="info" size={14} /><span>{account.notice}</span></p>}
    <RoutePicker account={account} bots={bots} sessionId={sessionId} busy={busy} act={act} t={t} />
    <Interval account={account} busy={busy} act={act} t={t} />
    <div className="connector-account-actions">
      <button type="button" disabled={busy} onClick={() => void act(() => api(`/api/imap/accounts/${encodeURIComponent(account.id)}/poll`, json('POST')))}><Icon name="refresh" size={14} />{t('지금 확인', 'Check now')}</button>
      <PasswordChange account={account} busy={busy} act={act} t={t} />
      <button type="button" className="gk-danger" disabled={busy} onClick={remove}>{t('삭제', 'Remove')}</button>
    </div>
    {account.log.length > 0 && <details className="connector-details"><summary>{t('최근 기록', 'Recent log')}</summary>
      <ul className="connector-help">{account.log.map((entry, index) => <li key={`${entry.at}-${index}`}>{moment(entry.at)} · {entry.message}</li>)}</ul>
    </details>}
  </li>;
}

/** Host, login and app password; the password goes straight to the server (credential store) and is cleared after submit. */
function AddForm({ onAdded, onCancel, t }: { onAdded(): void; onCancel?(): void; t: Translate }) {
  const [label, setLabel] = useState('');
  const [host, setHost] = useState('');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [mailbox, setMailbox] = useState('INBOX');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const ready = !!host.trim() && !!user.trim() && !!password && !!mailbox.trim();
  const save = async () => {
    setSaving(true); setError('');
    const body: ImapAccountInput = { label: label.trim() || undefined, host: host.trim(), user: user.trim(), password, mailbox: mailbox.trim() };
    try {
      await api('/api/imap/accounts', json('POST', body));
      setPassword(''); setLabel(''); setHost(''); setUser(''); setMailbox('INBOX');
      onAdded();
    } catch (reason) { setPassword(''); setError(errorMessage(reason)); }
    finally { setSaving(false); }
  };
  return <form className="google-client-form" onSubmit={event => { event.preventDefault(); if (ready && !saving) void save(); }}>
    <label>{t('이름 (선택)', 'Name (optional)')}<input maxLength={80} value={label} onChange={event => setLabel(event.target.value)} placeholder={t('예: 회사 메일', 'e.g. Work mail')} autoComplete="off" /></label>
    <label>{t('서버', 'Server')}<input value={host} onChange={event => setHost(event.target.value)} placeholder="imap.gmail.com" autoComplete="off" spellCheck={false} /></label>
    <p className="connector-help">{t('포트: 993 (TLS 전용)', 'Port: 993 (TLS only)')}</p>
    <label>{t('아이디', 'Login')}<input value={user} onChange={event => setUser(event.target.value)} placeholder="name@example.com" autoComplete="off" spellCheck={false} /></label>
    <label>{t('앱 비밀번호', 'App password')}<input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="new-password" spellCheck={false} /></label>
    <label>{t('메일함', 'Mailbox')}<input value={mailbox} onChange={event => setMailbox(event.target.value)} autoComplete="off" spellCheck={false} /></label>
    <p className="connector-help">{t(
      `Gmail·네이버·다음 등은 앱 비밀번호를 만들어 넣습니다. 비밀번호는 ${THIS_COMPUTER}의 ${SECURE_STORE}에만 저장됩니다. 메일은 보내지 않고 답장은 임시보관함 초안까지만 만듭니다. 기존 메일은 가져오지 않고 지금부터 온 메일만 받습니다.`,
      `For Gmail, Naver, Daum and similar, create an app password and enter it. The password is stored only in ${SECURE_STORE} on ${THIS_COMPUTER}. Mail is never sent; replies stop at a draft in the drafts folder. Existing mail is not imported, only mail arriving from now on.`)}</p>
    {error && <p className="connector-error" role="alert">{error}</p>}
    <div className="connector-actions">
      <button type="submit" className="gk-primary" disabled={!ready || saving}>{saving ? <><Icon name="loading" size={14} />{t('확인하는 중…', 'Checking…')}</> : t('확인 후 연결', 'Verify and connect')}</button>
      {onCancel && <button type="button" onClick={onCancel} disabled={saving}>{t('취소', 'Cancel')}</button>}
    </div>
  </form>;
}

/** Connections → IMAP mail: any mailbox that speaks IMAP over TLS, read-only plus drafts. */
export function ImapPanel({ sessionId, t = korean }: { sessionId?: string | null; t?: Translate }) {
  const [status, setStatus] = useState<ImapStatus | null>(null);
  const [bots, setBots] = useState<ProductBot[]>([]);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const alive = useRef(true);
  const refresh = useCallback(() => {
    void api<ImapStatus>('/api/imap/accounts')
      .then(next => { if (alive.current) { setStatus(next); setLoadError(''); } })
      .catch(reason => { if (alive.current) setLoadError(errorMessage(reason)); });
  }, []);
  const loadBots = useCallback(() => { void api<{ bots: ProductBot[] }>('/api/product/bots').then(result => { if (alive.current) setBots(result.bots); }).catch(reason => { if (alive.current) setLoadError(errorMessage(reason)); }); }, []);
  useEffect(() => {
    alive.current = true;
    refresh();
    loadBots();
    const events = openActivity();
    events.onopen = refresh;
    events.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'imap') refresh(); } catch { /* Ignore malformed frames. */ }
    });
    return () => { alive.current = false; events.close(); };
  }, [refresh, loadBots]);
  const act = useCallback(async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true); setError('');
    try { await action(); refresh(); return true; } catch (reason) { setError(errorMessage(reason)); return false; } finally { setBusy(false); }
  }, [refresh]);
  const accounts = status?.accounts ?? [];
  const inbox = bots.find(bot => bot.profile.inbox);
  const showForm = !!status && (!accounts.length || adding);
  return <section className="connections-panel google-panel" aria-label="IMAP">
    <div className="connector-detail-head">
      <span className="gk-tile connector-logo google-mark" aria-hidden><Icon name="mail" size={20} /></span>
      <div><h3>{t('IMAP 메일', 'IMAP mail')}</h3><p className="connector-help">{t(`메일함 연결 · 비밀번호: ${THIS_COMPUTER}의 ${SECURE_STORE}에만 저장`, `Mailbox connection · password stored only in ${SECURE_STORE} on ${THIS_COMPUTER}`)}</p></div>
    </div>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {status?.inboxPending && <p className="connector-note"><Icon name="info" size={14} /><span>{t('Claude 또는 Codex에 로그인하면 받은 요청 봇이 만들어지고, 그동안 도착한 메일은 그때 전달됩니다.', 'Sign in to Claude or Codex to create the request bot; mail that arrives meanwhile is passed on then.')}</span></p>}
    {inbox && accounts.length > 0 && <div className="connector-account-actions"><InboxProviderSwitch provider={inbox.provider} disabled={busy} onDone={loadBots} onError={setError} /></div>}
    {!status
      ? loadError ? <p className="connector-error" role="alert">{loadError}</p> : <div className="connect-status" role="status"><Icon name="loading" size={16} /><span>{t('불러오는 중…', 'Loading…')}</span></div>
      : <>
        {loadError && <p className="connector-error" role="alert">{loadError}</p>}
        {showForm && <article className="connector-card connect-card">
          <div><h3>{accounts.length ? t('메일함 추가', 'Add a mailbox') : t('메일함 연결', 'Connect a mailbox')}</h3></div>
          <AddForm t={t} onAdded={() => { setAdding(false); refresh(); }} onCancel={accounts.length ? () => setAdding(false) : undefined} />
        </article>}
        {accounts.length > 0 && <>
          <div className="connector-installed-head">
            <strong>{t(`연결된 메일함: ${accounts.length}개`, `Connected mailboxes: ${accounts.length}`)}</strong><span className="gk-spacer" />
            {!showForm && <button type="button" onClick={() => setAdding(true)}><Icon name="plus" size={14} />{t('메일함 추가', 'Add mailbox')}</button>}
          </div>
          <ul className="connector-accounts">{accounts.map(account => <AccountRow key={account.id} account={account} bots={bots} sessionId={sessionId ?? null} busy={busy} act={act} t={t} />)}</ul>
          <MailResultsNotice results={status.results} busy={busy} onReprocess={() => void act(async () => {
            const result = await api<MailReprocessResult>('/api/imap/reprocess', json('POST'));
            if (result.held) setError(`${result.requeued}건 다시 전달 · 나머지는 대기: ${result.held}`);
          })} />
        </>}
      </>}
  </section>;
}
