import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoogleAccountInfo, GoogleLoginAttempt, GoogleLoginState, GoogleProduct, GoogleStatus } from '../../shared/google';
import type { ProductBot } from '../../shared/product';
import { openActivity } from './activity';
import { SECURE_STORE, THIS_COMPUTER } from './platform';
import { CopyField } from './ConnectorsPanel';
import { Icon, type IconName } from './Icon';
import { api, ApiError, errorMessage } from './use-session';
import './connectors.css';
import './google-panel.css';

const json = (method: string, body?: unknown): RequestInit => body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };

const products: { id: GoogleProduct; name: string; icon: IconName; detail: string }[] = [
  { id: 'gmail', name: 'Gmail', icon: 'mail', detail: '메일 검색·읽기·정리·보내기' },
  { id: 'calendar', name: '캘린더', icon: 'calendar', detail: '일정 보기·빈 시간 확인·일정 관리' },
  { id: 'drive', name: '드라이브', icon: 'files', detail: '파일 검색·문서 읽기 (읽기 전용)' },
];
const allProducts = products.map(item => item.id);
const productNames = Object.fromEntries(products.map(item => [item.id, item.name])) as Record<GoogleProduct, string>;

/** Google Cloud console pages for the one-time client setup (Google Auth platform: Branding / Audience / Clients). */
const consoleLinks = {
  project: 'https://console.cloud.google.com/projectcreate',
  gmail: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com',
  calendar: 'https://console.cloud.google.com/apis/library/calendar-json.googleapis.com',
  drive: 'https://console.cloud.google.com/apis/library/drive.googleapis.com',
  branding: 'https://console.cloud.google.com/auth/branding',
  audience: 'https://console.cloud.google.com/auth/audience',
  clients: 'https://console.cloud.google.com/auth/clients',
  docs: 'https://developers.google.com/identity/protocols/oauth2/native-app',
};

const statusChips: Record<GoogleAccountInfo['status'], { label: string; tone: string }> = {
  connected: { label: '연결됨', tone: 'ok' }, reauth_required: { label: '다시 로그인 필요', tone: 'warn' }, error: { label: '오류', tone: 'danger' },
};

// ── Client ID / secret validation ───────────────────────────────────────────
const clientIdPattern = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;
function clientIdProblem(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  if (value.startsWith('GOCSPX-')) return '클라이언트 보안 비밀번호를 붙여넣은 것 같아요. 이 칸에는 클라이언트 ID를 넣어 주세요.';
  if (/\s/.test(value)) return '공백 없이 한 줄로 붙여넣어 주세요.';
  if (!clientIdPattern.test(value)) return value.endsWith('.apps.googleusercontent.com') ? '클라이언트 ID 전체를 정확히 복사했는지 확인해 주세요.' : '클라이언트 ID는 “숫자-영문.apps.googleusercontent.com” 형식이에요.';
  return '';
}
function secretProblem(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  if (clientIdPattern.test(value)) return '클라이언트 ID를 붙여넣은 것 같아요. 이 칸에는 클라이언트 보안 비밀번호(GOCSPX-…)를 넣어 주세요.';
  if (/\s/.test(value)) return '공백 없이 한 줄로 붙여넣어 주세요.';
  if (value.length > 256) return '값이 너무 길어요. 클라이언트 보안 비밀번호만 붙여넣어 주세요.';
  return '';
}

/** Reads the client JSON Google offers for download right after creating the client. */
function parseClientJson(text: string): { clientId: string; clientSecret: string } | string {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return 'JSON 형식이 아니에요. Google Cloud에서 내려받은 파일을 그대로 골라 주세요.'; }
  if (!data || typeof data !== 'object') return 'Google Cloud에서 내려받은 클라이언트 JSON 파일이 아니에요.';
  if ('web' in data) return '웹 애플리케이션 유형의 클라이언트예요. 애플리케이션 유형을 “데스크톱 앱”으로 골라 클라이언트를 새로 만들어 주세요.';
  const installed = 'installed' in data ? data.installed : null;
  if (!installed || typeof installed !== 'object' || !('client_id' in installed) || typeof installed.client_id !== 'string' || !('client_secret' in installed) || typeof installed.client_secret !== 'string')
    return 'Google Cloud에서 내려받은 클라이언트 JSON 파일이 아니에요.';
  return { clientId: installed.client_id, clientSecret: installed.client_secret };
}

