import { useEffect, useState } from 'react';
import type { SecretInfo, SecretRequest } from '../../shared/connectors';
import { SECURE_STORE_EN } from './platform';
import { CardsPanel } from './CardsPanel';
import { OnePasswordPanel } from './OnePasswordPanel';
import { WebLoginsPanel } from './WebLoginsPanel';
import './connectors.css';

const TABS = [['secrets', '비밀값'], ['logins', '웹 로그인'], ['cards', '결제 카드'], ['onepassword', '1Password']] as const;

export function SecretsPanel({ sessionId }: { sessionId?: string }) {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>('secrets');
  return <section className="connections-panel" aria-label="Secrets vault">
    <nav className="gk-chips" aria-label="보안 저장소">{TABS.map(([id, label]) => <button key={id} type="button" aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>{label}</button>)}</nav>
    {tab === 'secrets' && <SecretValues sessionId={sessionId} />}
    {tab === 'logins' && <WebLoginsPanel />}
    {tab === 'cards' && <CardsPanel sessionId={sessionId} />}
    {tab === 'onepassword' && <OnePasswordPanel sessionId={sessionId} />}
  </section>;
}

async function secureRequest<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Secure storage operation failed.');
  return data as T;
}

function RequestedSecret({ request, disabled, submit }: { request: SecretRequest; disabled: boolean; submit(id: string, value?: string): Promise<boolean> }) {
  const [value, setValue] = useState('');
  return <form className="connector-card" onSubmit={event => { event.preventDefault(); void submit(request.id, value).then(saved => { if (saved) setValue(''); }); }}>
    <h3>Credential requested: {request.name}</h3><p>{request.reason}</p>
    <label>Secret value<input required type="password" autoComplete="new-password" value={value} onChange={event => setValue(event.target.value)} /></label>
    <small>Stored only for the requesting bot. Never sent into the conversation or shown to the model.</small>
    <div className="connector-actions"><button disabled={disabled}>Save securely</button><button type="button" disabled={disabled} onClick={() => void submit(request.id)}>Dismiss request</button></div>
  </form>;
}

function SecretValues({ sessionId }: { sessionId?: string }) {
  const [secrets, setSecrets] = useState<SecretInfo[]>([]);
  const [requests, setRequests] = useState<SecretRequest[]>([]);
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [global, setGlobal] = useState(false);
  const [replacing, setReplacing] = useState<string | null>(null);
  const [replacement, setReplacement] = useState('');
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  async function load() {
    const [vault, pending] = await Promise.all([secureRequest<{ secrets: SecretInfo[]; supported: boolean }>(`/api/secrets${query}`), secureRequest<{ requests: SecretRequest[] }>(`/api/secrets/requests${query}`)]);
    setSecrets(vault.secrets); setSupported(vault.supported); setRequests(pending.requests);
  }
  useEffect(() => {
    let disposed = false;
    const reload = () => { void Promise.all([secureRequest<{ secrets: SecretInfo[]; supported: boolean }>(`/api/secrets${query}`), secureRequest<{ requests: SecretRequest[] }>(`/api/secrets/requests${query}`)]).then(([vault, pending]) => { if (!disposed) { setSecrets(vault.secrets); setSupported(vault.supported); setRequests(pending.requests); } }).catch(reason => { if (!disposed) setError(reason.message); }); };
    reload(); const timer = setInterval(reload, 4000);
    return () => { disposed = true; clearInterval(timer); };
  }, [query]);
  async function act(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true); setError('');
    try { await action(); await load(); return true; }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Secure storage failed.'); return false; }
    finally { setBusy(false); }
  }
  return <section aria-label="Secret values">
    <header><h2>Secrets</h2><p>Credentials are stored in your {SECURE_STORE_EN}, not in conversation history. The model can reference a credential ID for approved host operations, but cannot read its value. Connector OAuth credentials are managed separately in Connected apps.</p></header>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {!supported && <p role="alert">Secure storage requires {SECURE_STORE_EN}. No plaintext fallback is used.</p>}
    {requests.map(request => <RequestedSecret key={request.id} request={request} disabled={busy || !supported} submit={(id, secret) => act(() => secureRequest(`/api/secrets/requests/${id}`, 'POST', secret === undefined ? { dismiss: true } : { value: secret }))} />)}
    <form className="connector-card" onSubmit={event => { event.preventDefault(); void act(async () => { await secureRequest('/api/secrets', 'POST', { name, value, sessionId: global || !sessionId ? null : sessionId }); setName(''); setValue(''); }); }}>
      <h3>Add credential</h3><label>Name<input required value={name} maxLength={120} onChange={event => setName(event.target.value)} placeholder="Service API key" autoComplete="off" /></label>
      <label>Secret value<input required type="password" value={value} maxLength={32000} onChange={event => setValue(event.target.value)} autoComplete="new-password" /></label>
      {sessionId ? <label className="connector-check"><input type="checkbox" checked={global} onChange={event => setGlobal(event.target.checked)} />Allow all bots to reference this credential (otherwise current bot only)</label> : <p>No bot selected: this credential will be available to all bots after approval.</p>}
      <button disabled={busy || !supported}>Save in {SECURE_STORE_EN}</button>
    </form>
    <div className="connector-actions"><h3>Saved credentials</h3><button disabled={busy} onClick={() => void act(load)}>Refresh</button></div>
    {!secrets.length && <p>No credentials in this scope.</p>}
    {secrets.map(secret => <article className="connector-card" key={secret.id}><h3>{secret.name}</h3><p>•••••••• · {secret.sessionId ? 'Current bot only' : 'All bots'}</p><small>Reference ID: <code>{secret.id}</code></small><p><small>Updated {new Date(secret.updatedAt).toLocaleString()}</small></p>
      <div className="connector-actions"><button disabled={busy} onClick={() => { setReplacing(replacing === secret.id ? null : secret.id); setReplacement(''); }}>Replace value</button><button disabled={busy} onClick={() => { if (window.confirm(`Delete ${secret.name} from ${SECURE_STORE_EN}?`)) void act(() => secureRequest(`/api/secrets/${secret.id}`, 'DELETE')); }}>Delete</button></div>
      {replacing === secret.id && <form onSubmit={event => { event.preventDefault(); void act(async () => { await secureRequest(`/api/secrets/${secret.id}`, 'PUT', { value: replacement }); setReplacement(''); setReplacing(null); }); }}><label>Replacement value<input required type="password" value={replacement} autoComplete="new-password" onChange={event => setReplacement(event.target.value)} /></label><button disabled={busy}>Save replacement</button></form>}
    </article>)}
  </section>;
}
