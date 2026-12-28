import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoogleAccountInfo, GoogleLoginAttempt, GoogleLoginState, GoogleStatus } from '../../shared/google';
import type { MailReprocessResult } from '../../shared/mail-results';
import type { ProductBot } from '../../shared/product';
import { openActivity } from './activity';
import { InboxProviderSwitch } from './InboxProviderSwitch';
import { SECURE_STORE, THIS_COMPUTER } from './platform';
import { CopyField } from './ConnectorsPanel';
import { Icon } from './Icon';
import { MailResultsNotice } from './MailResultsNotice';
import { api, ApiError, errorMessage } from './use-session';
import './connectors.css';
import './google-panel.css';

const json = (method: string, body?: unknown): RequestInit => body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };

/** Google Cloud console pages for the one-time client setup (Google Auth platform: Branding / Audience / Clients). */
const consoleLinks = {
  project: 'https://console.cloud.google.com/projectcreate',
  gmail: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com',
  branding: 'https://console.cloud.google.com/auth/branding',
  audience: 'https://console.cloud.google.com/auth/audience',
  clients: 'https://console.cloud.google.com/auth/clients',
  docs: 'https://developers.google.com/identity/protocols/oauth2/native-app',
};

const OFF = '__off';
const statusChips: Record<GoogleAccountInfo['status'], { label: string; tone: string }> = {
  connected: { label: '연결됨', tone: 'ok' }, reauth_required: { label: '다시 로그인 필요', tone: 'warn' }, error: { label: '오류', tone: 'danger' },
};

// ── Client ID / secret validation ───────────────────────────────────────────
const clientIdPattern = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;
function clientIdProblem(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  if (value.startsWith('GOCSPX-')) return '보안 비밀번호가 입력됨 → 이 칸에는 클라이언트 ID 입력';
  if (/\s/.test(value)) return '공백 없이 한 줄로 입력';
  if (!clientIdPattern.test(value)) return value.endsWith('.apps.googleusercontent.com') ? '클라이언트 ID 전체를 정확히 복사했는지 확인' : '형식: 숫자-영문.apps.googleusercontent.com';
  return '';
}
function secretProblem(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  if (clientIdPattern.test(value)) return '클라이언트 ID가 입력됨 → 이 칸에는 보안 비밀번호(GOCSPX-…) 입력';
  if (/\s/.test(value)) return '공백 없이 한 줄로 입력';
  if (value.length > 256) return '값이 너무 김 → 보안 비밀번호만 입력';
  return '';
}

/** Reads the client JSON Google offers for download right after creating the client. */
function parseClientJson(text: string): { clientId: string; clientSecret: string } | string {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return 'JSON 형식이 아님 → Google Cloud에서 받은 파일을 그대로 선택'; }
  if (!data || typeof data !== 'object') return 'Google Cloud 클라이언트 JSON 파일이 아님';
  if ('web' in data) return '웹 애플리케이션 유형 클라이언트 → 유형 “데스크톱 앱”으로 새로 만들기';
  const installed = 'installed' in data ? data.installed : null;
  if (!installed || typeof installed !== 'object' || !('client_id' in installed) || typeof installed.client_id !== 'string' || !('client_secret' in installed) || typeof installed.client_secret !== 'string')
    return 'Google Cloud 클라이언트 JSON 파일이 아님';
  return { clientId: installed.client_id, clientSecret: installed.client_secret };
}

