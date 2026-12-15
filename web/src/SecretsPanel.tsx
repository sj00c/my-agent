import { useCallback, useEffect, useState } from 'react';
import type { SecretInfo, SecretRequest } from '../../shared/connectors';
import { openActivity } from './activity';
import { SECURE_STORE } from './platform';
import type { Translate } from './shell-locale';
import './connectors.css';

async function secureRequest<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '보관소 작업에 실패했습니다.');
  return data as T;
}

/** Reloads `load` now and whenever the server reports a secrets change. */
function useSecretsChanges(load: () => Promise<void>, onError: (message: string) => void) {
  useEffect(() => {
    let disposed = false;
    const reload = () => { void load().catch(reason => { if (!disposed) onError(reason instanceof Error ? reason.message : String(reason)); }); };
    reload();
    const events = openActivity();
    events.addEventListener('feature', event => { try { if (JSON.parse(event.data).topic === 'secrets') reload(); } catch { /* Ignore malformed frames. */ } });
    return () => { disposed = true; events.close(); };
  }, [load, onError]);
}

async function submitRequest(id: string, secret?: string) { await secureRequest(`/api/secrets/requests/${id}`, 'POST', secret === undefined ? { dismiss: true } : { value: secret }); }

/** Pending secret requests of the open bot, shown in its chat so the user need not find the Secrets panel. */
export function SecretRequestCards({ sessionId, t }: { sessionId: string; t: Translate }) {
  const [requests, setRequests] = useState<SecretRequest[]>([]);
  const [supported, setSupported] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const query = `?sessionId=${encodeURIComponent(sessionId)}`;
  const load = useCallback(async () => {
    const [vault, pending] = await Promise.all([secureRequest<{ supported: boolean }>(`/api/secrets${query}`), secureRequest<{ requests: SecretRequest[] }>(`/api/secrets/requests${query}`)]);
    setSupported(vault.supported); setRequests(pending.requests); setError('');
  }, [query]);
  useSecretsChanges(load, setError);
  async function act(id: string, secret?: string): Promise<boolean> {
    setBusy(true); setError('');
    try { await submitRequest(id, secret); await load(); return true; }
    catch (reason) { setError(reason instanceof Error ? reason.message : t('보관소 작업 실패', 'Secure storage failed.')); return false; }
    finally { setBusy(false); }
  }
  if (!requests.length && !error) return null;
  return <>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {requests.map(request => <RequestedSecret key={request.id} request={request} t={t} disabled={busy || !supported} submit={act} />)}
  </>;
}