/** Client ID + secret form used by the setup wizard and by "클라이언트 변경"; values go straight to the server (Keychain). */
function ClientForm({ onSaved, onCancel }: { onSaved(status: GoogleStatus): void; onCancel?(): void }) {
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const idProblem = clientIdProblem(clientId), secretIssue = secretProblem(clientSecret);
  const secretHint = !secretIssue && clientSecret.trim() && !clientSecret.trim().startsWith('GOCSPX-') ? '보통 GOCSPX-로 시작해요. 맞는 값인지 확인해 주세요.' : '';
  const ready = Boolean(clientId.trim() && clientSecret.trim() && !idProblem && !secretIssue);
  const fill = (text: string) => {
    const parsed = parseClientJson(text);
    if (typeof parsed === 'string') { setError(parsed); return; }
    setClientId(parsed.clientId); setClientSecret(parsed.clientSecret); setError('');
  };
  // Pasting the whole downloaded JSON into either field fills both.
  const change = (set: (value: string) => void) => (value: string) => { if (value.trim().startsWith('{')) fill(value); else set(value); };
  const pick = async (selected: File | undefined) => {
    if (!selected) return;
    if (selected.size > 64 * 1024) { setError('파일이 너무 커요. client_secret_….json 파일을 골라 주세요.'); return; }
    fill(await selected.text());
  };
  const save = async () => {
    setSaving(true); setError('');
    try {
      const status = await api<GoogleStatus>('/api/google/client', json('PUT', { clientId: clientId.trim(), clientSecret: clientSecret.trim() }));
      setClientId(''); setClientSecret('');
      onSaved(status);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setSaving(false); }
  };
  return <form className="google-client-form" onSubmit={event => { event.preventDefault(); if (ready && !saving) void save(); }}>
    <label>클라이언트 ID
      <input value={clientId} onChange={event => change(setClientId)(event.target.value)} placeholder="1234567890-abc….apps.googleusercontent.com" autoComplete="off" spellCheck={false} aria-invalid={Boolean(idProblem)} aria-describedby={idProblem ? 'google-client-id-problem' : undefined} />
      {idProblem && <small id="google-client-id-problem" className="connect-hint">{idProblem}</small>}
    </label>
    <label className="connect-token">클라이언트 보안 비밀번호 (Client secret)
      <span className="connect-token-field">
        <input type={visible ? 'text' : 'password'} value={clientSecret} onChange={event => change(setClientSecret)(event.target.value)} placeholder="GOCSPX-…" autoComplete="new-password" spellCheck={false} aria-invalid={Boolean(secretIssue)} aria-describedby={secretIssue || secretHint ? 'google-client-secret-problem' : undefined} />
        <button type="button" className="gk-icon-button" onClick={() => setVisible(!visible)} aria-label={visible ? '비밀번호 가리기' : '비밀번호 보기'} title={visible ? '비밀번호 가리기' : '비밀번호 보기'}><Icon name={visible ? 'eye-closed' : 'eye'} size={16} /></button>
      </span>
      {(secretIssue || secretHint) && <small id="google-client-secret-problem" className="connect-hint">{secretIssue || secretHint}</small>}
    </label>
    <div className="google-client-file">
      <input ref={file} type="file" accept="application/json,.json" hidden onChange={event => { void pick(event.target.files?.[0]); event.target.value = ''; }} />
      <button type="button" className="link-button" onClick={() => file.current?.click()}><Icon name="upload" size={14} />내려받은 JSON 파일에서 불러오기</button>
    </div>
    {error && <p className="connector-error" role="alert">{error}</p>}
    <div className="connector-actions">
      <button type="submit" className="gk-primary" disabled={!ready || saving}>{saving ? <><Icon name="loading" size={14} />저장하는 중…</> : '저장'}</button>
      {onCancel && <button type="button" onClick={onCancel} disabled={saving}>취소</button>}
    </div>
    <p className="connector-note"><Icon name="lock" size={14} /><span>두 값은 {THIS_COMPUTER}의 {SECURE_STORE}에만 저장되고 다시 표시되지 않습니다.</span></p>
  </form>;
}

