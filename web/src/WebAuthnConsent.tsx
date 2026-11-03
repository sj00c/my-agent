import { openActivity } from './activity';
import { useCallback, useEffect, useState } from 'react';
import { KeyRound, X } from 'lucide-react';
import type { WebAuthnRequestView, WebAuthnStatus } from '../../shared/computer';
import './webauthn-consent.css';

/**
 * App-wide security-key consent cards for WebAuthn requests from any conversation's isolated browser.
 * Shows the requesting origin and RP ID; collects device choice, PIN (sent only to the key), and account choice.
 */
export function WebAuthnConsent() {
  const [status, setStatus] = useState<WebAuthnStatus | null>(null);
  const [error, setError] = useState<Record<string, string>>({});
  const [now, setNow] = useState(Date.now());
  const load = useCallback(async () => {
    const response = await fetch('/api/computer-webauthn');
    if (response.ok) setStatus(await response.json() as WebAuthnStatus);
  }, []);
  useEffect(() => {
    void load();
    const activity = openActivity();
    activity.addEventListener('feature', event => {
      try {
        const data: unknown = JSON.parse(event.data);
        if (data && typeof data === 'object' && 'topic' in data && data.topic === 'computer-webauthn') void load();
      } catch { /* Ignore malformed activity frames. */ }
    });
    return () => activity.close();
  }, [load]);
  const active = !!status?.requests.length;
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const act = async (request: WebAuthnRequestView, body: Record<string, unknown>) => {
    setError(previous => ({ ...previous, [request.id]: '' }));
    const response = await fetch(`/api/computer-webauthn/requests/${encodeURIComponent(request.id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-computer-csrf': status?.csrfToken ?? '' }, body: JSON.stringify(body) });
    if (!response.ok) setError(previous => ({ ...previous, [request.id]: '요청을 처리하지 못했습니다. 다시 시도하세요.' }));
    await load();
  };
  if (!status?.requests.length) return null;
  return <div className="webauthn-consent" role="region" aria-label="보안 키 요청">
    {status.requests.map(request => <WebAuthnCard key={request.id} request={request} now={now} error={error[request.id] ?? ''} act={body => act(request, body)} />)}
  </div>;
}

function WebAuthnCard({ request, now, error, act }: { request: WebAuthnRequestView; now: number; error: string; act: (body: Record<string, unknown>) => Promise<void> }) {
  const [device, setDevice] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const chosen = request.devices.some(item => item.path === device) ? device : request.devices[0]?.path ?? '';
  const submit = async (body: Record<string, unknown>) => { setBusy(true); try { await act(body); } finally { setBusy(false); } };
  const seconds = Math.max(0, Math.round((request.expiresAt - now) / 1000));
  return <section className="webauthn-card" role="alertdialog" aria-labelledby={`webauthn-${request.id}`}>
    <header><KeyRound size={16} /><h2 id={`webauthn-${request.id}`}>{request.kind === 'get' ? '보안 키로 로그인' : '보안 키 등록'}</h2><span>{seconds}초</span>
      <button aria-label="거부" disabled={busy} onClick={() => void submit({ action: 'cancel' })}><X size={14} /></button></header>
    <dl>
      <dt>요청 출처</dt><dd><strong>{request.origin}</strong></dd>
      <dt>RP ID</dt><dd>{request.rpId}{request.rpName ? ` · ${request.rpName}` : ''}</dd>
      {request.userName && <><dt>계정</dt><dd>{request.userName}</dd></>}
      {request.device && <><dt>보안 키</dt><dd>{request.device.label}</dd></>}
    </dl>
    <p className="webauthn-note">대화 전용 브라우저의 웹페이지가 보낸 요청입니다. 출처가 예상과 다르면 거부하세요.</p>
    {request.stage === 'consent' && <>
      {request.devices.length ? <label>사용할 보안 키<select value={chosen} onChange={event => setDevice(event.target.value)}>{request.devices.map(item => <option key={item.path} value={item.path}>{item.label}</option>)}</select></label>
        : <p className="webauthn-note">연결된 보안 키가 없습니다. 키를 USB에 연결한 뒤 새로고침하세요.</p>}
      <div className="webauthn-actions">
        <button disabled={busy} onClick={() => void submit({ action: 'refresh' })}>기기 새로고침</button>
        <button disabled={busy} onClick={() => void submit({ action: 'cancel' })}>거부</button>
        <button className="primary" disabled={busy || !chosen} onClick={() => void submit({ action: 'approve', device: chosen })}>승인</button>
      </div>
    </>}
    {request.stage === 'pin' && <form onSubmit={event => { event.preventDefault(); const value = pin; setPin(''); void submit({ action: 'pin', pin: value }); }}>
      {request.pinInvalid && <p className="webauthn-error" role="alert">PIN이 올바르지 않습니다.{request.pinRetries != null ? ` 남은 시도 ${request.pinRetries}회.` : ''}</p>}
      <label>보안 키 PIN{!request.pinInvalid && request.pinRetries != null ? ` (남은 시도 ${request.pinRetries}회)` : ''}<input type="password" value={pin} onChange={event => setPin(event.target.value)} autoComplete="off" autoFocus minLength={4} maxLength={63} /></label>
      <p className="webauthn-note">PIN은 보안 키에만 전달되며 모델·대화 기록·로그에 저장되지 않습니다.</p>
      <div className="webauthn-actions"><button type="button" disabled={busy} onClick={() => void submit({ action: 'cancel' })}>취소</button><button className="primary" disabled={busy || pin.length < 4}>확인</button></div>
    </form>}
    {request.stage === 'select' && <>
      <p>사용할 계정을 선택하세요.</p>
      <div className="webauthn-accounts">{request.accounts?.map(account => <button key={account.index} disabled={busy} onClick={() => void submit({ action: 'select', index: account.index })}>{account.label}</button>)}</div>
      <div className="webauthn-actions"><button disabled={busy} onClick={() => void submit({ action: 'cancel' })}>취소</button></div>
    </>}
    {(request.stage === 'touch' || request.stage === 'working') && <>
      <p className={request.stage === 'touch' ? 'webauthn-touch' : ''} role="status">{request.message ?? (request.stage === 'touch' ? '보안 키를 터치하세요' : '처리 중')}</p>
      <div className="webauthn-actions"><button disabled={busy} onClick={() => void submit({ action: 'cancel' })}>취소</button></div>
    </>}
    {error && <p className="webauthn-error" role="alert">{error}</p>}
    <p className="webauthn-note">iCloud 키체인·Touch ID 패스키는 지원되지 않습니다. 외부 FIDO2/U2F 보안 키만 사용합니다.</p>
  </section>;
}
export default WebAuthnConsent;
