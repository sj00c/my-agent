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
  const day = new Date(request.createdAt).toLocaleDateString(t('ko-KR', 'en-US'), { month: 'short', day: 'numeric' });
  return <form className="connector-card secret-request" onSubmit={event => { event.preventDefault(); void submit(request.id, value).then(saved => { if (saved) setValue(''); }); }}>
    <h3>{t(`${request.title} 입력 요청`, `${request.title} requested`)}</h3>
    <p>{request.purpose}</p>
    {request.steps.length > 0 && <ol className="secret-request-steps">{request.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>}
    {request.link && <p><a href={request.link} target="_blank" rel="noreferrer">{t('발급 페이지 열기', 'Open the page')} ↗</a> <code>{new URL(request.link).host}</code></p>}
    <label>{request.title}<input required type="password" autoComplete="new-password" value={value} onChange={event => setValue(event.target.value)} /></label>
    <div className="connector-actions"><button disabled={disabled}>{t('저장', 'Save')}</button><button type="button" disabled={disabled} onClick={() => void submit(request.id)}>{t('필요 없음', 'Not needed')}</button></div>
    <small>{t(`이 봇만 사용 · 대화에 안 보임 · ${day} 요청`, `This bot only · never shown in the chat · requested ${day}`)}</small>
  </form>;
}

/** API keys and other values bots may reference by ID. Values are write-only: this page never shows them. */
export function SecretsPanel({ sessionId, t }: { sessionId?: string; t: Translate }) {
  const [secrets, setSecrets] = useState<SecretInfo[]>([]);
  const [requests, setRequests] = useState<SecretRequest[]>([]);
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [onlyThisBot, setOnlyThisBot] = useState(false);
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
  const scope = (secret: SecretInfo) => !secret.sessionId ? t('모든 봇', 'All bots') : sessionId ? t('현재 봇만', 'Current bot only') : t('특정 봇만', 'One bot only');
  return <section aria-label={t('비밀값', 'Secret values')}>
    <ul className="settings-facts">
      <li>{t('API 키처럼 봇이 ID로 불러 쓰는 값', 'Values such as API keys that bots use by ID')}</li>
      <li>{t(`${SECURE_STORE}에 보관 · 대화 기록과 AI에 전달 안 됨`, `Kept in ${SECURE_STORE} · never sent to the chat or the AI`)}</li>
      <li>{t('저장 후 다시 볼 수 없음 · 교체만 가능', 'Cannot be viewed after saving · replace only')}</li>
    </ul>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {!supported && <p role="alert">{t(`${SECURE_STORE} 필요 · 평문 저장 안 함`, `${SECURE_STORE} required · never stored as plain text`)}</p>}
    {requests.map(request => <RequestedSecret key={request.id} request={request} t={t} disabled={busy || !supported} submit={(id, secret) => act(() => submitRequest(id, secret))} />)}
    <div className="gk-card settings-list">
      {!secrets.length && <p className="settings-empty">{t('저장된 비밀값 없음', 'No saved secret values')}</p>}
      {secrets.map(secret => <div key={secret.id} className="settings-list-item">
        <div className="settings-account-row">
          <div><strong>{secret.name}</strong><small>ID <code>{secret.id}</code> · {t('수정', 'Updated')} {new Date(secret.updatedAt).toLocaleDateString()}</small></div>
          <span className="gk-badge">{scope(secret)}</span>
          <button type="button" disabled={busy} onClick={() => { setAdding(false); setReplacing(replacing === secret.id ? null : secret.id); setReplacement(''); }}>{t('교체', 'Replace')}</button>
          <button type="button" disabled={busy} onClick={() => { if (window.confirm(t(`${secret.name} 삭제`, `Delete ${secret.name}?`))) void act(() => secureRequest(`/api/secrets/${secret.id}`, 'DELETE')); }}>{t('삭제', 'Delete')}</button>
        </div>
        {replacing === secret.id && <form className="settings-account-form" onSubmit={event => { event.preventDefault(); void act(async () => { await secureRequest(`/api/secrets/${secret.id}`, 'PUT', { value: replacement }); setReplacement(''); setReplacing(null); }); }}>
          <label>{t('새 값', 'New value')}<input required autoFocus type="password" value={replacement} autoComplete="new-password" onChange={event => setReplacement(event.target.value)} /></label>
          <div className="connector-actions"><button disabled={busy || !supported}>{t('저장', 'Save')}</button><button type="button" onClick={() => setReplacing(null)}>{t('취소', 'Cancel')}</button></div>
        </form>}
      </div>)}
      {adding ? <form className="settings-account-form" onSubmit={event => { event.preventDefault(); void act(async () => { await secureRequest('/api/secrets', 'POST', { name, value, sessionId: onlyThisBot && sessionId ? sessionId : null }); setName(''); setValue(''); setOnlyThisBot(false); setAdding(false); }); }}>
        <label>{t('이름', 'Name')}<input required autoFocus value={name} maxLength={120} onChange={event => setName(event.target.value)} placeholder={t('예: OpenAI API 키', 'e.g. OpenAI API key')} autoComplete="off" /></label>
        <label>{t('값', 'Value')}<input required type="password" value={value} maxLength={32000} onChange={event => setValue(event.target.value)} autoComplete="new-password" /></label>
        {sessionId && <label>{t('사용할 봇', 'Bots')}<select value={onlyThisBot ? 'one' : 'all'} onChange={event => setOnlyThisBot(event.target.value === 'one')}><option value="all">{t('모든 봇', 'All bots')}</option><option value="one">{t('현재 봇만', 'Current bot only')}</option></select></label>}
        <div className="connector-actions"><button disabled={busy || !supported}>{t('저장', 'Save')}</button><button type="button" onClick={() => { setName(''); setValue(''); setOnlyThisBot(false); setAdding(false); }}>{t('취소', 'Cancel')}</button></div>
      </form> : <button type="button" className="settings-add" disabled={!supported} onClick={() => { setReplacing(null); setAdding(true); }}>{t('+ 비밀값 추가', '+ Add a secret value')}</button>}
    </div>
  </section>;
}