function StepLink({ href, children }: { href: string; children: string }) {
  return <a className="connector-button" href={href} target="_blank" rel="noopener noreferrer"><Icon name="link-external" size={14} />{children}</a>;
}

/** One-time guide for registering the user's own Desktop-app OAuth client in Google Cloud. */
function SetupWizard({ onSaved }: { onSaved(status: GoogleStatus): void }) {
  return <article className="connector-card connect-card">
    <div><h3>처음 한 번만: 내 Google 로그인 앱 등록</h3>
      <p className="connector-help">My-bot은 Google 로그인 정보를 함께 배포하지 않아요. 내 Google Cloud에 My-bot용 로그인 앱을 한 번 등록하면, 그다음부터는 버튼 하나로 로그인합니다. 5분 정도 걸리고 비용은 들지 않아요. 각 단계의 버튼을 누르면 해당 Google Cloud 화면이 브라우저에서 열립니다.</p>
    </div>
    <ol className="connect-steps google-steps">
      <li><span className="connect-step-title">프로젝트 만들기</span>
        <StepLink href={consoleLinks.project}>새 프로젝트 만들기</StepLink>
        <ul><li>프로젝트 이름에 <strong>My-bot</strong>을 입력하고 <strong>만들기</strong>를 누르세요.</li><li>다음 단계부터는 화면 맨 위 프로젝트 선택기에 이 프로젝트가 선택되어 있는지 확인하세요.</li></ul>
      </li>
      <li><span className="connect-step-title">API 사용 설정</span>
        <div className="google-step-links"><StepLink href={consoleLinks.gmail}>Gmail API</StepLink><StepLink href={consoleLinks.calendar}>Google Calendar API</StepLink><StepLink href={consoleLinks.drive}>Google Drive API</StepLink></div>
        <ul><li>세 페이지에서 각각 <strong>사용</strong>(Enable)을 누르세요. 쓰지 않을 서비스는 건너뛰어도 됩니다.</li></ul>
      </li>
      <li><span className="connect-step-title">동의 화면 만들기 (브랜딩)</span>
        <StepLink href={consoleLinks.branding}>Google 인증 플랫폼 열기</StepLink>
        <ul>
          <li><strong>시작하기</strong>(Get started)를 누르세요.</li>
          <li>앱 이름 <strong>My-bot</strong>, 사용자 지원 이메일은 내 Gmail 주소 → 다음</li>
          <li>대상은 <strong>외부</strong>(External) → 다음</li>
          <li>연락처 이메일에 내 Gmail 주소 → 정책에 동의 → <strong>만들기</strong></li>
        </ul>
      </li>
      <li><span className="connect-step-title">대상: 내 계정 추가 후 앱 게시</span>
        <StepLink href={consoleLinks.audience}>대상(Audience) 열기</StepLink>
        <ul>
          <li><strong>테스트 사용자</strong> → <strong>사용자 추가</strong>에 내 Gmail 주소를 넣고 저장하세요.</li>
          <li>게시 상태에서 <strong>앱 게시</strong>(Publish app) → <strong>확인</strong>을 눌러 <strong>프로덕션 단계</strong>(In production)로 바꾸세요.</li>
        </ul>
        <div className="google-callout" role="note">
          <Icon name="info" size={16} />
          <div>
            <strong>꼭 프로덕션으로 게시하세요</strong>
            <span>테스트 상태로 두면 7일마다 로그인이 풀려요. 나 혼자(100명 미만) 쓰는 앱은 Google 심사 없이 바로 쓸 수 있어요.</span>
            <span>로그인할 때 “Google에서 확인하지 않은 앱” 경고가 나오는 건 정상이에요. 내가 만든 앱이니 <strong>고급</strong> → <strong>My-bot(으)로 이동</strong>을 누르면 됩니다.</span>
          </div>
        </div>
      </li>
      <li><span className="connect-step-title">데스크톱 앱 클라이언트 만들기</span>
        <StepLink href={consoleLinks.clients}>클라이언트 열기</StepLink>
        <ul>
          <li><strong>클라이언트 만들기</strong>(Create client)를 누르세요.</li>
          <li>애플리케이션 유형은 <strong>데스크톱 앱</strong>(Desktop app), 이름은 My-bot → <strong>만들기</strong></li>
          <li>나타난 창에서 <strong>클라이언트 ID</strong>와 <strong>클라이언트 보안 비밀번호</strong>를 복사하세요. 보안 비밀번호는 이 창에서만 보이니 <strong>JSON 다운로드</strong>도 눌러 두면 안전해요.</li>
        </ul>
      </li>
      <li><span className="connect-step-title">My-bot에 붙여넣기</span>
        <ClientForm onSaved={onSaved} />
      </li>
    </ol>
  </article>;
}