function RequestedSecret({ request, disabled, submit, t }: { request: SecretRequest; disabled: boolean; submit(id: string, value?: string): Promise<boolean>; t: Translate }) {
  const [value, setValue] = useState('');
  return <form className="connector-card secret-request" onSubmit={event => { event.preventDefault(); void submit(request.id, value).then(saved => { if (saved) setValue(''); }); }}>
    <h3>{t(`${request.title} 입력`, `Enter ${request.title}`)}</h3>
    <p>{request.purpose}</p>
    {request.steps.length > 0 && <ol className="secret-request-steps">{request.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>}
    {request.link && <p><a href={request.link} target="_blank" rel="noreferrer">{t('발급 페이지 열기', 'Open the page')} ↗</a> <code>{new URL(request.link).host}</code></p>}
    <label>{request.title}<input required type="password" autoComplete="new-password" value={value} onChange={event => setValue(event.target.value)} /></label>
    <div className="connector-actions"><button disabled={disabled}>{t('저장', 'Save')}</button><button type="button" disabled={disabled} onClick={() => void submit(request.id)}>{t('필요 없음', 'Not needed')}</button></div>
    <small>{t(`이 봇만 쓰고, 대화에는 보이지 않습니다. ${new Date(request.createdAt).toLocaleDateString('ko-KR', { month: 'long', day: 'numeric' })} 요청`, `Only this bot uses it; it never shows in the chat. Requested ${new Date(request.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`)}</small>
  </form>;
}

/** API keys and other values bots may reference by ID. Values are write-only: this page never shows them. */
export function SecretsPanel({ sessionId, t }: { sessionId?: string; t: Translate }) {
  const [secrets, setSecrets] = useState<SecretInfo[]>([]);
  const [requests, setRequests] = useState<SecretRequest[]>([]);
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [global, setGlobal] = useState(true);
  const [replacing, setReplacing] = useState<string | null>(null);
  const [replacement, setReplacement] = useState('');
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const load = useCallback(async () => {
    const [vault, pending] = await Promise.all([secureRequest<{ secrets: SecretInfo[]; supported: boolean }>(`/api/secrets${query}`), secureRequest<{ requests: SecretRequest[] }>(`/api/secrets/requests${query}`)]);
    setSecrets(vault.secrets); setSupported(vault.supported); setRequests(pending.requests);
  }, [query]);
  useSecretsChanges(load, setError);
  async function act(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true); setError('');
    try { await action(); await load(); return true; }
    catch (reason) { setError(reason instanceof Error ? reason.message : t('보관소 작업 실패', 'Secure storage failed.')); return false; }
    finally { setBusy(false); }
  }
  return <section aria-label={t('비밀값', 'Secret values')}>
    <p>{t(`API 키 등 봇이 참조하는 값 · ${SECURE_STORE}에 보관`, `API keys and other values bots reference · kept in ${SECURE_STORE}`)}</p>
    <p>{t('값은 대화 기록과 AI에 전달되지 않음 · 저장 후 다시 볼 수 없음', 'Values never reach the chat history or the AI · cannot be viewed after saving')}</p>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {!supported && <p role="alert">{t(`${SECURE_STORE} 필요 · 평문 저장은 하지 않음`, `${SECURE_STORE} required · plaintext storage is never used`)}</p>}
    {requests.map(request => <RequestedSecret key={request.id} request={request} t={t} disabled={busy || !supported} submit={(id, secret) => act(() => submitRequest(id, secret))} />)}
    <form className="connector-card" onSubmit={event => { event.preventDefault(); void act(async () => { await secureRequest('/api/secrets', 'POST', { name, value, sessionId: global || !sessionId ? null : sessionId }); setName(''); setValue(''); }); }}>
      <h3>{t('비밀값 추가', 'Add a secret value')}</h3>
      <label>{t('이름', 'Name')}<input required value={name} maxLength={120} onChange={event => setName(event.target.value)} placeholder={t('서비스 API 키', 'Service API key')} autoComplete="off" /></label>
      <label>{t('값', 'Value')}<input required type="password" value={value} maxLength={32000} onChange={event => setValue(event.target.value)} autoComplete="new-password" /></label>
      {sessionId ? <label className="connector-check"><input type="checkbox" checked={global} onChange={event => setGlobal(event.target.checked)} />{t('모든 봇이 사용 (해제 시 현재 봇만)', 'All bots can use it (off: current bot only)')}</label> : <p>{t('선택된 봇 없음 → 모든 봇이 사용', 'No bot selected → all bots can use it')}</p>}
      <button disabled={busy || !supported}>{t(`${SECURE_STORE}에 저장`, `Save in ${SECURE_STORE}`)}</button>
    </form>
    <div className="connector-actions"><h3>{t('저장된 비밀값', 'Saved secret values')}</h3><button disabled={busy} onClick={() => void act(load)}>{t('새로고침', 'Refresh')}</button></div>
    {!secrets.length && <p>{t('저장된 비밀값 없음', 'No saved secret values')}</p>}
    {secrets.map(secret => <article className="connector-card" key={secret.id}><h3>{secret.name}</h3><p>•••••••• · {secret.sessionId ? (sessionId ? t('현재 봇만', 'Current bot only') : t('특정 봇만', 'One bot only')) : t('모든 봇', 'All bots')}</p><small>ID: <code>{secret.id}</code> · {t('수정', 'Updated')} {new Date(secret.updatedAt).toLocaleString()}</small>
      <div className="connector-actions"><button disabled={busy} onClick={() => { setReplacing(replacing === secret.id ? null : secret.id); setReplacement(''); }}>{t('값 교체', 'Replace value')}</button><button disabled={busy} onClick={() => { if (window.confirm(t(`${secret.name}을(를) ${SECURE_STORE}에서 삭제합니다.`, `Delete ${secret.name} from ${SECURE_STORE}?`))) void act(() => secureRequest(`/api/secrets/${secret.id}`, 'DELETE')); }}>{t('삭제', 'Delete')}</button></div>
      {replacing === secret.id && <form onSubmit={event => { event.preventDefault(); void act(async () => { await secureRequest(`/api/secrets/${secret.id}`, 'PUT', { value: replacement }); setReplacement(''); setReplacing(null); }); }}><label>{t('새 값', 'New value')}<input required type="password" value={replacement} autoComplete="new-password" onChange={event => setReplacement(event.target.value)} /></label><button disabled={busy}>{t('교체 저장', 'Save replacement')}</button></form>}
    </article>)}
  </section>;
}
