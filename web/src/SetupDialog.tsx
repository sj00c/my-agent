import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, ExternalLink, KeyRound, LoaderCircle, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { openActivity } from './activity';
import { blockerSummary, environmentBlocker, type SetupStatus } from '../../shared/setup';
import type { Health, OAuthStatus, Provider } from '../../shared/types';
import { api, errorMessage } from './use-session';
import { useEscapeLayer } from './escapeStack';
import { ProviderIcon } from './Icons';
import type { Translate } from './shell-locale';

interface Props {
  health: Health | null; loading: boolean; error: string;
  /** The readiness checklist: the same judgment as the setup notice and the composer. */
  setup: SetupStatus | null;
  /** The account this was opened for (setup notice, composer): its row is highlighted and takes focus. */
  focus?: Provider;
  onRefresh: () => void; onReadiness: () => void; onClose: () => void; t: Translate;
}

const providers = ['claude', 'codex'] as const;
const isPending = (status: OAuthStatus) => status.state === 'starting' || status.state === 'waiting';

function loginUrl(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export default function SetupDialog({ health, setup, loading, error, focus, onRefresh, onReadiness, onClose, t }: Props) {
  const stateLabels: Record<OAuthStatus['state'], string> = {
    idle: t('로그인 필요', 'Sign in required'), starting: t('로그인 시작 중', 'Starting sign in'), waiting: t('사용자 승인 대기 중', 'Waiting for authorization'),
    connected: t('연결됨', 'Connected'), failed: t('로그인 실패', 'Sign in failed'), cancelled: t('로그인 취소됨', 'Sign in cancelled'),
  };
  const dialog = useRef<HTMLDialogElement>(null);
  const [statuses, setStatuses] = useState<OAuthStatus[]>([]);
  const statusRef = useRef<OAuthStatus[]>([]);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState('');
  const [actionErrors, setActionErrors] = useState<Partial<Record<Provider, string>>>({});
  const [codes, setCodes] = useState<Record<Provider, string>>({ claude: '', codex: '' });
  const [busy, setBusy] = useState<Provider | null>(null);
  /** Accounts whose sign-in finished while this dialog was open. */
  const [connectedNow, setConnectedNow] = useState<Provider[]>([]);
  const rows = useRef<Partial<Record<Provider, HTMLDivElement | null>>>({});
  const actionLock = useRef<Provider | null>(null);
  const statusController = useRef<AbortController | null>(null);
  const actionController = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;

  const applyStatuses = useCallback((next: OAuthStatus[]) => {
    const previous = statusRef.current;
    statusRef.current = next;
    setStatuses(next);
    const finished = next.filter(status => status.state === 'connected' && isPending(previous.find(item => item.provider === status.provider) ?? status)).map(status => status.provider);
    if (finished.length) setConnectedNow(current => [...new Set([...current, ...finished])]);
    setCodes(current => {
      const updated = { ...current };
      for (const status of next) {
        const old = previous.find(item => item.provider === status.provider);
        if (!isPending(status) || old?.attemptId !== status.attemptId) updated[status.provider] = '';
      }
      return updated;
    });
    if (next.some(status => {
      const old = previous.find(item => item.provider === status.provider);
      return !isPending(status) && status.state !== 'idle' && (old?.state !== status.state || old?.attemptId !== status.attemptId || old?.configured !== status.configured);
    })) refreshRef.current();
  }, []);

  const loadAuth = useCallback(async () => {
    if (actionLock.current || !mounted.current) return;
    statusController.current?.abort();
    const controller = new AbortController();
    statusController.current = controller;
    setAuthLoading(true);
    try {
      const result = await api<{ providers: OAuthStatus[] }>('/api/auth', { signal: controller.signal });
      if (controller.signal.aborted || !mounted.current) return;
      applyStatuses(result.providers);
      setAuthError('');
    } catch (cause) {
      if (!controller.signal.aborted && mounted.current) setAuthError(errorMessage(cause));
    } finally {
      if (!controller.signal.aborted && mounted.current) setAuthLoading(false);
    }
  }, [applyStatuses]);

  useEffect(() => {
    mounted.current = true;
    void loadAuth();
    return () => {
      mounted.current = false;
      statusController.current?.abort();
      actionController.current?.abort();
    };
  }, [loadAuth]);

  // The server announces every sign-in change (`auth`); the timer only covers events lost while the stream reconnects.
  useEffect(() => {
    const activity = openActivity();
    activity.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'auth') void loadAuth(); } catch { /* ignore malformed events */ }
    });
    return () => activity.close();
  }, [loadAuth]);
  const pending = statuses.some(isPending);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => { void loadAuth(); }, 5000);
    return () => window.clearInterval(timer);
  }, [pending, loadAuth]);

  // The button that had focus (cancel, open page) is gone once the sign-in connects; hand focus to the closing button.
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (connectedNow.length && !dialog.current?.contains(document.activeElement)) done.current?.focus();
  }, [connectedNow]);

  // Opened for one account: bring its row into view and put focus on its sign-in button, once its status is known.
  const focused = useRef(false);
  useEffect(() => {
    if (!focus || focused.current || !statuses.some(status => status.provider === focus)) return;
    focused.current = true;
    const row = rows.current[focus];
    row?.scrollIntoView({ block: 'nearest' });
    row?.querySelector<HTMLElement>('.auth-actions button:not(:disabled), .auth-actions a')?.focus();
  }, [focus, statuses]);

  const act = async (provider: Provider, action: 'login' | 'code' | 'cancel' | 'disconnect') => {
    if (actionLock.current) return;
    const status = statusRef.current.find(item => item.provider === provider);
    if (!status || (action === 'login' && (!status.canLogin || isPending(status)))) return;
    if ((action === 'code' || action === 'cancel') && (!status.attemptId || !isPending(status))) return;
    const code = action === 'code' ? codes[provider].trim() : '';
    if (action === 'code' && (!status.requiresCode || !code)) return;
    actionLock.current = provider;
    setBusy(provider);
    setCodes(current => ({ ...current, [provider]: '' }));
    setActionErrors(current => ({ ...current, [provider]: '' }));
    statusController.current?.abort();
    setAuthLoading(false);
    const controller = new AbortController();
    actionController.current = controller;
    let recover = false;
    try {
      const result = await api<OAuthStatus>(`/api/auth/${provider}/${action}`, {
        method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'code' ? { attemptId: status.attemptId, code } : action === 'cancel' ? { attemptId: status.attemptId } : {}),
      });
      if (controller.signal.aborted || !mounted.current) return;
      applyStatuses(statusRef.current.map(item => item.provider === provider ? result : item));
      if (action === 'disconnect') refreshRef.current();
    } catch (cause) {
      if (!controller.signal.aborted && mounted.current) {
        setActionErrors(current => ({ ...current, [provider]: errorMessage(cause) }));
        recover = true;
      }
    } finally {
      actionLock.current = null;
      if (mounted.current && !controller.signal.aborted) {
        setBusy(null);
        if (recover) void loadAuth();
      }
    }
  };

  const close = () => {
    setCodes({ claude: '', codex: '' });
    onClose();
  };
  useEscapeLayer(true, close, 'dialog');
  useEffect(() => {
    const element = dialog.current;
    const previousFocus = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);
  const environmentBlock = setup ? environmentBlocker(setup.items) : undefined;
  const dockerReady = Boolean(setup && !environmentBlock);
  const connected = statuses.filter(status => status.configured).length;
  return <dialog ref={dialog} className="modal setup-modal" aria-labelledby="setup-title" onCancel={event => event.preventDefault()}>
    <p className="modal-eyebrow">My-bot</p>
    <div className="modal-heading"><h2 id="setup-title">{t('설정 및 계정', 'Environment & accounts')}</h2><button className="icon-button" aria-label={t('환경 설정 창 닫기', 'Close setup')} onClick={close}><X size={19} /></button></div>
    <p className="modal-description">{t('Claude와 Codex를 모두 지원합니다. 하나만 로그인해도 바로 시작할 수 있고, 로그인은 공식 CLI와 시스템 브라우저에서 진행됩니다.', 'Claude and Codex are both supported. One sign-in is enough to start; it runs through the official CLI and your system browser.')}</p>
    <ol className="setup-progress" aria-label={t('시작 준비 순서', 'Setup steps')}>
      <li data-state={!setup ? 'unknown' : dockerReady ? 'done' : 'todo'}>
        <span className="setup-progress-mark">{dockerReady ? <Check size={12} /> : '1'}</span>
        <div><strong>{t('이 PC 준비', 'Prepare this PC')}</strong><small>{!setup ? t('확인 중', 'Checking') : dockerReady ? t('준비됨', 'Ready') : t('준비 필요', 'Setup needed')}</small></div>
      </li>
      <li data-state={connected ? 'done' : authLoading && !statuses.length ? 'unknown' : 'todo'}>
        <span className="setup-progress-mark">{connected ? <Check size={12} /> : '2'}</span>
        <div><strong>{t('계정 로그인', 'Sign in')}</strong><small>{connected ? t(`${connected}개 연결됨`, `${connected} connected`) : authLoading && !statuses.length ? t('확인 중', 'Checking') : t('Claude 또는 Codex', 'Claude or Codex')}</small></div>
      </li>
    </ol>
    {error && <div className="notice danger" role="alert"><CircleAlert size={16} /><p>{error}</p></div>}
    {environmentBlock && <div className="notice warning"><CircleAlert size={16} /><p>{blockerSummary(environmentBlock)} {t('로그인은 지금 해 두어도 됩니다.', 'You can still sign in now.')}</p><button className="button secondary" onClick={onReadiness}>{t('준비 상태 열기', 'Open readiness')}</button></div>}
    <section className="setup-section">
      <div className="setup-section-title"><KeyRound size={18} /><h3>{t('에이전트 계정', 'Agent accounts')}</h3><span className="setup-state">{t('공식 OAuth', 'Official OAuth')}</span></div>
      {authError && <div className="notice danger" role="alert"><CircleAlert size={16} /><p>{t('인증 상태를 확인하지 못했습니다.', 'Could not check authentication.')} {authError}</p></div>}
      {providers.map(id => {
        const status = statuses.find(item => item.provider === id);
        const provider = health?.providers.find(item => item.id === id);
        const waiting = status ? isPending(status) : false;
        const url = loginUrl(status?.authorizationUrl);
        const configured = status?.configured ?? false;
        const fresh = connectedNow.includes(id) && configured && !waiting;
        const label = status ? status.state === 'idle' && configured ? t('연결됨', 'Connected') : stateLabels[status.state] : authLoading ? t('확인 중', 'Checking') : t('확인 필요', 'Check required');
        return <div className="auth-row" key={id} ref={element => { rows.current[id] = element; }} data-focus={focus === id && !configured ? true : undefined} data-waiting={waiting || undefined}>
          <div className="auth-row-heading">
            <ProviderIcon provider={id} size={28} />
            <strong>{id === 'claude' ? 'Claude Pro / Max' : 'Codex · ChatGPT'}</strong>
            <span className={`setup-state ${configured && !waiting && status?.state !== 'failed' ? 'ready' : ''} ${status?.state === 'failed' ? 'auth-failed' : ''}`} role="status">
              {waiting || busy === id ? <LoaderCircle className="spin" size={13} /> : configured && status?.state !== 'failed' ? <Check size={13} /> : null}{label}
            </span>
          </div>
          <p>{id === 'claude' ? t('공식 Claude Code OAuth · Claude 구독 계정', 'Official Claude Code OAuth · Claude subscription') : t('공식 Codex CLI OAuth · ChatGPT 계정', 'Official Codex CLI OAuth · ChatGPT account')}</p>
          {fresh
            ? <p className="auth-success" role="status"><Check size={14} />{t('연결되었습니다. 이제 이 계정으로 봇을 실행할 수 있습니다.', 'Connected. Bots can run on this account now.')}</p>
            : !waiting && <p role="status">{status?.message || t('서버에서 계정 연결 상태를 확인하고 있습니다.', 'Checking account connection on the server.')}</p>}
          {!waiting && !fresh && provider?.detail && provider.detail !== status?.message && <p>{provider.detail}</p>}
          {configured && (status?.state === 'failed' || status?.state === 'cancelled') && <small>{t('기존 인증 연결은 유지되어 있습니다.', 'Your existing authentication is preserved.')}</small>}
          {waiting && <ol className="auth-steps" role="status">
            <li data-state={url ? 'now' : 'wait'}>{url ? t('로그인 페이지를 열어 브라우저에서 로그인합니다.', 'Open the sign-in page and sign in with your browser.') : t('공식 CLI가 로그인 페이지를 준비하고 있습니다…', 'The official CLI is preparing the sign-in page…')}</li>
            <li>{t('브라우저에서 My-bot 연결을 승인합니다.', 'Approve the connection in the browser.')}</li>
            <li data-state={status?.requiresCode ? 'now' : undefined}>{id === 'claude' ? t('브라우저에 승인 코드가 나오면 아래에 붙여넣습니다. 코드가 없으면 자동으로 연결됩니다.', 'If the browser shows an authorization code, paste it below; otherwise it connects by itself.') : t('승인하면 이 화면이 자동으로 "연결됨"으로 바뀝니다.', 'After approval this screen turns to Connected by itself.')}</li>
          </ol>}
          {actionErrors[id] && <p className="auth-error" role="alert">{actionErrors[id]}</p>}
          <div className="auth-actions">
            {waiting && url && <a className="button primary" href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"><ExternalLink size={15} />{t('로그인 페이지 열기', 'Open sign in page')}</a>}
            {!waiting && <button className={`button ${configured ? 'secondary' : 'primary'}`} disabled={!status?.canLogin || busy !== null} onClick={() => void act(id, 'login')}>
              {busy === id ? <LoaderCircle className="spin" size={15} /> : <KeyRound size={15} />}{configured ? t('다시 로그인', 'Sign in again') : t('로그인', 'Sign in')}
            </button>}
            {waiting && <button className="button secondary" disabled={busy !== null || !status?.attemptId} onClick={() => void act(id, 'cancel')}>{t('로그인 취소', 'Cancel sign in')}</button>}
            {configured && !waiting && <button className="button secondary" disabled={busy !== null} onClick={() => void act(id, 'disconnect')}>{t('앱 연결 해제', 'Disconnect app')}</button>}
          </div>
          {waiting && <small>{t('이 창을 닫아도 로그인은 계속됩니다. 끝나면 알려 드립니다.', 'Closing this window does not cancel sign in. You will be notified when it finishes.')}</small>}
          {waiting && status?.requiresCode && <form className="auth-code-form" onSubmit={event => { event.preventDefault(); void act(id, 'code'); }}>
            <label htmlFor={`oauth-code-${id}`}>{t('OAuth 승인 코드', 'OAuth authorization code')}</label>
            <p id={`oauth-code-help-${id}`}>{t('공식 로그인 페이지에서 받은 일회성 승인 코드만 입력하세요. OAuth 토큰을 입력하는 곳이 아닙니다.', 'Enter only the one-time authorization code from the official sign in page, not an OAuth token.')}</p>
            <div className="auth-code-controls">
              <input id={`oauth-code-${id}`} type="password" maxLength={4096} aria-describedby={`oauth-code-help-${id}`} value={codes[id]} onChange={event => setCodes(current => ({ ...current, [id]: event.target.value }))} autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy !== null} />
              <button className="button primary" type="submit" disabled={busy !== null || !status.attemptId || !codes[id].trim()}>{t('승인 코드 제출', 'Submit authorization code')}</button>
            </div>
          </form>}
          <details className="auth-more">
            <summary>{t('연결 방식과 유의 사항', 'How this connection works')}</summary>
            {id === 'claude' ? <small>{t('공식 CLI의 장기 OAuth 토큰은 1년 후 만료되어 다시 로그인해야 합니다. 개인·로컬 사용을 위한 CLI 연결이며 Anthropic 승인 제3자 OAuth 제품 통합이 아닙니다. 제3자 제품 배포에는 Anthropic의 사전 승인이 필요합니다.', 'The official CLI long-lived OAuth token expires after one year. This is a personal, local CLI connection, not an Anthropic-approved third-party OAuth integration. Third-party distribution requires Anthropic approval.')} <a href="https://code.claude.com/docs/en/authentication" target="_blank" rel="noopener noreferrer">{t('인증 안내', 'Authentication')}</a> · <a href="https://platform.claude.com/docs/en/agent-sdk/overview" target="_blank" rel="noopener noreferrer">{t('Agent SDK 정책', 'Agent SDK policy')}</a></small> : <small>{t('이 PC에 이미 있는 Codex 로그인은 쓰지 않습니다. 여기서 새로 로그인하세요. 로그인은 앱 전용으로 저장되며, 앱 연결 해제는 이 PC의 Codex CLI를 로그아웃하지 않습니다.', 'An existing Codex sign in on this PC is not used; sign in here. The sign in is stored for this app only, and disconnecting does not sign out the Codex CLI on this PC.')}</small>}
          </details>
        </div>;
      })}
      <p className="setup-note">{t('로그인은 버튼을 눌러야 시작됩니다. 비밀번호나 OAuth 토큰을 이 화면 또는 대화에 입력하지 마세요. 인증 정보는 서버에서만 관리합니다. 앱 연결 해제 시 호스트 CLI 로그인은 유지합니다.', 'Sign in starts only when you click the button. Never enter passwords or OAuth tokens here or in chat. Credentials are managed only on the server. Disconnecting preserves host CLI sign ins.')}</p>
    </section>
    <div className="notice neutral"><ShieldCheck size={17} /><div className="setup-isolation"><p>{t('기본 도구는 격리된 컨테이너에서 실행됩니다. 추가 컴퓨터 및 호스트 기능은 로컬 승인 정책과 연결된 권한에 따릅니다.', 'Default tools run in isolated containers. Additional computer and host capabilities follow local approval policies and granted permissions.')}</p>
      {health?.isolation && <details className="auth-more"><summary>{t('격리 방식 자세히', 'How isolation works')}</summary><small>{health.isolation}</small></details>}</div></div>
    <div className="modal-actions"><button className="button secondary" onClick={() => { onRefresh(); void loadAuth(); }} disabled={loading || authLoading || busy !== null}>{loading || authLoading ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}{t('다시 확인', 'Check again')}</button><button ref={done} className="button primary" onClick={close}>{connectedNow.length && dockerReady ? t('시작하기', 'Start') : t('확인', 'Done')}</button></div>
  </dialog>;
}