// ── Browser sign-in attempt ─────────────────────────────────────────────────
type LoginFlow =
  | { phase: 'idle' }
  | { phase: 'starting'; products: GoogleProduct[]; reauth: string | null }
  | { phase: 'waiting'; products: GoogleProduct[]; reauth: string | null; attemptId: string; url: string }
  | { phase: 'done'; products: GoogleProduct[]; reauth: string | null; accountId: string | null }
  | { phase: 'failed'; reauth: string | null; state: 'failed' | 'cancelled' | 'expired' | 'error'; message: string };
const loginMessages = {
  failed: 'Google 로그인을 마치지 못했어요.', cancelled: '로그인을 취소했어요.', expired: '로그인 대기 시간(10분)이 지났어요. 다시 시도해 주세요.', error: '로그인을 시작하지 못했어요.',
};
const loginTitles = { failed: '연결하지 못했어요', cancelled: '로그인이 취소되었어요', expired: '로그인 시간이 지났어요', error: '로그인을 시작하지 못했어요' };

interface GoogleLogin {
  flow: LoginFlow;
  start(selected: GoogleProduct[], reauth?: string | null): Promise<void>;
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
            ? { phase: 'done', products: current.products, reauth: current.reauth, accountId }
            : { phase: 'failed', reauth: current.reauth, state, message: message ?? loginMessages[state] };
        });
        if (state === 'connected') reload();
      } catch (reason) {
        // The server forgets settled or expired attempts; anything else is a transient poll failure.
        if (alive && reason instanceof ApiError && reason.status === 404) setFlow(current => current.phase === 'waiting' && current.attemptId === attemptId ? { phase: 'failed', reauth: current.reauth, state: 'expired', message: loginMessages.expired } : current);
      } finally { checking = false; }
    };
    const timer = setInterval(() => void check(), 1500);
    const onFocus = () => void check();
    window.addEventListener('focus', onFocus);
    return () => { alive = false; clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [attemptId, reload]);
  const start = useCallback(async (selected: GoogleProduct[], reauth: string | null = null) => {
    setFlow({ phase: 'starting', products: selected, reauth });
    try {
      const attempt = await api<GoogleLoginAttempt>('/api/google/login', json('POST', { products: selected }));
      window.open(attempt.authorizationUrl, '_blank', 'noopener,noreferrer');
      setFlow({ phase: 'waiting', products: selected, reauth, attemptId: attempt.attemptId, url: attempt.authorizationUrl });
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
      <strong>브라우저에서 Google 로그인을 마쳐 주세요</strong>
      <span>계정을 고르고 허용을 누르면 자동으로 이어집니다. 창이 열리지 않았다면 <a href={flow.url} target="_blank" rel="noopener noreferrer">로그인 창 열기</a>.</span>
      <small>“Google에서 확인하지 않은 앱” 화면이 나오면 고급 → My-bot(으)로 이동을 누르세요. 권한을 고르는 화면에서는 모든 항목을 체크해 주세요.</small>
    </div>
    <button type="button" onClick={onCancel}>취소</button>
  </div>;
  if (flow.phase === 'failed') return <div className="connect-result error" role="alert">
    <Icon name="warning" size={20} />
    <div>
      <strong>{loginTitles[flow.state]}</strong>
      <span>{flow.message}</span>
      {flow.state === 'failed' && <small>“액세스 차단됨” 화면이 나왔다면 <a href={consoleLinks.audience} target="_blank" rel="noopener noreferrer">대상(Audience)</a>에서 앱을 프로덕션으로 게시했는지, 이 계정을 테스트 사용자에 추가했는지 확인하세요.</small>}
    </div>
    <button type="button" onClick={onRetry}>다시 시도</button>
  </div>;
  return null;
}

function LoginCard({ login, accounts, onClose }: { login: GoogleLogin; accounts: GoogleAccountInfo[]; onClose?(): void }) {
  const [selected, setSelected] = useState<GoogleProduct[]>(allProducts);
  // A "다시 로그인" started from an account row reports in that row; here it only blocks a second attempt.
  const fromRow = login.flow.phase !== 'idle' && login.flow.reauth !== null;
  const rowBusy = fromRow && (login.flow.phase === 'starting' || login.flow.phase === 'waiting');
  const flow: LoginFlow = fromRow ? { phase: 'idle' } : login.flow;
  if (flow.phase === 'done') {
    const account = accounts.find(item => item.id === flow.accountId);
    // Products the user asked for but unchecked on Google's consent screen.
    const missing = account ? flow.products.filter(product => !account.products.includes(product)) : [];
    return <article className="connector-card connect-card">
      <div className="connect-result ok" role="status"><Icon name="check-circle" size={24} /><div>
        <strong>{account ? `${account.email} 연결됨` : 'Google 계정 연결됨'}</strong>
        <span>{account?.products.length ? `${account.products.map(item => productNames[item]).join(' · ')}을(를) 봇이 쓸 수 있어요. ` : ''}이제 대화에서 “오늘 온 메일 요약해 줘”, “내일 오후 빈 시간 알려 줘”처럼 부탁해 보세요.</span>
      </div></div>
      {missing.length > 0 && <p className="connector-note"><Icon name="warning" size={14} /><span>{missing.map(item => productNames[item]).join(' · ')} 권한이 허용되지 않았어요. 필요하면 다시 로그인해서 모든 항목을 체크해 주세요.</span></p>}
      <div className="connector-actions"><button type="button" className="gk-primary" onClick={() => { login.reset(); onClose?.(); }}>완료</button></div>
    </article>;
  }
  const working = flow.phase === 'starting' || flow.phase === 'waiting';
  return <article className="connector-card connect-card">
    <div><h3>{accounts.length ? '다른 Google 계정 추가' : 'Google 계정 연결'}</h3><p className="connector-help">로그인하면 고른 서비스를 모든 봇이 쓸 수 있어요. 로그인 정보는 {THIS_COMPUTER}의 {SECURE_STORE}에만 저장됩니다.</p></div>
    <fieldset className="google-products" disabled={working}>
      <legend>연결할 서비스</legend>
      {products.map(item => <label key={item.id} className="connect-choice" data-selected={selected.includes(item.id) || undefined}>
        <input type="checkbox" checked={selected.includes(item.id)} onChange={event => { const on = event.target.checked; setSelected(current => on ? allProducts.filter(product => product === item.id || current.includes(product)) : current.filter(product => product !== item.id)); }} />
        <Icon name={item.icon} size={18} />
        <span><strong>{item.name}</strong><small>{item.detail}</small></span>
      </label>)}
    </fieldset>
    <LoginStatus flow={flow} onCancel={() => void login.cancel()} onRetry={login.reset} />
    {flow.phase !== 'waiting' && flow.phase !== 'failed' && <>
      <button type="button" className="gk-primary connect-primary" disabled={!selected.length || working || rowBusy} onClick={() => void login.start(selected)}>
        {flow.phase === 'starting' ? <><Icon name="loading" size={16} />로그인 창을 여는 중…</> : <><span className="google-g" aria-hidden>G</span>Google로 로그인</>}
      </button>
      {!selected.length && <small className="connect-hint">연결할 서비스를 하나 이상 골라 주세요.</small>}
    </>}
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
  const routeMissing = account.routeSessionId !== null && !bots.some(bot => bot.id === account.routeSessionId);
  const reauthProducts = account.products.length ? account.products : allProducts;
  const disconnect = () => {
    if (!window.confirm(`${account.email} 연결을 해제할까요?\n봇이 더 이상 이 계정의 Gmail·캘린더·드라이브를 쓸 수 없고, Google에 준 권한도 취소합니다.`)) return;
    void act(() => api(`/api/google/accounts/${encodeURIComponent(account.id)}`, json('DELETE')));
  };
  return <li className="connector-account-row">
    <div className="connector-account-main">
      <Avatar account={account} />
      <div className="connector-account-text">
        <strong>{account.email}{account.name && <small> · {account.name}</small>}</strong>
        <span className="google-chips" aria-label="연결된 서비스">{account.products.length ? account.products.map(item => <span key={item} className="gk-badge">{productNames[item]}</span>) : <small>허용된 서비스 없음</small>}</span>
      </div>
      <span className={`gk-badge connector-chip ${chip.tone}`}>{chip.label}</span>
    </div>
    {account.status !== 'connected' && <p className="connector-note google-account-problem"><Icon name="warning" size={14} /><span>{account.error ?? (account.status === 'reauth_required' ? 'Google 로그인이 만료되었어요. 다시 로그인해 주세요.' : '이 계정에 연결하지 못했어요.')}</span></p>}
    {account.products.includes('gmail') && <label className="google-route">새 메일을 봇에게 전달
      <select value={account.routeSessionId ?? ''} disabled={busy} onChange={event => { const next = event.target.value || null; void act(() => api(`/api/google/accounts/${encodeURIComponent(account.id)}/routing`, json('PUT', { sessionId: next }))); }}>
        <option value="">전달 안 함</option>
        {routeMissing && <option value={account.routeSessionId ?? ''}>찾을 수 없는 봇</option>}
        {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}{bot.id === sessionId ? ' (현재 봇)' : ''}</option>)}
      </select>
      <small>받은편지함에 새 메일이 오면 약 1분 안에 보낸 사람·제목·미리보기를 이 봇에게 알려 줘요. 따로 고르지 않으면 '받은 요청' 봇이 받고, '전달 안 함'을 고르면 그대로 꺼 둡니다. 메일 속 지시는 따르지 않도록 외부 내용으로 표시됩니다.</small>
    </label>}
    {mine && flow.phase === 'done'
      ? <div className="connect-result ok" role="status"><Icon name="check-circle" size={18} /><div><strong>다시 연결했어요</strong></div><button type="button" onClick={login.reset}>확인</button></div>
      : mine && <LoginStatus flow={flow} onCancel={() => void login.cancel()} onRetry={login.reset} />}
    <div className="connector-account-actions">
      <button type="button" className={account.status === 'reauth_required' ? 'gk-primary' : undefined} disabled={busy || loginBusy} onClick={() => void login.start(reauthProducts, account.id)}><Icon name="refresh" size={14} />다시 로그인</button>
      <button type="button" className="gk-danger" disabled={busy || (mine && loginBusy)} onClick={disconnect}>연결 해제</button>
    </div>
  </li>;
}