/** JSON upload (saves at once) plus manual ID/secret entry; used by the setup wizard and "클라이언트 변경". Values go straight to the server (Keychain). */
function ClientForm({ onSaved, onCancel }: { onSaved(status: GoogleStatus): void; onCancel?(): void }) {
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const idProblem = clientIdProblem(clientId), secretIssue = secretProblem(clientSecret);
  const secretHint = !secretIssue && clientSecret.trim() && !clientSecret.trim().startsWith('GOCSPX-') ? '보통 GOCSPX-로 시작 → 값 확인' : '';
  const ready = Boolean(clientId.trim() && clientSecret.trim() && !idProblem && !secretIssue);
  const save = async (id: string, secret: string) => {
    setSaving(true); setError('');
    try {
      const status = await api<GoogleStatus>('/api/google/client', json('PUT', { clientId: id.trim(), clientSecret: secret.trim() }));
      setClientId(''); setClientSecret('');
      onSaved(status);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setSaving(false); }
  };
  // Pasting the whole downloaded JSON into either field fills both.
  const change = (set: (value: string) => void) => (value: string) => {
    if (!value.trim().startsWith('{')) { set(value); return; }
    const parsed = parseClientJson(value);
    if (typeof parsed === 'string') { setError(parsed); return; }
    setClientId(parsed.clientId); setClientSecret(parsed.clientSecret); setError('');
  };
  const upload = async (selected: File | undefined) => {
    if (!selected) return;
    if (selected.size > 64 * 1024) { setError('파일이 너무 큼 → client_secret_….json 선택'); return; }
    const parsed = parseClientJson(await selected.text());
    if (typeof parsed === 'string') { setError(parsed); return; }
    await save(parsed.clientId, parsed.clientSecret);
  };
  return <div className="google-client-form">
    <input ref={file} type="file" accept="application/json,.json" hidden onChange={event => { void upload(event.target.files?.[0]); event.target.value = ''; }} />
    <div className="connector-actions">
      <button type="button" className="gk-primary" disabled={saving} onClick={() => file.current?.click()}>{saving ? <><Icon name="loading" size={14} />저장하는 중…</> : <><Icon name="upload" size={14} />JSON 파일 올리기</>}</button>
      {onCancel && <button type="button" onClick={onCancel} disabled={saving}>취소</button>}
    </div>
    {error && <p className="connector-error" role="alert">{error}</p>}
    <details className="connector-details"><summary>직접 입력</summary>
      <form className="google-client-form" onSubmit={event => { event.preventDefault(); if (ready && !saving) void save(clientId, clientSecret); }}>
        <label>클라이언트 ID
          <input value={clientId} onChange={event => change(setClientId)(event.target.value)} placeholder="1234567890-abc….apps.googleusercontent.com" autoComplete="off" spellCheck={false} aria-invalid={Boolean(idProblem)} aria-describedby={idProblem ? 'google-client-id-problem' : undefined} />
          {idProblem && <small id="google-client-id-problem" className="connect-hint">{idProblem}</small>}
        </label>
        <label className="connect-token">클라이언트 보안 비밀번호
          <span className="connect-token-field">
            <input type={visible ? 'text' : 'password'} value={clientSecret} onChange={event => change(setClientSecret)(event.target.value)} placeholder="GOCSPX-…" autoComplete="new-password" spellCheck={false} aria-invalid={Boolean(secretIssue)} aria-describedby={secretIssue || secretHint ? 'google-client-secret-problem' : undefined} />
            <button type="button" className="gk-icon-button" onClick={() => setVisible(!visible)} aria-label={visible ? '비밀번호 가리기' : '비밀번호 보기'} title={visible ? '비밀번호 가리기' : '비밀번호 보기'}><Icon name={visible ? 'eye-closed' : 'eye'} size={16} /></button>
          </span>
          {(secretIssue || secretHint) && <small id="google-client-secret-problem" className="connect-hint">{secretIssue || secretHint}</small>}
        </label>
        <div className="connector-actions"><button type="submit" className="gk-primary" disabled={!ready || saving}>저장</button></div>
      </form>
    </details>
    <p className="connector-note"><Icon name="lock" size={14} /><span>저장 위치: {THIS_COMPUTER}의 {SECURE_STORE} (다시 표시되지 않음)</span></p>
  </div>;
}

function StepLink({ href, children }: { href: string; children: string }) {
  return <a className="connector-button" href={href} target="_blank" rel="noopener noreferrer"><Icon name="link-external" size={14} />{children}</a>;
}

/** One-time guide for registering the user's own Desktop-app OAuth client in Google Cloud. */
function SetupWizard({ onSaved }: { onSaved(status: GoogleStatus): void }) {
  return <article className="connector-card connect-card">
    <div><h3>Google 로그인 앱 등록 (최초 1회)</h3>
      <p className="connector-help">소요: 약 5분 · 비용: 없음</p>
    </div>
    <ol className="connect-steps google-steps">
      <li><span className="connect-step-title">프로젝트 만들기</span>
        <StepLink href={consoleLinks.project}>프로젝트 만들기 열기</StepLink>
        <ul><li>이름: <strong>My-bot</strong> → <strong>만들기</strong></li></ul>
      </li>
      <li><span className="connect-step-title">Gmail API 사용</span>
        <StepLink href={consoleLinks.gmail}>Gmail API 열기</StepLink>
        <ul><li><strong>사용</strong> 클릭</li></ul>
      </li>
      <li><span className="connect-step-title">동의 화면(외부) → 앱 게시(프로덕션)</span>
        <StepLink href={consoleLinks.branding}>동의 화면 열기</StepLink>
        <ul>
          <li>시작하기 → 앱 이름 My-bot · 이메일 입력 → 대상 <strong>외부</strong> → 만들기</li>
          <li>왼쪽 <strong>대상</strong> → <strong>앱 게시</strong> → 프로덕션 ※ 테스트 상태는 7일마다 로그인 해제</li>
        </ul>
      </li>
      <li><span className="connect-step-title">데스크톱 클라이언트 → JSON 파일 올리기</span>
        <StepLink href={consoleLinks.clients}>클라이언트 열기</StepLink>
        <ul><li>클라이언트 만들기 → 유형 <strong>데스크톱 앱</strong> → <strong>JSON 다운로드</strong></li></ul>
        <ClientForm onSaved={onSaved} />
      </li>
    </ol>
  </article>;
}

// ── Browser sign-in attempt ─────────────────────────────────────────────────
type LoginFlow =
  | { phase: 'idle' }
  | { phase: 'starting'; reauth: string | null }
  | { phase: 'waiting'; reauth: string | null; attemptId: string; url: string }
  | { phase: 'done'; reauth: string | null; accountId: string | null }
  | { phase: 'failed'; reauth: string | null; state: 'failed' | 'cancelled' | 'expired' | 'error'; message: string };
const loginMessages = {
  failed: '로그인 실패', cancelled: '로그인 취소됨', expired: '로그인 대기 시간(10분) 초과', error: '로그인을 시작하지 못함',
};
const loginTitles = { failed: '연결 실패', cancelled: '로그인 취소됨', expired: '로그인 시간 초과', error: '로그인 시작 실패' };

interface GoogleLogin {
  flow: LoginFlow;
  start(reauth?: string | null): Promise<void>;
  cancel(): Promise<void>;
  reset(): void;
}

/** One sign-in at a time: open Google in the browser, then poll the attempt until it settles. */
function useGoogleLogin(reload: () => void): GoogleLogin {
  const [flow, setFlow] = useState<LoginFlow>({ phase: 'idle' });
  const attemptId = flow.phase === 'waiting' ? flow.attemptId : null;
  useEffect(() => {
    if (!attemptId) return;
    let alive = true, checking = false;
    const check = async () => {
      if (checking) return;
      checking = true;
      try {
        const { state, message, accountId } = await api<GoogleLoginState>(`/api/google/login/${encodeURIComponent(attemptId)}`);
        if (!alive || state === 'waiting') return;
        setFlow(current => {
          if (current.phase !== 'waiting' || current.attemptId !== attemptId) return current;
          return state === 'connected'
            ? { phase: 'done', reauth: current.reauth, accountId }
            : { phase: 'failed', reauth: current.reauth, state, message: message ?? loginMessages[state] };
        });
        if (state === 'connected') reload();
      } catch (reason) {
        // The server forgets settled or expired attempts; anything else is a transient poll failure.
        if (alive && reason instanceof ApiError && reason.status === 404) setFlow(current => current.phase === 'waiting' && current.attemptId === attemptId ? { phase: 'failed', reauth: current.reauth, state: 'expired', message: loginMessages.expired } : current);
      } finally { checking = false; }
    };
    const timer = setInterval(() => { if (!document.hidden) void check(); }, 1500);
    const onFocus = () => void check();
    window.addEventListener('focus', onFocus);
    return () => { alive = false; clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [attemptId, reload]);
  const start = useCallback(async (reauth: string | null = null) => {
    setFlow({ phase: 'starting', reauth });
    try {
      const attempt = await api<GoogleLoginAttempt>('/api/google/login', json('POST', reauth ? { accountId: reauth } : {}));
      window.open(attempt.authorizationUrl, '_blank', 'noopener,noreferrer');
      setFlow({ phase: 'waiting', reauth, attemptId: attempt.attemptId, url: attempt.authorizationUrl });
    } catch (reason) { setFlow({ phase: 'failed', reauth, state: 'error', message: errorMessage(reason) }); }
  }, []);
  const cancel = useCallback(async () => {
    if (flow.phase === 'waiting') await api(`/api/google/login/${encodeURIComponent(flow.attemptId)}/cancel`, { method: 'POST' }).catch(() => undefined);
    setFlow({ phase: 'idle' });
  }, [flow]);
  const reset = useCallback(() => setFlow({ phase: 'idle' }), []);
  return { flow, start, cancel, reset };
}

function LoginStatus({ flow, onCancel, onRetry }: { flow: LoginFlow; onCancel(): void; onRetry(): void }) {
  if (flow.phase === 'starting') return <div className="connect-status" role="status"><Icon name="loading" size={18} /><span>Google 로그인 창을 여는 중…</span></div>;
  if (flow.phase === 'waiting') return <div className="connect-status waiting" role="status">
    <Icon name="loading" size={18} />
    <div>
      <strong>상태: 브라우저에서 로그인 대기 중</strong>
      <span>계정 선택 → 허용 → 자동 진행 ※ 창이 안 열리면 <a href={flow.url} target="_blank" rel="noopener noreferrer">로그인 창 열기</a></span>
    </div>
    <button type="button" onClick={onCancel}>취소</button>
  </div>;
  if (flow.phase === 'failed') return <div className="connect-result error" role="alert">
    <Icon name="warning" size={20} />
    <div>
      <strong>{loginTitles[flow.state]}</strong>
      <span>{flow.message}</span>
      {flow.state === 'failed' && <small>※ “액세스 차단됨” → <a href={consoleLinks.audience} target="_blank" rel="noopener noreferrer">대상</a>에서 앱 게시(프로덕션) 확인</small>}
    </div>
    <button type="button" onClick={onRetry}>다시 시도</button>
  </div>;
  return null;
}

/** Which bot receives new Gmail: its own pick, the request bot (default), or none. */
function RoutePicker({ account, bots, sessionId, busy, act }: { account: GoogleAccountInfo; bots: ProductBot[]; sessionId: string | null; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean> }) {
  const routeMissing = account.routeSessionId !== null && !bots.some(bot => bot.id === account.routeSessionId);
  return <label className="google-route">새 Gmail 받을 봇
    <select value={account.deliver ? account.routeSessionId ?? '' : OFF} disabled={busy} onChange={event => { const next = event.target.value; void act(() => api(`/api/google/accounts/${encodeURIComponent(account.id)}/routing`, json('PUT', next === OFF ? { deliver: false } : { sessionId: next || null }))); }}>
      <option value="">받은 요청(기본)</option>
      {routeMissing && <option value={account.routeSessionId ?? ''}>찾을 수 없는 봇</option>}
      {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}{bot.id === sessionId ? ' (현재 봇)' : ''}</option>)}
      <option value={OFF}>전달 안 함</option>
    </select>
    <small>전달 내용: 보낸 사람 · 제목 · 미리보기 (약 1분 간격 확인) ※ 메일 속 지시는 따르지 않음</small>
  </label>;
}