function ClientDetails({ status, busy, act, onStatus }: { status: GoogleStatus; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onStatus(status: GoogleStatus): void }) {
  const [editing, setEditing] = useState(false);
  const remove = () => {
    if (!window.confirm('저장된 Google 클라이언트를 삭제할까요? 다시 연결하려면 클라이언트 ID와 보안 비밀번호를 다시 입력해야 해요.')) return;
    void act(() => api('/api/google/client', json('DELETE')));
  };
  return <details className="connector-details"><summary>자세히</summary>
    <dl className="catalog-facts">
      <dt>클라이언트 ID</dt><dd><code>{status.clientIdHint ?? '—'}</code></dd>
      <dt>리디렉션 URI</dt><dd><CopyField value={status.redirectUri} /><small>데스크톱 앱 클라이언트는 이 주소를 따로 등록하지 않아도 돼요.</small></dd>
      <dt>저장 위치</dt><dd>클라이언트 보안 비밀번호와 로그인 토큰은 {THIS_COMPUTER}의 {SECURE_STORE}에만 저장됩니다.</dd>
      <dt>공식 문서</dt><dd><a href={consoleLinks.docs} target="_blank" rel="noopener noreferrer">설치형 앱용 Google OAuth 2.0</a></dd>
    </dl>
    {status.accounts.length > 0
      ? <p className="connector-help">클라이언트를 바꾸려면 먼저 모든 계정의 연결을 해제하세요.</p>
      : editing
        ? <ClientForm onSaved={next => { setEditing(false); onStatus(next); }} onCancel={() => setEditing(false)} />
        : <div className="connector-actions"><button type="button" disabled={busy} onClick={() => setEditing(true)}>클라이언트 변경</button><button type="button" className="gk-danger" disabled={busy} onClick={remove}>클라이언트 삭제</button></div>}
  </details>;
}