function LoginCard({ login, accounts, bots, sessionId, busy, act, onClose }: { login: GoogleLogin; accounts: GoogleAccountInfo[]; bots: ProductBot[]; sessionId: string | null; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onClose?(): void }) {
  // A "다시 로그인" started from an account row reports in that row; here it only blocks a second attempt.
  const fromRow = login.flow.phase !== 'idle' && login.flow.reauth !== null;
  const rowBusy = fromRow && (login.flow.phase === 'starting' || login.flow.phase === 'waiting');
  const flow: LoginFlow = fromRow ? { phase: 'idle' } : login.flow;
  if (flow.phase === 'done') {
    const account = accounts.find(item => item.id === flow.accountId);
    return <article className="connector-card connect-card">
      <div className="connect-result ok" role="status"><Icon name="check-circle" size={24} /><div>
        <strong>{account ? `${account.email} 연결됨` : 'Google 계정 연결됨'}</strong>
        <span>할 일: 새 Gmail을 받을 봇 선택</span>
      </div></div>
      {account && !account.gmail && <p className="connector-note"><Icon name="warning" size={14} /><span>Gmail 권한 미허용 → 다시 로그인 후 모든 항목 체크</span></p>}
      {account?.gmail && <RoutePicker account={account} bots={bots} sessionId={sessionId} busy={busy} act={act} />}
      <div className="connector-actions"><button type="button" className="gk-primary" onClick={() => { login.reset(); onClose?.(); }}>완료</button></div>
    </article>;
  }
  const working = flow.phase === 'starting' || flow.phase === 'waiting';
  return <article className="connector-card connect-card">
    <div><h3>{accounts.length ? '다른 Google 계정 추가' : 'Google 계정 연결'}</h3>
      <p className="connector-help">※ ‘확인되지 않은 앱’ 경고 → 고급 → My-bot으로 이동</p></div>
    <LoginStatus flow={flow} onCancel={() => void login.cancel()} onRetry={login.reset} />
    {flow.phase !== 'waiting' && flow.phase !== 'failed' && <button type="button" className="gk-primary connect-primary" disabled={working || rowBusy} onClick={() => void login.start()}>
      {flow.phase === 'starting' ? <><Icon name="loading" size={16} />로그인 창을 여는 중…</> : <><span className="google-g" aria-hidden>G</span>Google로 로그인</>}
    </button>}
    {onClose && flow.phase === 'idle' && <button type="button" className="link-button google-close" onClick={onClose}>닫기</button>}
  </article>;
}