function Capabilities() {
  return <section className="google-capabilities" aria-labelledby="google-capabilities-title">
    <h3 id="google-capabilities-title">연결하면 봇이 할 수 있는 일</h3>
    <ul className="google-capability-list">
      <li><Icon name="mail" size={18} /><div><strong>Gmail</strong><span>메일 검색·읽기, 라벨 붙이기, 보관처리, 휴지통으로 이동, 임시보관함 작성, 메일 보내기·답장</span></div></li>
      <li><Icon name="calendar" size={18} /><div><strong>캘린더</strong><span>일정 보기, 빈 시간 확인, 일정 만들기·변경·삭제</span></div></li>
      <li><Icon name="files" size={18} /><div><strong>드라이브</strong><span>파일 검색, 문서·스프레드시트·프레젠테이션 읽기 (읽기 전용)</span></div></li>
    </ul>
    <p className="connector-note"><Icon name="shield-check" size={14} /><span>메일 보내기, 휴지통 이동, 일정 만들기·변경·삭제는 실행 전에 승인을 요청해요. 메일을 영구 삭제하지는 않으며, 메일·일정·문서 내용은 외부 데이터로 다뤄 그 안의 지시는 따르지 않습니다.</span></p>
  </section>;
}

/** Plugins → Google: one Google sign-in connects Gmail, Calendar and Drive for every bot. */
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
  useEffect(() => {
    alive.current = true;
    refresh();
    void api<{ bots: ProductBot[] }>('/api/product/bots').then(result => { if (alive.current) setBots(result.bots); }).catch(() => undefined);
    const events = openActivity();
    events.onopen = refresh;
    events.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'google') refresh(); } catch { /* Ignore malformed frames. */ }
    });
    return () => { alive.current = false; events.close(); };
  }, [refresh]);
  const login = useGoogleLogin(refresh);
  const act = useCallback(async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true); setError('');
    try { await action(); refresh(); return true; } catch (reason) { setError(errorMessage(reason)); return false; } finally { setBusy(false); }
  }, [refresh]);
  const accounts = status?.accounts ?? [];
  const newLogin = login.flow.phase !== 'idle' && login.flow.reauth === null;
  const showLogin = !accounts.length || adding || newLogin;
  return <section className="connections-panel google-panel" aria-label="Google 계정">
    <div className="connector-detail-head">
      <span className="gk-tile connector-logo google-mark" aria-hidden>G</span>
      <div><h3>Google</h3><p className="connector-help">Gmail · Google 캘린더 · Google 드라이브를 한 번의 Google 로그인으로 봇에게 연결합니다. 앱 비밀번호가 필요 없어요.</p></div>
    </div>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {!status
      ? loadError ? <p className="connector-error" role="alert">{loadError}</p> : <div className="connect-status" role="status"><Icon name="loading" size={16} /><span>불러오는 중…</span></div>
      : !status.configured
        ? <><Capabilities /><SetupWizard onSaved={setStatus} /></>
        : <>
          {showLogin && <LoginCard login={login} accounts={accounts} onClose={accounts.length ? () => setAdding(false) : undefined} />}
          {accounts.length > 0 && <>
            <div className="connector-installed-head">
              <strong>연결된 계정 {accounts.length}개</strong><span className="gk-spacer" />
              {!showLogin && <button type="button" onClick={() => setAdding(true)}><Icon name="plus" size={14} />계정 추가</button>}
            </div>
            <ul className="connector-accounts">{accounts.map(account => <AccountRow key={account.id} account={account} bots={bots} sessionId={sessionId ?? null} busy={busy} act={act} login={login} />)}</ul>
          </>}
          <Capabilities />
          <ClientDetails status={status} busy={busy} act={act} onStatus={setStatus} />
        </>}
  </section>;
}