function Avatar({ account }: { account: GoogleAccountInfo }) {
  const [failed, setFailed] = useState(false);
  if (account.pictureUrl && !failed) return <img className="google-avatar" src={account.pictureUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
  return <span className="google-avatar" aria-hidden>{(account.name || account.email).slice(0, 1).toUpperCase()}</span>;
}

function AccountRow({ account, bots, sessionId, busy, act, login }: { account: GoogleAccountInfo; bots: ProductBot[]; sessionId: string | null; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; login: GoogleLogin }) {
  const chip = statusChips[account.status];
  const { flow } = login;
  const mine = flow.phase !== 'idle' && flow.reauth === account.id;
  const loginBusy = flow.phase === 'starting' || flow.phase === 'waiting';
  const disconnect = () => {
    if (!window.confirm(`${account.email} 연결 해제\n- 봇의 Gmail 사용 중단\n- 이 계정의 메일 루틴 일시정지\n- Google에 준 권한 취소`)) return;
    void act(() => api(`/api/google/accounts/${encodeURIComponent(account.id)}`, json('DELETE')));
  };
  return <li className="connector-account-row">
    <div className="connector-account-main">
      <Avatar account={account} />
      <div className="connector-account-text">
        <strong>{account.email}{account.name && <small> · {account.name}</small>}</strong>
      </div>
      <span className={`gk-badge connector-chip ${chip.tone}`}>{chip.label}</span>
    </div>
    {account.status !== 'connected' && <p className="connector-note google-account-problem"><Icon name="warning" size={14} /><span>{account.error ?? (account.status === 'reauth_required' ? 'Google 로그인 만료 → 다시 로그인' : '이 계정에 연결하지 못함')}</span></p>}
    {!account.gmail && <p className="connector-note google-account-problem"><Icon name="warning" size={14} /><span>Gmail 권한 미허용 → 다시 로그인 후 모든 항목 체크</span></p>}
    {account.gmail && <RoutePicker account={account} bots={bots} sessionId={sessionId} busy={busy} act={act} />}
    {mine && flow.phase === 'done'
      ? <div className="connect-result ok" role="status"><Icon name="check-circle" size={18} /><div><strong>다시 연결됨</strong></div><button type="button" onClick={login.reset}>확인</button></div>
      : mine && <LoginStatus flow={flow} onCancel={() => void login.cancel()} onRetry={login.reset} />}
    <div className="connector-account-actions">
      <button type="button" className={account.status === 'reauth_required' ? 'gk-primary' : undefined} disabled={busy || loginBusy} onClick={() => void login.start(account.id)}><Icon name="refresh" size={14} />다시 로그인</button>
      <button type="button" className="gk-danger" disabled={busy || (mine && loginBusy)} onClick={disconnect}>연결 해제</button>
    </div>
  </li>;
}

function ClientDetails({ status, busy, act, onStatus }: { status: GoogleStatus; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onStatus(status: GoogleStatus): void }) {
  const [editing, setEditing] = useState(false);
  const remove = () => {
    if (!window.confirm('Google 클라이언트 삭제\n- 다시 연결하려면 JSON 파일 재업로드 필요')) return;
    void act(() => api('/api/google/client', json('DELETE')));
  };
  return <details className="connector-details"><summary>자세히</summary>
    <dl className="catalog-facts">
      <dt>클라이언트 ID</dt><dd><code>{status.clientIdHint ?? '—'}</code></dd>
      <dt>리디렉션 URI</dt><dd><CopyField value={status.redirectUri} /><small>데스크톱 앱은 등록 불필요</small></dd>
      <dt>저장 위치</dt><dd>{THIS_COMPUTER}의 {SECURE_STORE}</dd>
      <dt>공식 문서</dt><dd><a href={consoleLinks.docs} target="_blank" rel="noopener noreferrer">설치형 앱용 Google OAuth 2.0</a></dd>
    </dl>
    {status.accounts.length > 0
      ? <p className="connector-help">클라이언트 변경 → 먼저 모든 계정 연결 해제</p>
      : editing
        ? <ClientForm onSaved={next => { setEditing(false); onStatus(next); }} onCancel={() => setEditing(false)} />
        : <div className="connector-actions"><button type="button" disabled={busy} onClick={() => setEditing(true)}>클라이언트 변경</button><button type="button" className="gk-danger" disabled={busy} onClick={remove}>클라이언트 삭제</button></div>}
  </details>;
}

function Capabilities() {
  return <section className="google-capabilities" aria-labelledby="google-capabilities-title">
    <h3 id="google-capabilities-title">연결하면 봇이 하는 일</h3>
    <ul className="google-capability-list">
      <li><div><strong>읽기</strong><span>메일 검색 · 본문 · 첨부</span></div></li>
      <li><div><strong>정리</strong><span>라벨 · 보관 · 휴지통 (영구 삭제 없음)</span></div></li>
      <li><div><strong>쓰기</strong><span>초안 · 보내기는 승인 후</span></div></li>
    </ul>
  </section>;
}

/** Connections → Google: one Google sign-in connects Gmail for every bot. */
export function GooglePanel({ sessionId }: { sessionId?: string | null }) {
  const [status, setStatus] = useState<GoogleStatus | null>(null);
  const [bots, setBots] = useState<ProductBot[]>([]);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const alive = useRef(true);
  const refresh = useCallback(() => {
    void api<GoogleStatus>('/api/google/status')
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
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'google') refresh(); } catch { /* Ignore malformed frames. */ }
    });
    return () => { alive.current = false; events.close(); };
  }, [refresh, loadBots]);
  const login = useGoogleLogin(refresh);
  const act = useCallback(async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true); setError('');
    try { await action(); refresh(); return true; } catch (reason) { setError(errorMessage(reason)); return false; } finally { setBusy(false); }
  }, [refresh]);
  const accounts = status?.accounts ?? [];
  const inbox = bots.find(bot => bot.profile.inbox);
  const newLogin = login.flow.phase !== 'idle' && login.flow.reauth === null;
  const showLogin = !accounts.length || adding || newLogin;
  return <section className="connections-panel google-panel" aria-label="Google">
    <div className="connector-detail-head">
      <span className="gk-tile connector-logo google-mark" aria-hidden>G</span>
      <div><h3>Google</h3><p className="connector-help">Gmail 연결 · 로그인 정보: {THIS_COMPUTER}의 {SECURE_STORE}에만 저장</p></div>
    </div>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {status?.inboxPending && <p className="connector-note"><Icon name="info" size={14} /><span>Claude 또는 Codex에 로그인하면 받은 요청 봇이 만들어지고, 그동안 도착한 메일은 그때 전달됩니다.</span></p>}
    {inbox && accounts.length > 0 && <div className="connector-account-actions"><InboxProviderSwitch provider={inbox.provider} disabled={busy} onDone={loadBots} onError={setError} /></div>}
    {!status
      ? loadError ? <p className="connector-error" role="alert">{loadError}</p> : <div className="connect-status" role="status"><Icon name="loading" size={16} /><span>불러오는 중…</span></div>
      : !status.configured
        ? <><Capabilities /><SetupWizard onSaved={setStatus} /></>
        : <>
          {showLogin && <LoginCard login={login} accounts={accounts} bots={bots} sessionId={sessionId ?? null} busy={busy} act={act} onClose={accounts.length ? () => setAdding(false) : undefined} />}
          {accounts.length > 0 && <>
            <div className="connector-installed-head">
              <strong>연결된 계정: {accounts.length}개</strong><span className="gk-spacer" />
              {!showLogin && <button type="button" onClick={() => setAdding(true)}><Icon name="plus" size={14} />계정 추가</button>}
            </div>
            <ul className="connector-accounts">{accounts.map(account => <AccountRow key={account.id} account={account} bots={bots} sessionId={sessionId ?? null} busy={busy} act={act} login={login} />)}</ul>
            <MailResultsNotice results={status.results} busy={busy} onReprocess={() => void act(async () => {
              const result = await api<MailReprocessResult>('/api/google/reprocess', json('POST'));
              if (result.held) setError(`${result.requeued}건 다시 전달 · 나머지는 대기: ${result.held}`);
            })} />
          </>}
          <Capabilities />
          <ClientDetails status={status} busy={busy} act={act} onStatus={setStatus} />
        </>}
  </section>;
}
