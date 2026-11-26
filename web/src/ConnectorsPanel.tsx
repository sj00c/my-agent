import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  connectMethod, connectorCatalog, connectorCategories, connectorCategoryLabels, connectorErrorMessages, connectorInstructionLimit, formatCommandLine, hostConnectorTemplates, isLoopbackUrl, presetAllows,
  toolAccessLabels, toolPresetDescriptions, toolPresetLabels, toolPresets,
  type ConnectMethod, type ConnectorAccount, type ConnectorCatalogEntry, type ConnectorCatalogStatus, type ConnectorCategory, type ConnectorChatCard, type ConnectorConnectResult,
  type ConnectorErrorKind, type ConnectorImportItem, type ConnectorInfo, type ConnectorRecipe, type DeviceLoginStart, type DeviceLoginStatus, type GitHubCliStatus, type SecretInfo, type ToolAccess, type ToolPreset,
} from '../../shared/connectors';
import { PluginsPanel } from './PluginsPanel';
import { Icon } from './Icon';
import { SECURE_STORE, THIS_COMPUTER } from './platform';
import './connectors.css';

/** Carries the server's plain-language failure category so the UI can offer the right next step. */
class RequestError extends Error {
  constructor(message: string, readonly kind?: ConnectorErrorKind) { super(message); }
}
async function request<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch { throw new RequestError('My-bot에 연결할 수 없습니다. 앱이 실행 중인지 확인하세요.', 'network'); }
  const data: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : '연결 작업에 실패했습니다.';
    const kind = data && typeof data === 'object' && 'kind' in data && typeof data.kind === 'string' && data.kind in connectorErrorMessages ? data.kind as ConnectorErrorKind : undefined;
    throw new RequestError(message, kind);
  }
  return data as T;
}

const authLabels: Record<ConnectorInfo['auth'], string> = { none: '인증 없음', headers: '토큰', oauth: '브라우저 로그인(OAuth)' };
const chipLabels: Record<ConnectorInfo['status'], { label: string; tone: string }> = {
  connected: { label: '연결됨', tone: 'ok' }, 'authorization-required': { label: '로그인 필요', tone: 'warn' }, connecting: { label: '연결 중', tone: '' },
  error: { label: '오류', tone: 'danger' }, disconnected: { label: '연결 안 됨', tone: '' },
};
/** Brand-colored letter tiles; no third-party logo assets ship with the app. */
const brandColors: Record<string, string> = {
  github: '#24292f', notion: '#191919', atlassian: '#0c66e4', sentry: '#362d59', stripe: '#635bff',
  cloudflare: '#f38020', hubspot: '#ff5c35', asana: '#f06a6a', intercom: '#1f8ded',
};

function ServiceTile({ entry, name, small }: { entry?: ConnectorCatalogEntry; name: string; small?: boolean }) {
  const color = entry && brandColors[entry.id];
  return <span className={`gk-tile connector-logo${small ? ' small' : ''}`} style={color ? { background: color, color: '#fff' } : undefined} aria-hidden>{name.slice(0, 1).toUpperCase()}</span>;
}
function StatusChip({ status, hasCredentials }: { status: ConnectorInfo['status']; hasCredentials?: boolean }) {
  const chip = status === 'disconnected' && hasCredentials === false ? chipLabels['authorization-required'] : chipLabels[status];
  return <span className={`gk-badge connector-chip ${chip.tone}`}>{status === 'connecting' && <Icon name="loading" size={12} />}{chip.label}</span>;
}
/** Matches catalog connectors by ID and older manual connectors by their documented address. */
function catalogEntryFor(item: ConnectorInfo): ConnectorCatalogEntry | undefined {
  return connectorCatalog.find(entry => entry.id === item.catalogId) ?? connectorCatalog.find(entry => entry.recipes.some(recipe => recipe.url === item.url));
}
/** The preset the tool switches currently match, if any. */
function presetOf(item: ConnectorInfo): ToolPreset | null {
  if (item.preset) return item.preset;
  if (!item.tools.length) return null;
  return toolPresets.find(preset => item.tools.every(tool => tool.enabled === presetAllows(preset, tool.access))) ?? null;
}

/** Collects credentials only; values go straight to the server and Keychain and are never displayed again. */
function CredentialFields({ auth, recipe, onChange }: { auth: ConnectorInfo['auth']; recipe?: ConnectorRecipe; onChange(value: Record<string, unknown>): void }) {
  const [headerName, setHeaderName] = useState(recipe?.headerName ?? 'Authorization');
  const [headerValue, setHeaderValue] = useState('');
  const [extraHeaders, setExtraHeaders] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [issuer, setIssuer] = useState('');
  const [invalid, setInvalid] = useState('');
  const prefix = recipe?.headerPrefix ?? '';
  useEffect(() => {
    if (auth === 'headers') {
      try {
        const extra = extraHeaders ? JSON.parse(extraHeaders) : {};
        if (!extra || Array.isArray(extra) || typeof extra !== 'object') throw new Error();
        onChange({ headers: { ...extra, ...(headerValue ? { [headerName]: `${prefix}${headerValue}` } : {}) } }); setInvalid('');
      } catch { setInvalid('추가 헤더는 JSON 객체여야 합니다.'); onChange({ headers: null }); }
    } else if (auth === 'oauth') onChange(clientId ? { clientId, clientSecret, issuer } : {});
  }, [auth, headerName, headerValue, extraHeaders, clientId, clientSecret, issuer, prefix, onChange]);
  if (auth === 'none') return null;
  if (auth === 'oauth' && recipe?.registration === 'dynamic') return null;
  return <fieldset className="connector-fields"><legend>{auth === 'oauth' ? 'OAuth 클라이언트 등록' : '보안 요청 헤더'}</legend>
    {auth === 'headers' ? <>
      {!recipe && <label>헤더 이름<input value={headerName} onChange={event => setHeaderName(event.target.value)} placeholder="Authorization" autoComplete="off" /></label>}
      <label>{recipe ? '토큰' : '헤더 값'}<input type="password" value={headerValue} onChange={event => setHeaderValue(event.target.value)} placeholder={prefix ? '토큰' : 'Bearer your-token'} autoComplete="new-password" /></label>
      {!recipe && <label>추가 헤더 (JSON, 가려짐)<input type="password" value={extraHeaders} onChange={event => setExtraHeaders(event.target.value)} placeholder={'{"X-API-Key":"…"}'} autoComplete="new-password" /></label>}
      {invalid && <p role="alert">{invalid}</p>}
    </> : <>
      <p>서비스가 동적 등록을 지원하면 비워 두세요. 아니면 아래 콜백 URL로 데스크톱 OAuth 클라이언트를 등록하세요.</p>
      <label>Client ID<input value={clientId} onChange={event => setClientId(event.target.value)} autoComplete="off" /></label>
      <label>Client secret (필요한 경우)<input type="password" value={clientSecret} onChange={event => setClientSecret(event.target.value)} autoComplete="new-password" /></label>
      <label>인증 서버 issuer (정적 클라이언트에 필수)<input type="url" required={Boolean(clientId)} value={issuer} onChange={event => setIssuer(event.target.value)} placeholder="https://your-authorization-server" /></label>
    </>}
    <small>값은 {SECURE_STORE}에 저장되며 저장 후 다시 표시되지 않습니다.</small>
  </fieldset>;
}

type Flow =
  | { phase: 'idle' }
  | { phase: 'working' }
  | { phase: 'waiting'; connectorId: string; accountId: string; url: string }
  | { phase: 'done'; connectorId: string; accountId: string }
  | { phase: 'failed'; message: string; kind?: ConnectorErrorKind };
/** One connect attempt: progress, browser-login wait with automatic completion detection, then success or a friendly error. */
function useConnectFlow(connectors: ConnectorInfo[], onReload: () => Promise<void>) {
  const [flow, setFlow] = useState<Flow>({ phase: 'idle' });
  const waiting = flow.phase === 'waiting';
  useEffect(() => {
    if (!waiting) return;
    const tick = () => { void onReload().catch(() => undefined); };
    const timer = setInterval(tick, 1500);
    window.addEventListener('focus', tick);
    return () => { clearInterval(timer); window.removeEventListener('focus', tick); };
  }, [waiting, onReload]);
  useEffect(() => {
    if (flow.phase !== 'waiting') return;
    const account = connectors.find(item => item.id === flow.connectorId)?.accounts.find(entry => entry.id === flow.accountId);
    if (account?.status === 'connected') setFlow({ phase: 'done', connectorId: flow.connectorId, accountId: flow.accountId });
    else if (account?.status === 'error') setFlow({ phase: 'failed', message: account.message ?? connectorErrorMessages.unknown, kind: account.errorKind });
  }, [connectors, flow]);
  const start = useCallback(async (run: () => Promise<{ connector: ConnectorInfo; accountId: string; authorizationUrl?: string }>) => {
    setFlow({ phase: 'working' });
    try {
      const { connector, accountId, authorizationUrl } = await run();
      await onReload().catch(() => undefined);
      const account = connector.accounts.find(entry => entry.id === accountId);
      const url = authorizationUrl ?? account?.authorizationUrl;
      if (account?.status === 'connected') setFlow({ phase: 'done', connectorId: connector.id, accountId });
      else if (account?.status === 'authorization-required' && url) {
        window.open(url, '_blank', 'noopener,noreferrer');
        setFlow({ phase: 'waiting', connectorId: connector.id, accountId, url });
      } else setFlow({ phase: 'failed', message: account?.message ?? connectorErrorMessages.unknown, kind: account?.errorKind });
    } catch (error) {
      setFlow({ phase: 'failed', message: error instanceof Error ? error.message : connectorErrorMessages.unknown, kind: error instanceof RequestError ? error.kind : undefined });
    }
  }, [onReload]);
  const cancel = useCallback(async () => {
    if (flow.phase === 'waiting') await request(`/api/connectors/${flow.connectorId}/disconnect`, 'POST', { accountId: flow.accountId }).catch(() => undefined);
    setFlow({ phase: 'idle' });
    await onReload().catch(() => undefined);
  }, [flow, onReload]);
  return { flow, setFlow, start, cancel };
}

function FlowStatus({ flow, onCancel, onRetry, retryLabel = '다시 시도' }: { flow: Flow; onCancel(): void; onRetry(): void; retryLabel?: string }) {
  if (flow.phase === 'working') return <div className="connect-status" role="status"><Icon name="loading" size={18} /><span>연결하고 확인하는 중…</span></div>;
  if (flow.phase === 'waiting') return <div className="connect-status waiting" role="status">
    <Icon name="loading" size={18} />
    <div><strong>브라우저에서 로그인을 마쳐 주세요</strong><span>로그인하고 허용을 누르면 자동으로 이어집니다. 창이 열리지 않았다면 <a href={flow.url} target="_blank" rel="noopener noreferrer">로그인 창 열기</a>.</span></div>
    <button type="button" onClick={onCancel}>취소</button>
  </div>;
  if (flow.phase === 'failed') return <div className="connect-result error" role="alert">
    <Icon name="warning" size={20} />
    <div><strong>{flow.kind === 'cancelled' ? '로그인이 취소되었습니다' : flow.kind === 'duplicate' ? '이미 연결된 계정입니다' : '연결하지 못했습니다'}</strong><span>{flow.message}</span></div>
    <button type="button" onClick={onRetry}>{retryLabel}</button>
  </div>;
  return null;
}

/**
 * Device-code login (e.g. GitHub): shows a short code, copies it and opens the provider's page; the server polls for
 * approval and keeps the token, so this side only hands the flow ID to the connect call.
 */
export function DeviceLogin({ name, target, disabled, onApproved }: { name: string; target: Record<string, unknown>; disabled?: boolean; onApproved(flowId: string): void }) {
  type State = { phase: 'idle' } | { phase: 'starting' } | { phase: 'code'; start: DeviceLoginStart; copied: boolean } | { phase: 'failed'; message: string };
  const [state, setState] = useState<State>({ phase: 'idle' });
  const flowId = state.phase === 'code' ? state.start.flowId : null;
  useEffect(() => {
    if (!flowId) return;
    let stopped = false;
    const timer = setInterval(() => void request<DeviceLoginStatus>(`/api/connectors/device/${encodeURIComponent(flowId)}`).then(result => {
      if (stopped || result.status === 'pending') return;
      stopped = true; clearInterval(timer);
      if (result.status === 'authorized') { setState({ phase: 'idle' }); onApproved(flowId); }
      else setState({ phase: 'failed', message: result.message ?? '로그인하지 못했습니다. 다시 시도하세요.' });
    }).catch(() => undefined), 2000);
    return () => { stopped = true; clearInterval(timer); };
  }, [flowId, onApproved]);
  const begin = async () => {
    setState({ phase: 'starting' });
    try {
      const start = await request<DeviceLoginStart>('/api/connectors/device', 'POST', target);
      const copied = await navigator.clipboard.writeText(start.userCode).then(() => true, () => false);
      window.open(start.verificationUri, '_blank', 'noopener,noreferrer');
      setState({ phase: 'code', start, copied });
    } catch (error) { setState({ phase: 'failed', message: error instanceof Error ? error.message : '로그인을 시작하지 못했습니다.' }); }
  };
  const stop = () => {
    if (flowId) void request(`/api/connectors/device/${encodeURIComponent(flowId)}`, 'DELETE').catch(() => undefined);
    setState({ phase: 'idle' });
  };
  if (state.phase === 'code') return <div className="connect-device" role="status">
    <span className="connect-step-title">{name} 페이지에 이 코드를 입력하세요</span>
    <CopyField value={state.start.userCode} />
    <small>{state.copied ? '코드를 복사해 두었습니다. 열린 페이지에 붙여넣고 승인(Authorize)을 누르면 자동으로 이어집니다.' : '열린 페이지에 코드를 입력하고 승인(Authorize)을 누르면 자동으로 이어집니다.'}</small>
    <div className="connect-status waiting"><Icon name="loading" size={18} /><span>승인을 기다리는 중… 페이지가 열리지 않았다면 <a href={state.start.verificationUri} target="_blank" rel="noopener noreferrer">{state.start.verificationUri}</a></span><button type="button" onClick={stop}>취소</button></div>
  </div>;
  return <>
    {state.phase === 'failed' && <p className="connector-error" role="alert">{state.message}</p>}
    <button type="button" className="gk-primary connect-primary" disabled={disabled || state.phase === 'starting'} onClick={() => void begin()}>
      {state.phase === 'starting' ? <><Icon name="loading" size={16} />코드를 받는 중…</> : state.phase === 'failed' ? '다시 로그인' : `${name} 계정으로 로그인`}
    </button>
  </>;
}

export function CopyField({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="connector-copy"><code>{value}</code><button type="button" onClick={() => void navigator.clipboard.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); })}><Icon name={copied ? 'check' : 'copy'} size={14} />{copied ? '복사됨' : '복사'}</button></div>;
}

function TokenInput({ recipe, value, onChange, autoFocus }: { recipe: ConnectorRecipe; value: string; onChange(value: string): void; autoFocus?: boolean }) {
  const [visible, setVisible] = useState(false);
  const token = value.trim().replace(/^Bearer\s+/i, '');
  const prefixes = recipe.token?.prefixes ?? [];
  const problem = token && (/\s/.test(token) || token.length < 8) ? '토큰 전체를 공백 없이 붙여넣으세요.' : '';
  const hint = !problem && token && prefixes.length && !prefixes.some(prefix => token.startsWith(prefix)) ? `이 서비스의 토큰은 보통 ${prefixes.join(' · ')} 중 하나로 시작합니다. 맞는 토큰인지 확인하세요.` : '';
  return <label className="connect-token">토큰
    <span className="connect-token-field">
      <input type={visible ? 'text' : 'password'} value={value} onChange={event => onChange(event.target.value)} placeholder={prefixes[0] ? `${prefixes[0]}…` : '여기에 붙여넣기'} autoComplete="off" spellCheck={false} autoFocus={autoFocus} aria-invalid={Boolean(problem)} />
      <button type="button" className="gk-icon-button" onClick={() => setVisible(!visible)} aria-label={visible ? '토큰 가리기' : '토큰 보기'} title={visible ? '토큰 가리기' : '토큰 보기'}><Icon name={visible ? 'eye-closed' : 'eye'} size={16} /></button>
    </span>
    {(problem || hint) && <small className="connect-hint">{problem || hint}</small>}
  </label>;
}
const tokenReady = (value: string) => { const token = value.trim().replace(/^Bearer\s+/i, ''); return token.length >= 8 && !/\s/.test(token); };

/** "도구 N개 · 켜진 도구" summary and the three presets; every call still goes through approval. */
function PermissionPanel({ item, entry, scope, sessionId, busy, act }: { item: ConnectorInfo; entry?: ConnectorCatalogEntry; scope: 'global' | 'bot'; sessionId?: string; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean> }) {
  const current = presetOf(item);
  const recommended = entry?.recommendedPreset;
  const apply = (preset: ToolPreset) => void act(() => request(`/api/connectors/${item.id}/preset`, 'PUT', { preset }));
  const perBot = scope === 'bot' && Boolean(sessionId);
  const toggle = (tool: string, enabled: boolean) => void act(() => request(`/api/connectors/${item.id}`, 'PATCH', { tool, enabled, ...(perBot ? { sessionId } : {}) }));
  const groups: ToolAccess[] = ['read', 'write', 'full'];
  if (!item.tools.length) return <section className="connector-permissions"><p className="connector-help">연결하면 이 서비스의 도구 목록과 권한 설정이 나타납니다.</p></section>;
  return <section className="connector-permissions" aria-label={`${item.name} 권한`}>
    <div className="connector-permissions-head"><strong>봇이 할 수 있는 일</strong><span>켜진 도구 {item.tools.filter(tool => tool.enabled).length}/{item.tools.length}</span></div>
    {item.notice && <p className="connector-note" role="status"><Icon name="info" size={14} />{item.notice} <button type="button" disabled={busy} onClick={() => void act(() => request(`/api/connectors/${item.id}/notice`, 'POST', {}))}>확인</button></p>}
    <div className="connector-presets" role="radiogroup" aria-label="권한 설정">
      {toolPresets.map(preset => <label key={preset} className="connector-preset" data-selected={current === preset || undefined}>
        <input type="radio" name={`preset-${item.id}`} checked={current === preset} disabled={busy} onChange={() => apply(preset)} />
        <span><strong>{toolPresetLabels[preset]}{preset === recommended && <span className="gk-badge accent">추천</span>}</strong><small>{toolPresetDescriptions[preset]}</small><small className="connector-preset-count">도구 {item.tools.filter(tool => presetAllows(preset, tool.access)).length}개</small></span>
      </label>)}
    </div>
    {!current && <p className="connector-help">지금은 도구를 하나씩 직접 고른 상태입니다.{recommended ? ` 권장: ${toolPresetLabels[recommended]}.` : ''}</p>}
    <p className="connector-note"><Icon name="shield-check" size={14} />어떤 설정이든 봇은 외부 서비스에서 작업하기 전에 승인을 요청합니다. 직접 "항상 허용"한 작업만 예외입니다.</p>
    <details className="connector-tool-list"><summary>도구별로 고르기 (고급){perBot ? ' · 현재 봇에만 적용' : ''}</summary>
      {groups.map(access => { const tools = item.tools.filter(tool => tool.access === access); return tools.length ? <div key={access} className="connector-tool-group">
        <span className={`gk-badge ${access === 'full' ? 'danger' : access === 'write' ? 'warn' : 'ok'}`}>{toolAccessLabels[access]} {tools.length}</span>
        {tools.map(tool => <label className="connector-tool" key={tool.name}><input type="checkbox" disabled={busy} checked={perBot ? tool.sessionEnabled !== false : tool.enabled} onChange={event => toggle(tool.name, event.target.checked)} /><span><strong>{tool.name}</strong>{!tool.available && <small> · 다시 연결하면 사용 가능</small>}<span>{tool.description}</span></span></label>)}
      </div> : null; })}
    </details>
  </section>;
}

interface Choice { key: string; method: ConnectMethod; recipe: ConnectorRecipe; title: string; detail: string }
const methodIcons: Record<ConnectMethod, 'globe' | 'laptop' | 'key'> = { login: 'globe', cli: 'laptop', token: 'key' };
function choicesFor(recipes: ConnectorRecipe[], gh: GitHubCliStatus | null): Choice[] {
  const of = (method: ConnectMethod) => recipes.filter(recipe => method === 'cli' ? recipe.cliImport === 'gh' && gh?.available : connectMethod(recipe) === method);
  return [
    ...of('login').map(recipe => ({ key: recipe.id, method: 'login' as const, recipe, title: '브라우저로 로그인', detail: recipe.setup })),
    ...of('cli').map(recipe => ({ key: `${recipe.id}:cli`, method: 'cli' as const, recipe, title: `${THIS_COMPUTER}의 GitHub 로그인 사용`, detail: `GitHub CLI에 ${gh?.account} 계정으로 로그인되어 있습니다. 토큰을 만들 필요 없이 바로 연결합니다.` })),
    ...of('token').map(recipe => ({ key: recipe.id, method: 'token' as const, recipe, title: '토큰 붙여넣기', detail: recipe.setup })),
  ];
}

/**
 * Consumer-style connect card: pick the easiest way (recommended preselected), one primary action that installs,
 * stores the credential in Keychain, connects and verifies, then shows the result and permission presets.
 */
function ConnectCard({ entry, recipes, target, connectors, callbackUrl, sessionId, scope, busy, act, onReload, onBack, onFinish }: {
  entry: ConnectorCatalogEntry; recipes: ConnectorRecipe[]; target?: { connectorId: string }; connectors: ConnectorInfo[]; callbackUrl: string; sessionId?: string;
  scope: 'global' | 'bot'; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onReload(): Promise<void>; onBack?(): void; onFinish(): void;
}) {
  const needsGh = recipes.some(recipe => recipe.cliImport === 'gh');
  const [gh, setGh] = useState<GitHubCliStatus | null | undefined>(needsGh ? undefined : null);
  useEffect(() => { if (needsGh) void request<GitHubCliStatus>('/api/connectors/github-cli').then(setGh).catch(() => setGh(null)); }, [needsGh]);
  const choices = useMemo(() => choicesFor(recipes, gh ?? null), [recipes, gh]);
  const [choiceKey, setChoiceKey] = useState<string | null>(null);
  const choice = choices.find(item => item.key === choiceKey) ?? choices[0];
  const [token, setToken] = useState('');
  const [consent, setConsent] = useState(false);
  const { flow, setFlow, start, cancel } = useConnectFlow(connectors, onReload);
  const existing = target ? [] : connectors.filter(item => catalogEntryFor(item)?.id === entry.id);
  const submit = () => {
    if (!choice) return;
    const base = { ...(target ? { connectorId: target.connectorId } : { catalogId: entry.id, recipeId: choice.recipe.id }), sessionId };
    const body = choice.method === 'cli' ? { ...base, source: 'gh-cli', confirmed: consent }
      : choice.method === 'token' ? { ...base, token }
      : base;
    void start(() => request<ConnectorConnectResult>('/api/connectors/connect', 'POST', body)).then(() => setToken(''));
  };
  const recipeId = choice?.recipe.id;
  const connectTarget = useMemo<Record<string, unknown>>(() => target ? { connectorId: target.connectorId } : { catalogId: entry.id, recipeId }, [target?.connectorId, entry.id, recipeId]); // eslint-disable-line react-hooks/exhaustive-deps
  const device = choice?.method === 'login' && choice.recipe.device ? choice.recipe : undefined;
  const deviceApproved = useCallback((flowId: string) => {
    void start(() => request<ConnectorConnectResult>('/api/connectors/connect', 'POST', { ...connectTarget, sessionId, source: 'device', flowId }));
  }, [start, connectTarget, sessionId]);
  const working = flow.phase === 'working' || flow.phase === 'waiting';
  const ready = choice && (choice.method === 'login' || (choice.method === 'cli' && consent) || (choice.method === 'token' && tokenReady(token)));
  if (flow.phase === 'done') {
    const connector = connectors.find(item => item.id === flow.connectorId);
    const account = connector?.accounts.find(item => item.id === flow.accountId);
    return <article className="connector-card connect-card">
      <div className="connect-result ok" role="status"><Icon name="check-circle" size={24} /><div><strong>{[`${entry.name} 연결됨`, account?.identity || account?.label, `도구 ${account?.availableTools.length ?? connector?.tools.length ?? 0}개`].filter(Boolean).join(' · ')}</strong><span>이제 대화에서 {entry.name}을(를) 사용할 수 있습니다. 아래에서 봇이 할 수 있는 일을 고르세요.</span></div></div>
      {connector && <PermissionPanel item={connector} entry={entry} scope={scope} sessionId={sessionId} busy={busy} act={act} />}
      <div className="connector-actions"><button type="button" className="gk-primary" onClick={onFinish}>완료</button><button type="button" onClick={() => { setFlow({ phase: 'idle' }); setConsent(false); }}>다른 계정 추가</button></div>
    </article>;
  }
  const renderChoice = (item: Choice, index: number) => <label key={item.key} className="connect-choice" data-selected={item.key === choice?.key || undefined}>
    <input type="radio" name={`connect-${entry.id}-${target?.connectorId ?? 'new'}`} checked={item.key === choice?.key} disabled={working} onChange={() => { setChoiceKey(item.key); setFlow({ phase: 'idle' }); }} />
    <Icon name={methodIcons[item.method]} size={18} />
    <span><strong>{item.title}{index === 0 && choices.length > 1 && <span className="gk-badge accent">추천</span>}</strong><small>{item.detail}</small></span>
  </label>;
  const recipe = choice?.recipe;
  return <article className="connector-card connect-card">
    {onBack && <button type="button" className="link-button connector-back" onClick={onBack}><Icon name="chevron-left" size={14} />앱 목록</button>}
    {!target && <div className="connector-detail-head"><ServiceTile entry={entry} name={entry.name} /><div><h3>{entry.name}</h3><p>{entry.description}</p></div></div>}
    {existing.length > 0 && flow.phase === 'idle' && <ul className="connect-existing" aria-label="이미 연결된 계정"><li className="connect-existing-title">이미 추가된 계정 · 다른 계정을 추가하려면 아래에서 연결하세요</li>{existing.flatMap(item => item.accounts.map(account => <li key={account.id}>
      <span>{account.identity || account.label}{existing.length > 1 ? <small> · {item.name}</small> : null}</span><StatusChip status={account.status} hasCredentials={account.hasCredentials} />
    </li>))}</ul>}
    {gh === undefined ? <div className="connect-status"><Icon name="loading" size={16} /><span>연결 방법을 확인하는 중…</span></div> : <>
      {choices.length > 1 && <div className="connect-choices" role="radiogroup" aria-label="연결 방법">
        {choices.map(renderChoice)}
      </div>}
      {choice && recipe && <form className="connect-body" onSubmit={event => { event.preventDefault(); if (ready && !working) submit(); }}>
        {choices.length === 1 && <p className="connector-help">{choice.detail}</p>}
        {choice.method === 'cli' && <>
          <label className="connector-check connect-consent"><input type="checkbox" checked={consent} disabled={working} onChange={event => setConsent(event.target.checked)} />
            <span>{THIS_COMPUTER}의 GitHub CLI(gh)에 저장된 <strong>{gh?.account}</strong> 로그인을 My-bot이 읽어 {SECURE_STORE}에 보관하는 것에 동의합니다.{gh?.scopes.length ? <> 이 로그인은 gh와 같은 권한(<code>{gh.scopes.join(', ')}</code>)을 가집니다.</> : null}{entry.recommendedPreset ? ` 새로 연결하면 권장 권한(${toolPresetLabels[entry.recommendedPreset]})이 적용되어 위험한 도구는 꺼진 채로 시작합니다.` : ''}</span>
          </label>
        </>}
        {choice.method === 'token' && recipe.token && <ol className="connect-steps">
          <li><span className="connect-step-title">토큰 만들기</span>
            <a className="connector-button" href={recipe.token.url} target="_blank" rel="noopener noreferrer"><Icon name="link-external" size={14} />{entry.name}에서 토큰 만들기</a>
            <ul className="connect-step-list">{recipe.token.steps.map(step => <li key={step}>{step}</li>)}</ul>
          </li>
          <li><span className="connect-step-title">토큰 붙여넣기</span><TokenInput recipe={recipe} value={token} onChange={setToken} /></li>
          <li><span className="connect-step-title">연결</span><small>토큰은 {THIS_COMPUTER}의 {SECURE_STORE}에만 저장되고 다시 표시되지 않습니다.</small></li>
        </ol>}
        {choice.method === 'token' && !recipe.token && <TokenInput recipe={recipe} value={token} onChange={setToken} />}
        <FlowStatus flow={flow} onCancel={() => void cancel()} onRetry={() => setFlow({ phase: 'idle' })} />
        {device && flow.phase === 'idle' && <DeviceLogin name={entry.name} target={connectTarget} onApproved={deviceApproved} />}
        {!device && flow.phase !== 'waiting' && flow.phase !== 'failed' && <button type="submit" className="gk-primary connect-primary" disabled={!ready || working}>
          {flow.phase === 'working' ? <><Icon name="loading" size={16} />연결하는 중…</> : choice.method === 'login' ? `${entry.name} 계정으로 로그인` : choice.method === 'cli' ? 'GitHub 로그인으로 연결' : '연결'}
        </button>}
        {flow.phase === 'failed' && flow.kind === 'auth' && choice.method === 'token' && recipe.token && <p className="connector-help">토큰을 다시 만들 때 위 단계의 권한을 모두 골랐는지 확인하세요.</p>}
      </form>}
    </>}
    {!target && <details className="connector-details"><summary>자세히</summary>
      <dl className="catalog-facts">
        <dt>제공</dt><dd>{entry.publisher} 공식 MCP 서버</dd>
        {recipe && <><dt>주소</dt><dd><code>{recipe.url}</code></dd><dt>연결 방식</dt><dd>{recipe.transport === 'http' ? 'Streamable HTTP' : 'SSE'} · {authLabels[recipe.auth]}{recipe.registration === 'dynamic' ? ' · 자동(동적) 클라이언트 등록' : ''}</dd></>}
        <dt>확인한 내용</dt><dd>{entry.provenance} <small>(확인일 {entry.verifiedAt})</small></dd>
        <dt>공식 문서</dt><dd><a href={entry.docsUrl} target="_blank" rel="noopener noreferrer">{entry.docsUrl}</a></dd>
      </dl>
    </details>}
  </article>;
}

/** Gmail, Calendar and Drive connect through the dedicated Google tab (one Google sign-in), not an MCP recipe. */
const googleKeywords = ['google', '구글', 'gmail', '지메일', 'mail', '메일', 'calendar', '캘린더', '일정', 'drive', '드라이브', 'docs', '문서', 'sheets', '시트'];

function Catalog({ connectors, callbackUrl, sessionId, scope, busy, act, onReload, onInstalled, onGoogle }: { connectors: ConnectorInfo[]; callbackUrl: string; sessionId?: string; scope: 'global' | 'bot'; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onReload(): Promise<void>; onInstalled(): void; onGoogle?(): void }) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<ConnectorCategory | 'all'>('all');
  const [selected, setSelected] = useState<string | null>(null);
  const [obsidian, setObsidian] = useState(false);
  const status = useMemo(() => Object.fromEntries(connectorCatalog.map(entry => {
    const installed = connectors.filter(item => catalogEntryFor(item)?.id === entry.id);
    return [entry.id, { catalogId: entry.id, installed: installed.length, connected: installed.filter(item => item.status === 'connected').length }];
  })) as Record<string, ConnectorCatalogStatus>, [connectors]);
  const needle = query.trim().toLowerCase();
  const matches = connectorCatalog.filter(entry => (category === 'all' || entry.category === category) && (!needle || [entry.name, entry.publisher, entry.description, ...entry.keywords].some(text => text.toLowerCase().includes(needle))));
  const showGoogle = Boolean(onGoogle) && (category === 'all' || category === 'productivity' || category === 'communication') && (!needle || googleKeywords.some(word => word.startsWith(needle) || needle.includes(word)));
  const showObsidian = (category === 'all' || category === 'productivity') && (!needle || obsidianKeywords.some(word => word.startsWith(needle) || needle.includes(word)));
  const obsidianConnected = connectors.filter(item => item.templateId === 'obsidian' && item.status === 'connected').length;
  if (obsidian) return <ObsidianSetup connectors={connectors} sessionId={sessionId} busy={busy} act={act} onBack={() => setObsidian(false)} onDone={async () => { await onReload(); onInstalled(); }} />;
  const entry = connectorCatalog.find(item => item.id === selected);
  if (entry) return <ConnectCard key={entry.id} entry={entry} recipes={entry.recipes} connectors={connectors} callbackUrl={callbackUrl} sessionId={sessionId} scope={scope} busy={busy} act={act} onReload={onReload} onBack={() => setSelected(null)} onFinish={onInstalled} />;
  const groups: [ConnectorCategory | 'results', ConnectorCatalogEntry[]][] = category === 'all' && !needle
    ? connectorCategories.map(item => [item, matches.filter(entry => entry.category === item)] as [ConnectorCategory, ConnectorCatalogEntry[]]).filter(([, entries]) => entries.length > 0)
    : [['results', matches]];
  return <div className="connector-catalog">
    {connectors.length > 0 && <button type="button" className="plugins-installed" onClick={onInstalled}><span className="plugins-installed-stack" aria-hidden>{connectors.slice(0, 4).map(item => <ServiceTile key={item.id} entry={catalogEntryFor(item)} name={item.name} />)}</span>{connectors.length}개 설치됨<Icon name="chevron-right" size={14} /></button>}
    <label className="gk-search"><Icon name="search" size={16} className="gk-search-icon" /><input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="앱 검색 (예: 이슈, 결제, CRM)" aria-label="카탈로그 검색" /></label>
    <div className="gk-chips" role="group" aria-label="분류">
      <button type="button" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>전체 <small>{connectorCatalog.length}</small></button>
      {connectorCategories.map(item => { const count = connectorCatalog.filter(entry => entry.category === item).length; return <button type="button" key={item} aria-pressed={category === item} disabled={!count} onClick={() => setCategory(item)}>{connectorCategoryLabels[item]} <small>{count}</small></button>; })}
    </div>
    <p className="connector-help">서비스를 고르고 로그인하면 바로 대화에서 쓸 수 있습니다. 목록에 없는 서비스는 "직접 추가"를 사용하세요.</p>
    {!matches.length && !showGoogle && !showObsidian && <p className="gk-empty">검색 결과가 없습니다.</p>}
    {showGoogle && <section aria-label="Google">
      <div className="gk-group-head"><span>Google</span></div>
      <ul className="gk-provider-grid"><li><button type="button" className="gk-provider" onClick={onGoogle} aria-label="Google (Gmail · 캘린더 · 드라이브) 연결">
        <span className="gk-tile connector-logo" style={{ background: '#fff', color: '#4285f4' }} aria-hidden>G</span>
        <span className="gk-provider-text"><strong>Google</strong><span>Gmail · 캘린더 · 드라이브를 Google 로그인 한 번으로 연결</span></span>
        <span className="gk-pill" aria-hidden>연결</span>
      </button></li></ul>
    </section>}
    {showObsidian && <section aria-label="이 컴퓨터">
      <div className="gk-group-head"><span>이 컴퓨터</span></div>
      <ul className="gk-provider-grid"><li><button type="button" className="gk-provider" onClick={() => setObsidian(true)} aria-label="Obsidian 볼트 연결">
        <span className="gk-tile connector-logo" style={{ background: '#7c3aed', color: '#fff' }} aria-hidden>O</span>
        <span className="gk-provider-text"><strong>Obsidian</strong><span>{obsidianTemplate.description}</span></span>
        <span className={`gk-pill${obsidianConnected ? ' added' : ''}`} aria-hidden>{obsidianConnected ? `볼트 ${obsidianConnected}개 연결됨 · 추가` : '연결'}</span>
      </button></li></ul>
    </section>}
    {groups.map(([group, entries]) => <section key={group} aria-label={group === 'results' ? '검색 결과' : connectorCategoryLabels[group]}>
      <div className="gk-group-head"><span>{group === 'results' ? `결과 ${entries.length}` : connectorCategoryLabels[group]}</span></div>
      <ul className="gk-provider-grid">{entries.map(item => {
        const installed = status[item.id]?.installed ?? 0, connected = status[item.id]?.connected ?? 0;
        return <li key={item.id}><button type="button" className="gk-provider" onClick={() => setSelected(item.id)} aria-label={`${item.name} ${connected ? '연결됨 · 상세' : '연결'}`}>
          <ServiceTile entry={item} name={item.name} />
          <span className="gk-provider-text"><strong>{item.name}</strong><span title={item.description}>{item.description}</span></span>
          <span className={`gk-pill${connected ? ' added' : ''}`} aria-hidden>{connected ? '연결됨' : installed ? '로그인 필요' : '연결'}</span>
        </button></li>;
      })}</ul>
    </section>)}
  </div>;
}

const obsidianKeywords = ['obsidian', '옵시디언', 'vault', '볼트', 'note', '노트', 'markdown', '마크다운'];
const obsidianTemplate = hostConnectorTemplates.find(template => template.id === 'obsidian')!;

/** The vault an Obsidian connection runs on: its last program argument. */
function obsidianVaultOf(item: ConnectorInfo): string { return item.templateId === 'obsidian' ? item.command.at(-1) ?? '' : ''; }
const sameFolder = (a: string, b: string) => a.replace(/[\\/]+$/, '') === b.replace(/[\\/]+$/, '');

/**
 * One connection per vault. The user picks a vault Obsidian already knows on this computer or types its folder;
 * nothing is added until they confirm. With `target`, the same form moves an existing connection to another vault.
 */
function ObsidianSetup({ connectors, target, sessionId, busy, act, onBack, onDone }: { connectors: ConnectorInfo[]; target?: ConnectorInfo; sessionId?: string; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onBack(): void; onDone(): Promise<void> | void }) {
  const [vaults, setVaults] = useState<{ path: string; name: string }[] | null>(null);
  const current = target ? obsidianVaultOf(target) : '';
  const [folder, setFolder] = useState(current);
  const [consent, setConsent] = useState(false);
  const taken = (vault: string) => connectors.find(item => item.id !== target?.id && item.templateId === 'obsidian' && sameFolder(obsidianVaultOf(item), vault));
  useEffect(() => {
    let disposed = false;
    void request<{ vaults: { path: string; name: string }[] }>('/api/connectors/obsidian-vaults').then(data => {
      if (disposed) return;
      setVaults(data.vaults);
      setFolder(value => value || data.vaults.find(vault => !taken(vault.path))?.path || '');
    }).catch(() => { if (!disposed) setVaults([]); });
    return () => { disposed = true; };
  }, []);
  const template = obsidianTemplate, trimmed = folder.trim(), name = trimmed.split(/[\\/]/).filter(Boolean).pop() ?? '';
  const duplicate = trimmed ? taken(trimmed) : undefined, unchanged = Boolean(target) && sameFolder(trimmed, current);
  return <form className={target ? 'connector-more' : 'connector-catalog'} onSubmit={event => { event.preventDefault(); void act(async () => {
    const args = [...template.args, trimmed];
    const saved = target
      ? await request<ConnectorInfo>(`/api/connectors/${target.id}/config`, 'PUT', { name: `${template.name} · ${name}`, args, hostConsent: consent, sessionId })
      : await request<ConnectorInfo>('/api/connectors', 'POST', {
        name: `${template.name} · ${name}`, transport: 'host', auth: 'none', command: template.command, args,
        workspaceFiles: template.workspaceFiles, templateId: template.id, instructions: template.instructions, preset: template.preset, hostConsent: consent, sessionId,
      });
    await request(`/api/connectors/${saved.id}/connect`, 'POST', {});
  }).then(async ok => { if (ok) await onDone(); }); }}>
    <button type="button" className="link-button connector-back" onClick={onBack}><Icon name="chevron-left" size={14} />{target ? '닫기' : '앱 목록'}</button>
    {!target && <><h3>Obsidian</h3><p className="connector-help">{template.description} 볼트를 하나 고르면 그 볼트만 연결됩니다. 다른 볼트도 쓰려면 한 번 더 추가하세요.</p></>}
    {target && <p className="connector-help">이 연결이 다룰 볼트를 바꿉니다. 지금: <code>{current}</code></p>}
    {vaults === null ? <p className="connector-help">이 컴퓨터의 볼트를 찾는 중…</p> : vaults.length > 0 && <fieldset className="connector-fields"><legend>이 컴퓨터의 Obsidian 볼트</legend>
      {vaults.map(vault => { const other = taken(vault.path); return <label className="connector-check" key={vault.path}>
        <input type="radio" name={`obsidian-vault-${target?.id ?? 'new'}`} disabled={Boolean(other)} checked={sameFolder(trimmed, vault.path)} onChange={() => setFolder(vault.path)} />
        <span><strong>{vault.name}</strong> <small>{vault.path}{other ? ` · "${other.name}"으로 연결됨` : ''}</small></span>
      </label>; })}
    </fieldset>}
    {vaults !== null && !vaults.length && <p className="connector-help">이 컴퓨터의 Obsidian에서 연 볼트를 찾지 못했습니다. 볼트 폴더 경로를 직접 넣으세요.</p>}
    <label>{template.folderArg!.label}<input required value={folder} onChange={event => setFolder(event.target.value)} placeholder="/Users/이름/Documents/Obsidian/내볼트" spellCheck={false} /></label>
    <small>{template.folderArg!.hint}</small>
    {duplicate && <p className="connector-help">이 볼트는 이미 "{duplicate.name}"으로 연결되어 있습니다.</p>}
    <p className="connector-note"><Icon name="warning" size={14} />npm의 {template.args.find(arg => arg.startsWith('@'))}를 이 컴퓨터에서 내 권한으로 실행해 볼트 파일을 직접 읽고 씁니다. Obsidian 앱은 켜 두지 않아도 됩니다. 노트 지우기·옮기기 도구는 꺼진 채로 시작합니다.</p>
    <label className="connector-check"><input required type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />이 프로그램을 이 컴퓨터에서 내 권한으로 실행하는 것에 동의합니다.</label>
    <button disabled={busy || !name || Boolean(duplicate) || unchanged} type="submit">{target ? '볼트 바꾸기' : '볼트 연결'}</button>
  </form>;
}

/** Form state for a connector that runs a program on this Mac. */
interface HostDraft { command: string; args: string; env: string; secretEnv: { env: string; secretId: string }[]; cwd: string; workspaceFiles: boolean; consent: boolean }
const emptyHostDraft: HostDraft = { command: '', args: '', env: '', secretEnv: [], cwd: '', workspaceFiles: false, consent: false };
/** Request fields for a host connector: one argument per line, KEY=value env lines, secrets by reference only. */
function hostBody(draft: HostDraft): Record<string, unknown> {
  const env: Record<string, string> = {};
  for (const line of draft.env.split('\n').filter(entry => entry.trim())) {
    const separator = line.indexOf('=');
    if (separator < 1) throw new Error('환경 변수는 한 줄에 하나씩 이름=값 형식으로 쓰세요.');
    env[line.slice(0, separator).trim()] = line.slice(separator + 1);
  }
  const secretEnv = Object.fromEntries(draft.secretEnv.filter(entry => entry.env.trim() && entry.secretId).map(entry => [entry.env.trim(), entry.secretId]));
  return { transport: 'host', auth: 'none', command: draft.command.trim(), args: draft.args.split('\n').filter(entry => entry !== ''), env, secretEnv, cwd: draft.cwd.trim(), workspaceFiles: draft.workspaceFiles, hostConsent: draft.consent };
}

/** Program, literal arguments, non-secret env, secret references, and the explicit unsandboxed-execution consent. */
function HostFields({ draft, sessionId, onChange }: { draft: HostDraft; sessionId?: string; onChange(next: HostDraft): void }) {
  const [secrets, setSecrets] = useState<SecretInfo[]>([]);
  useEffect(() => {
    let disposed = false;
    void request<{ secrets: SecretInfo[] }>(`/api/secrets${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`).then(data => { if (!disposed) setSecrets(data.secrets); }).catch(() => undefined);
    return () => { disposed = true; };
  }, [sessionId]);
  const update = (patch: Partial<HostDraft>) => onChange({ ...draft, ...patch });
  const setSecret = (index: number, patch: Partial<HostDraft['secretEnv'][number]>) => update({ secretEnv: draft.secretEnv.map((entry, position) => position === index ? { ...entry, ...patch } : entry) });
  return <>
    <p className="connector-help">이 Mac에서 프로그램을 직접 실행해 MCP 서버(stdio)로 씁니다. 셸을 거치지 않고 프로그램과 인자를 적힌 그대로 실행합니다.</p>
    <label>프로그램<input required value={draft.command} onChange={event => update({ command: event.target.value })} placeholder="npx 또는 /Applications/…/mcp-server" autoComplete="off" spellCheck={false} /></label>
    <label>인자 (한 줄에 하나)<textarea value={draft.args} onChange={event => update({ args: event.target.value })} placeholder={'-y\n@modelcontextprotocol/server-everything'} spellCheck={false} /></label>
    <label>환경 변수 (한 줄에 하나, 이름=값 · 비밀 값은 넣지 마세요)<textarea value={draft.env} onChange={event => update({ env: event.target.value })} placeholder="LOG_LEVEL=info" spellCheck={false} /></label>
    <fieldset className="connector-fields"><legend>비밀 환경 변수</legend>
      {draft.secretEnv.map((entry, index) => <div className="connector-secret-env" key={index}>
        <input aria-label="환경 변수 이름" value={entry.env} onChange={event => setSecret(index, { env: event.target.value })} placeholder="GITHUB_TOKEN" autoComplete="off" spellCheck={false} />
        <select aria-label="저장된 비밀" value={entry.secretId} onChange={event => setSecret(index, { secretId: event.target.value })}>
          <option value="">비밀 선택</option>
          {secrets.map(secret => <option key={secret.id} value={secret.id}>{secret.name}{secret.sessionId ? ' (이 봇 전용)' : ''}</option>)}
          {entry.secretId && !secrets.some(secret => secret.id === entry.secretId) && <option value={entry.secretId}>(찾을 수 없는 비밀)</option>}
        </select>
        <button type="button" onClick={() => update({ secretEnv: draft.secretEnv.filter((_, position) => position !== index) })}>삭제</button>
      </div>)}
      <button type="button" onClick={() => update({ secretEnv: [...draft.secretEnv, { env: '', secretId: '' }] })}>비밀 환경 변수 추가</button>
      <small>값은 연결할 때만 {SECURE_STORE}에서 읽어 이 프로그램에만 전달되고, 설정·내보내기·봇 응답에는 이름만 남습니다. 비밀은 비밀 저장소에서 먼저 저장하세요. 이 봇 전용 비밀을 고르면 이 연결도 이 봇에서만 쓰입니다.</small>
    </fieldset>
    <label>작업 폴더 (선택, 절대 경로)<input value={draft.cwd} onChange={event => update({ cwd: event.target.value })} placeholder="비워 두면 My-bot 데이터 폴더 안의 전용 폴더" spellCheck={false} /></label>
    <label className="connector-check"><input type="checkbox" checked={draft.workspaceFiles} onChange={event => update({ workspaceFiles: event.target.checked })} />봇 작업 폴더의 파일만 넘기기: 도구의 파일·폴더 경로를 부른 봇의 작업 폴더(/workspace/…) 안으로 제한하고, 호출마다 복사본에서 실행한 뒤 결과 파일만 작업 폴더에 저장합니다.</label>
    <p className="connector-note"><Icon name="warning" size={14} />이 프로그램은 샌드박스 없이 내 Mac 사용자 권한으로 실행되어 파일·네트워크·다른 앱에 접근할 수 있습니다. 믿을 수 있는 프로그램만 추가하세요.</p>
    <label className="connector-check"><input required type="checkbox" checked={draft.consent} onChange={event => update({ consent: event.target.checked })} />이 명령을 이 Mac에서 내 권한으로 실행하는 것에 동의합니다.</label>
  </>;
}
/** Consent for a URL on this Mac (127.0.0.1, localhost, [::1]). */
function LocalUrlConsent({ url, consent, onConsent }: { url: string; consent: boolean; onConsent(value: boolean): void }) {
  if (!isLoopbackUrl(url)) return null;
  return <label className="connector-check"><input required type="checkbox" checked={consent} onChange={event => onConsent(event.target.checked)} />이 Mac에서 실행 중인 로컬 서버({new URL(url).host})에 연결하는 것에 동의합니다. 그 서버는 샌드박스 밖에서 실행됩니다.</label>;
}
const transportOptions = <>
  <option value="http">Streamable HTTP</option><option value="sse">Legacy SSE</option><option value="stdio">격리된 컨테이너 (stdio)</option><option value="host">이 Mac에서 실행 (명령)</option>
</>;

function CustomConnectorForm({ callbackUrl, busy, sessionId, act, onSaved }: { callbackUrl: string; busy: boolean; sessionId?: string; act(action: () => Promise<unknown>): Promise<boolean>; onSaved(): void }) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [transport, setTransport] = useState<ConnectorInfo['transport']>('http');
  const [auth, setAuth] = useState<ConnectorInfo['auth']>('oauth');
  const [credentials, setCredentials] = useState<Record<string, unknown>>({});
  const [image, setImage] = useState('');
  const [command, setCommand] = useState('[]');
  const [consent, setConsent] = useState(false);
  const [host, setHost] = useState<HostDraft>(emptyHostDraft);
  /** Preset and guidance of a ready-made host connector, sent with the command it filled in. */
  const [extras, setExtras] = useState<{ preset: ToolPreset; instructions: string; templateId?: string } | undefined>();
  const [localConsent, setLocalConsent] = useState(false);
  const [formKey, setFormKey] = useState(0);
  return <form onSubmit={event => { event.preventDefault(); void act(async () => {
    let parsed: unknown = [];
    if (transport === 'stdio') { try { parsed = JSON.parse(command); } catch { throw new Error('명령 인자는 JSON 배열이어야 합니다.'); } }
    await request('/api/connectors', 'POST', transport === 'host'
      ? { name, ...hostBody(host), ...extras, sessionId }
      : { name, url, transport, auth: transport === 'stdio' ? 'none' : auth, image, command: parsed, containerConsent: consent, hostConsent: localConsent, ...credentials, sessionId });
    setName(''); setUrl(''); setCredentials({}); setHost(emptyHostDraft); setExtras(undefined); setLocalConsent(false); setFormKey(value => value + 1);
  }).then(ok => { if (ok) onSaved(); }); }}>
    <p className="connector-help">서비스 운영자가 제공한 MCP 주소를 입력하거나, 이 Mac에서 실행할 MCP 서버 명령을 입력하세요. 저장한 뒤 설치됨 탭에서 연결합니다. 채팅에서 봇에게 "○○ MCP 추가해줘"라고 요청해도 됩니다.</p>
    <label>연결 이름<input required maxLength={120} value={name} onChange={event => setName(event.target.value)} placeholder="내 업무 계정" /></label>
    <label>전송 방식<select value={transport} onChange={event => setTransport(event.target.value as ConnectorInfo['transport'])}>{transportOptions}</select></label>
    {transport === 'host' && <div className="connector-actions">{hostConnectorTemplates.filter(template => !template.folderArg).map(template => <button key={template.id} type="button" title={template.description} onClick={() => {
      setName(template.name); setExtras({ preset: template.preset, instructions: template.instructions, templateId: template.id });
      setHost({ ...emptyHostDraft, command: template.command, args: template.args.join('\n'), workspaceFiles: template.workspaceFiles });
    }}>{template.name} 채우기</button>)}</div>}
    {transport === 'stdio' ? <ContainerFields image={image} command={command} consent={consent} onImage={setImage} onCommand={setCommand} onConsent={setConsent} />
      : transport === 'host' ? <HostFields draft={host} sessionId={sessionId} onChange={setHost} /> : <>
      <label>MCP 서비스 URL<input type="url" required value={url} onChange={event => setUrl(event.target.value)} placeholder="https://your-service.example/mcp 또는 http://127.0.0.1:포트/mcp" /></label>
      <LocalUrlConsent url={url} consent={localConsent} onConsent={setLocalConsent} />
      <label>인증<select value={auth} onChange={event => setAuth(event.target.value as ConnectorInfo['auth'])}><option value="oauth">브라우저 OAuth (PKCE)</option><option value="headers">토큰 / 사용자 지정 헤더</option><option value="none">인증 없음</option></select></label>
      <CredentialFields key={`${formKey}-${auth}`} auth={auth} onChange={setCredentials} />
      {auth === 'oauth' && <p className="connector-callback">OAuth 콜백: <code>{callbackUrl}</code></p>}
    </>}
    <button disabled={busy} type="submit">연결 저장</button>
  </form>;
}

function ContainerFields({ image, command, consent, onImage, onCommand, onConsent }: { image: string; command: string; consent: boolean; onImage(value: string): void; onCommand(value: string): void; onConsent(value: boolean): void }) {
  return <>
    <p>Docker가 실행 중이어야 합니다. 이미지는 권한 없는 사용자로, 호스트 마운트·Linux capability 없이, 읽기 전용 루트와 제한된 자원, 네트워크 접근으로 실행됩니다. 호스트 셸 명령은 실행하지 않습니다.</p>
    <label>컨테이너 이미지<input required value={image} onChange={event => onImage(event.target.value)} placeholder="registry/your-mcp-image:tag" /></label>
    <label>명령 인자 (JSON 배열)<textarea value={command} onChange={event => onCommand(event.target.value)} placeholder={'["server", "--stdio"]'} /></label>
    <label className="connector-check"><input required type="checkbox" checked={consent} onChange={event => onConsent(event.target.checked)} />이 이미지를 신뢰하며 네트워크 접근이 있는 격리 컨테이너에서 실행하는 것을 승인합니다.</label>
    <small>명령 인자에 비밀 값을 넣지 마세요. 인증이 필요한 서비스는 {SECURE_STORE}에 저장한 헤더 또는 OAuth를 쓰는 원격 HTTP 연결을 사용하세요.</small>
  </>;
}

function ConfigEditor({ item, sessionId, busy, act, onDone }: { item: ConnectorInfo; sessionId?: string; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onDone(): void }) {
  const [name, setName] = useState(item.name);
  const [url, setUrl] = useState(item.url);
  const [transport, setTransport] = useState(item.transport);
  const [auth, setAuth] = useState(item.auth);
  const [image, setImage] = useState(item.image);
  const [command, setCommand] = useState(JSON.stringify(item.command));
  const [consent, setConsent] = useState(false);
  const [host, setHost] = useState<HostDraft>(item.transport === 'host' ? {
    command: item.executable, args: item.command.join('\n'), env: Object.entries(item.env).map(([key, value]) => `${key}=${value}`).join('\n'),
    secretEnv: item.secretEnv.map(ref => ({ env: ref.env, secretId: ref.secretId })), cwd: item.cwd, workspaceFiles: item.workspaceFiles, consent: false,
  } : emptyHostDraft);
  const [localConsent, setLocalConsent] = useState(false);
  const recipe = connectorCatalog.find(entry => entry.id === item.catalogId)?.recipes.find(entry => entry.id === item.recipeId);
  return <form onSubmit={event => { event.preventDefault(); void act(async () => {
    let parsed: unknown = [];
    if (transport === 'stdio') { try { parsed = JSON.parse(command); } catch { throw new Error('명령 인자는 JSON 배열이어야 합니다.'); } }
    await request(`/api/connectors/${item.id}/config`, 'PUT', transport === 'host' ? { name, ...hostBody(host), sessionId }
      : transport === 'stdio' ? { name, transport, auth: 'none', image, command: parsed, containerConsent: consent } : { name, transport, url, auth, hostConsent: localConsent });
  }).then(ok => { if (ok) onDone(); }); }}>
    <label>연결 이름<input required maxLength={120} value={name} onChange={event => setName(event.target.value)} /></label>
    <label>전송 방식<select value={transport} onChange={event => setTransport(event.target.value as ConnectorInfo['transport'])}>{transportOptions}</select></label>
    {transport === 'stdio'
      ? <ContainerFields image={image} command={command} consent={consent} onImage={setImage} onCommand={setCommand} onConsent={setConsent} />
      : transport === 'host' ? <HostFields draft={host} sessionId={sessionId} onChange={setHost} />
      : <>
        <label>MCP 서비스 URL<input type="url" required value={url} onChange={event => setUrl(event.target.value)} /></label>
        {recipe && url !== recipe.url && <small>카탈로그 권장 주소({recipe.url})와 다릅니다.</small>}
        <LocalUrlConsent url={url} consent={localConsent} onConsent={setLocalConsent} />
        <label>인증<select value={auth} onChange={event => setAuth(event.target.value as ConnectorInfo['auth'])}><option value="oauth">브라우저 OAuth (PKCE)</option><option value="headers">토큰 / 사용자 지정 헤더</option><option value="none">인증 없음</option></select></label>
      </>}
    <small>인증 방식·전송 방식·주소의 출처(호스트)가 바뀌면 모든 계정의 저장된 자격 증명을 삭제하고 다시 인증해야 합니다. 같은 호스트의 경로 변경은 자격 증명을 유지합니다.</small>
    <div className="connector-actions"><button disabled={busy} type="submit">설정 저장</button><button type="button" onClick={onDone}>취소</button></div>
  </form>;
}

function InstructionsEditor({ item, busy, act }: { item: ConnectorInfo; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean> }) {
  const [text, setText] = useState(item.instructions);
  useEffect(() => setText(item.instructions), [item.instructions]);
  return <form onSubmit={event => { event.preventDefault(); void act(() => request(`/api/connectors/${item.id}/instructions`, 'PUT', { instructions: text })); }}>
    <label>이 커넥터 사용 지침<textarea maxLength={connectorInstructionLimit} value={text} onChange={event => setText(event.target.value)} placeholder="예: 기본 프로젝트는 Platform 팀을 사용하고, 이슈 제목은 한국어로 작성." /></label>
    <small>{text.length}/{connectorInstructionLimit}자 · 이 커넥터의 도구를 현재 봇이 실제로 쓸 수 있을 때만 모델에 전달됩니다. 지침은 꺼진 도구·계정을 켜거나 승인을 건너뛰지 못합니다.</small>
    <button disabled={busy || text === item.instructions} type="submit">지침 저장</button>
  </form>;
}

/** One status row per account: name, state, and one-click reconnect/disconnect; token problems can be fixed inline. */
function AccountStatusRow({ item, account, recipe, connectors, sessionId, busy, act, onReload }: { item: ConnectorInfo; account: ConnectorAccount; recipe?: ConnectorRecipe; connectors: ConnectorInfo[]; sessionId?: string; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onReload(): Promise<void> }) {
  const { flow, setFlow, start, cancel } = useConnectFlow(connectors, onReload);
  const [token, setToken] = useState('');
  const reconnect = () => void start(async () => ({ connector: await request<ConnectorInfo>(`/api/connectors/${item.id}/connect`, 'POST', { accountId: account.id, sessionId }), accountId: account.id }));
  const working = flow.phase === 'working' || flow.phase === 'waiting';
  const authProblem = (flow.phase === 'failed' && flow.kind === 'auth') || (flow.phase === 'idle' && account.errorKind === 'auth');
  const canPasteToken = item.catalogId !== null && recipe?.auth === 'headers' && item.auth === 'headers';
  const name = account.identity || account.label;
  const detail = account.status === 'connected' ? `도구 ${account.availableTools.length}개 사용 가능` : account.status === 'authorization-required' ? '브라우저에서 로그인을 마치면 연결됩니다.' : account.status === 'error' ? account.message : account.hasCredentials || item.auth === 'none' ? '앱을 다시 시작하면 다시 연결해야 할 수 있습니다.' : '아직 로그인하지 않았습니다.';
  return <li className="connector-account-row">
    <div className="connector-account-main">
      <div className="connector-account-text"><strong>{name}{account.identity && account.label !== account.identity && <small> · {account.label}</small>}</strong><small className="connector-detail">{detail}</small></div>
      <StatusChip status={account.status} hasCredentials={account.hasCredentials || item.auth === 'none'} />
      <div className="connector-account-actions">
        <button type="button" className={account.status === 'connected' ? undefined : 'gk-primary'} disabled={busy || working || !item.enabled || !account.enabled} onClick={reconnect}>{working ? <Icon name="loading" size={14} /> : null}{account.status === 'connected' ? '다시 연결' : item.auth === 'none' ? '연결' : item.auth === 'oauth' || !account.hasCredentials ? '로그인' : '다시 연결'}</button>
        {(account.hasCredentials || account.status !== 'disconnected') && <button type="button" disabled={busy || working} onClick={() => { if (window.confirm(`${name} 연결을 해제하고 저장된 로그인 정보를 지울까요?`)) void act(() => request(`/api/connectors/${item.id}/disconnect`, 'POST', { accountId: account.id })); }}>연결 해제</button>}
      </div>
    </div>
    {account.status === 'authorization-required' && account.authorizationUrl && flow.phase === 'idle' && <p className="connector-help"><a href={account.authorizationUrl} target="_blank" rel="noopener noreferrer">로그인 창 열기</a> — 로그인 페이지 주소가 예상한 서비스인지 확인한 뒤 진행하세요.</p>}
    {flow.phase !== 'idle' && flow.phase !== 'done' && <FlowStatus flow={flow} onCancel={() => void cancel()} onRetry={reconnect} />}
    {flow.phase === 'done' && <p className="connector-help" role="status"><Icon name="check-circle" size={14} /> 다시 연결되었습니다.</p>}
    {authProblem && canPasteToken && recipe && <form className="connect-body" onSubmit={event => { event.preventDefault(); if (tokenReady(token)) void start(() => request<ConnectorConnectResult>('/api/connectors/connect', 'POST', { connectorId: item.id, accountId: account.id, token, sessionId })).then(() => setToken('')); }}>
      <p className="connector-help">새 토큰을 붙여넣으면 바로 다시 연결합니다.{recipe.token && <> <a href={recipe.token.url} target="_blank" rel="noopener noreferrer">토큰 만들기</a></>}</p>
      <TokenInput recipe={recipe} value={token} onChange={setToken} />
      <div className="connector-actions"><button type="submit" className="gk-primary" disabled={!tokenReady(token) || working}>연결</button><button type="button" onClick={() => setFlow({ phase: 'idle' })}>닫기</button></div>
    </form>}
  </li>;
}

/** Rarely needed controls: renaming, replacing raw credentials, removing an account. */
function AccountAdvanced({ item, account, callbackUrl, busy, act }: { item: ConnectorInfo; account: ConnectorAccount; callbackUrl: string; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean> }) {
  const [mode, setMode] = useState<'none' | 'rename' | 'credentials'>('none');
  const [label, setLabel] = useState(account.label);
  const [identity, setIdentity] = useState(account.identity);
  const [replacement, setReplacement] = useState<Record<string, unknown>>({});
  const recipe = connectorCatalog.find(entry => entry.id === item.catalogId)?.recipes.find(entry => entry.id === item.recipeId);
  const base = `/api/connectors/${item.id}/accounts/${account.id}`;
  return <li className="connector-account">
    <div className="connector-title"><strong>{account.label}{account.identity && <small> · {account.identity}</small>}</strong><span>{account.hasCredentials ? `${SECURE_STORE}에 로그인 정보 저장됨` : '저장된 로그인 정보 없음'}</span></div>
    <div className="connector-actions">
      <button type="button" disabled={busy} onClick={() => setMode(mode === 'rename' ? 'none' : 'rename')}>이름 변경</button>
      {item.auth !== 'none' && <button type="button" disabled={busy} onClick={() => { setMode(mode === 'credentials' ? 'none' : 'credentials'); setReplacement({}); }}>자격 증명 직접 교체</button>}
      {item.accounts.length > 1 && <button type="button" disabled={busy} onClick={() => { if (window.confirm(`${account.label} 계정과 저장된 자격 증명을 삭제할까요?`)) void act(() => request(base, 'DELETE')); }}>계정 삭제</button>}
    </div>
    {mode === 'rename' && <form onSubmit={event => { event.preventDefault(); void act(() => request(base, 'PATCH', { label, identity })).then(ok => { if (ok) setMode('none'); }); }}>
      <label>계정 이름 (봇이 계정을 고를 때 사용)<input required maxLength={80} value={label} onChange={event => setLabel(event.target.value)} /></label>
      <label>계정 식별 정보 (선택)<input maxLength={200} value={identity} onChange={event => setIdentity(event.target.value)} /></label>
      <button disabled={busy}>저장</button>
    </form>}
    {mode === 'credentials' && <form onSubmit={event => { event.preventDefault(); void act(() => request(`/api/connectors/${item.id}/credentials`, 'PUT', { accountId: account.id, ...replacement })).then(ok => { if (ok) setMode('none'); }); }}>
      <CredentialFields auth={item.auth} recipe={recipe?.auth === item.auth ? recipe : undefined} onChange={setReplacement} />
      {item.auth === 'oauth' && <p className="connector-callback">OAuth 콜백: <code>{callbackUrl}</code></p>}
      <button disabled={busy}>안전하게 교체</button>
    </form>}
  </li>;
}

function AddAccount({ item, callbackUrl, busy, act, onDone }: { item: ConnectorInfo; callbackUrl: string; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onDone(): void }) {
  const [label, setLabel] = useState('');
  const [credentials, setCredentials] = useState<Record<string, unknown>>({});
  return <form className="connect-body" onSubmit={event => { event.preventDefault(); void act(() => request(`/api/connectors/${item.id}/accounts`, 'POST', { label, ...credentials })).then(ok => { if (ok) onDone(); }); }}>
    <label>계정 이름 (선택)<input maxLength={80} value={label} onChange={event => setLabel(event.target.value)} placeholder="예: 개인" /></label>
    <CredentialFields auth={item.auth} onChange={setCredentials} />
    {item.auth === 'oauth' && <p className="connector-callback">OAuth 콜백: <code>{callbackUrl}</code></p>}
    <button disabled={busy}>계정 추가</button>
    <small>추가한 뒤 계정 줄의 "로그인"을 누르세요.</small>
  </form>;
}

function InstalledConnector({ item, connectors, scope, sessionId, callbackUrl, busy, act, onReload }: { item: ConnectorInfo; connectors: ConnectorInfo[]; scope: 'global' | 'bot'; sessionId?: string; callbackUrl: string; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onReload(): Promise<void> }) {
  const [panel, setPanel] = useState<'none' | 'permissions' | 'add' | 'more'>('none');
  const [editing, setEditing] = useState(false);
  const [vault, setVault] = useState(false);
  const entry = catalogEntryFor(item);
  const recipe = entry?.recipes.find(candidate => candidate.id === item.recipeId);
  const current = presetOf(item);
  const recommended = entry?.recommendedPreset;
  const connected = item.accounts.filter(account => account.status === 'connected').length;
  const perBot = scope === 'bot' && Boolean(sessionId);
  const show = (next: typeof panel) => setPanel(panel === next ? 'none' : next);
  return <article className="connector-card connector-installed">
    <div className="connector-installed-row">
      <ServiceTile entry={entry} name={item.name} />
      <div className="connector-installed-text"><strong>{item.name}</strong><small>{item.tools.length ? `도구 ${item.tools.filter(tool => tool.enabled).length}/${item.tools.length}개 켜짐 · 권한: ${current ? toolPresetLabels[current] : '사용자 지정'}` : '연결하면 도구가 나타납니다'}{item.owner ? ' · 플러그인 패키지가 관리' : ''}{item.botOnly ? ' · 켠 봇에서만 사용' : ''}</small></div>
      <StatusChip status={item.status} hasCredentials={item.hasCredentials || item.auth === 'none'} />
    </div>
    {item.local && <div className="connector-local">
      <span className="gk-badge warn"><Icon name="laptop" size={12} />{item.transport === 'host' ? '이 Mac에서 실행' : '이 Mac의 로컬 서버'}</span>
      <code className="connector-address">{item.transport === 'host' ? formatCommandLine(item.executable, item.command) : item.url}</code>
      {item.transport === 'host' && (Object.keys(item.env).length > 0 || item.secretEnv.length > 0) && <small className="connector-help">환경 변수: {[...Object.keys(item.env), ...item.secretEnv.map(ref => `${ref.env} (비밀 "${ref.name ?? '삭제됨'}")`)].join(', ')}</small>}
      {item.transport === 'host' && <small className="connector-help">샌드박스 없이 내 Mac 사용자 권한으로 실행됩니다.</small>}
    </div>}
    {!item.enabled && <p className="connector-help">이 연결은 꺼져 있습니다. "더 보기"에서 켤 수 있습니다.</p>}
    {recommended && item.tools.length > 0 && current !== recommended && <div className="connector-recommend">
      <Icon name="shield-check" size={16} />
      <span>권장 권한: <strong>{toolPresetLabels[recommended]}</strong>. {toolPresetDescriptions[recommended]}</span>
      <button type="button" disabled={busy} onClick={() => void act(() => request(`/api/connectors/${item.id}/preset`, 'PUT', { preset: recommended }))}>권장 설정 적용</button>
    </div>}
    <ul className="connector-accounts">{item.accounts.map(account => <AccountStatusRow key={account.id} item={item} account={account} recipe={recipe} connectors={connectors} sessionId={sessionId} busy={busy} act={act} onReload={onReload} />)}</ul>
    <div className="connector-actions">
      {item.auth !== 'none' && item.transport !== 'stdio' && <button type="button" aria-expanded={panel === 'add'} onClick={() => show('add')}><Icon name="person-add" size={14} />계정 추가</button>}
      <button type="button" aria-expanded={panel === 'permissions'} onClick={() => show('permissions')}><Icon name="shield" size={14} />권한</button>
      <button type="button" aria-expanded={panel === 'more'} onClick={() => show('more')}><Icon name="more" size={14} />더 보기</button>
    </div>
    {panel === 'permissions' && <PermissionPanel item={item} entry={entry} scope={scope} sessionId={sessionId} busy={busy} act={act} />}
    {panel === 'add' && (entry && recipe && item.catalogId
      ? <ConnectCard entry={entry} recipes={[recipe]} target={{ connectorId: item.id }} connectors={connectors} callbackUrl={callbackUrl} sessionId={sessionId} scope={scope} busy={busy} act={act} onReload={onReload} onFinish={() => setPanel('none')} />
      : <AddAccount item={item} callbackUrl={callbackUrl} busy={busy} act={act} onDone={() => setPanel('none')} />)}
    {panel === 'more' && <div className="connector-more">
      <label className="connector-check"><input type="checkbox" checked={perBot ? item.sessionEnabled !== false : item.enabled} disabled={busy} onChange={event => void act(() => request(`/api/connectors/${item.id}`, 'PATCH', { enabled: event.target.checked, ...(perBot ? { sessionId } : {}) }))} />{perBot ? '이 봇에서 사용' : '모든 봇에서 사용'}</label>
      {item.accounts.map(account => <label key={account.id} className="connector-check"><input type="checkbox" disabled={busy} checked={perBot ? account.sessionEnabled !== false : account.enabled} onChange={event => void act(() => request(`/api/connectors/${item.id}/accounts/${account.id}`, 'PATCH', { enabled: event.target.checked, ...(perBot ? { sessionId } : {}) }))} />{account.identity || account.label} 계정 {perBot ? '이 봇에서 사용' : '사용'}</label>)}
      {item.botOnly && <p className="connector-help">봇이 채팅에서 추가했거나 봇 전용 비밀을 쓰는 연결이라, 켠 봇에서만 쓰입니다. <button type="button" className="text-button" disabled={busy} onClick={() => void act(() => request(`/api/connectors/${item.id}/scope`, 'PUT', { botOnly: false }))}>모든 봇에서 쓰기</button></p>}
      <details><summary>사용 지침{item.instructions ? ' (설정됨)' : ''}</summary><InstructionsEditor item={item} busy={busy} act={act} /></details>
      <details><summary>계정 관리</summary><ul className="connector-accounts">{item.accounts.map(account => <AccountAdvanced key={account.id} item={item} account={account} callbackUrl={callbackUrl} busy={busy} act={act} />)}</ul></details>
      <details><summary>기술 정보</summary><dl className="catalog-facts">
        <dt>{item.transport === 'host' ? '명령' : '주소'}</dt><dd><code>{item.transport === 'host' ? formatCommandLine(item.executable, item.command) : item.transport === 'stdio' ? `${item.image} ${JSON.stringify(item.command)}` : item.url}</code></dd>
        {item.transport === 'host' && <>
          {Object.keys(item.env).length > 0 && <><dt>환경 변수</dt><dd><code>{Object.entries(item.env).map(([key, value]) => `${key}=${value}`).join(' ')}</code></dd></>}
          {item.secretEnv.length > 0 && <><dt>비밀 환경 변수</dt><dd>{item.secretEnv.map(ref => `${ref.env} ← ${ref.name ?? '(삭제된 비밀)'}`).join(', ')}</dd></>}
          <dt>작업 폴더</dt><dd>{item.cwd ? <code>{item.cwd}</code> : 'My-bot 데이터 폴더 안의 전용 폴더'}</dd>
        </>}
        <dt>방식</dt><dd>{item.transport} · {authLabels[item.auth]}{entry ? ` · 카탈로그: ${entry.name}` : ' · 직접 추가'}</dd>
        {entry && <><dt>공식 문서</dt><dd><a href={entry.docsUrl} target="_blank" rel="noopener noreferrer">{entry.docsUrl}</a></dd></>}
      </dl></details>
      <div className="connector-actions">
        {item.templateId === 'obsidian' && <button type="button" disabled={busy} aria-expanded={vault} onClick={() => { setVault(!vault); setEditing(false); }}>볼트 바꾸기</button>}
        <button type="button" disabled={busy} onClick={() => { setEditing(!editing); setVault(false); }}>설정 편집</button>
        <a className="connector-button" href={`/api/connectors/export?id=${encodeURIComponent(item.id)}`} download={`${item.name}.mcp.json`}>내보내기</a>
        <button type="button" disabled={busy || Boolean(item.owner)} title={item.owner ? '플러그인 패키지에서 제거하세요.' : undefined} onClick={() => { if (window.confirm(`${item.name} 연결과 모든 계정의 저장된 로그인 정보를 삭제할까요?`)) void act(() => request(`/api/connectors/${item.id}`, 'DELETE')); }}>제거</button>
      </div>
      {vault && <ObsidianSetup connectors={connectors} target={item} sessionId={sessionId} busy={busy} act={act} onBack={() => setVault(false)} onDone={() => setVault(false)} />}
      {editing && <ConfigEditor item={item} sessionId={sessionId} busy={busy} act={act} onDone={() => setEditing(false)} />}
    </div>}
    {connected === 0 && item.accounts.length > 1 && <small className="connector-help">계정 {item.accounts.length}개 중 연결된 계정이 없습니다.</small>}
  </article>;
}

function ImportExport({ busy, act, onImported }: { busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onImported(): void }) {
  const [text, setText] = useState('');
  const [items, setItems] = useState<ConnectorImportItem[] | null>(null);
  const [consent, setConsent] = useState(false);
  const [hostConsent, setHostConsent] = useState(false);
  const parse = () => { try { return JSON.parse(text) as unknown; } catch { throw new Error('JSON 형식이 올바르지 않습니다.'); } };
  const actionLabels: Record<ConnectorImportItem['action'], string> = { create: '추가', duplicate: '이미 있음', rejected: '거부' };
  return <div>
    <p className="connector-help">Claude Code(.mcp.json)·Claude Desktop 등에서 쓰는 <code>{'{"mcpServers": {…}}'}</code> 형식을 지원합니다. 내보내기에는 자격 증명·계정 정보·비밀 값이 포함되지 않고(비밀 환경 변수는 이름만), 가져올 때 헤더 값은 무시되므로 계정 인증을 다시 해야 합니다. <code>docker run</code> 형식은 격리 컨테이너로, npx 같은 명령은 "이 Mac에서 실행" 연결로 가져오며 둘 다 동의가 필요합니다. 비밀처럼 보이는 env 값은 가져오지 않습니다.</p>
    <div className="connector-actions">
      <a className="connector-button" href="/api/connectors/export" download="my-bot.mcp.json">전체 내보내기 (.json)</a>
      <button disabled={busy} onClick={() => void act(async () => setText(JSON.stringify(await request('/api/connectors/export'), null, 2)))}>내보낸 JSON 보기</button>
    </div>
    <label>MCP 설정 JSON<textarea className="connector-json" value={text} onChange={event => { setText(event.target.value); setItems(null); }} placeholder={'{\n  "mcpServers": {\n    "linear": { "type": "http", "url": "https://mcp.linear.app/mcp" }\n  }\n}'} /></label>
    <label className="connector-check"><input type="file" accept="application/json,.json" onChange={event => { const file = event.target.files?.[0]; if (file) void file.text().then(value => { setText(value); setItems(null); }); }} />파일에서 불러오기</label>
    <div className="connector-actions"><button disabled={busy || !text.trim()} onClick={() => void act(async () => setItems((await request<{ items: ConnectorImportItem[] }>('/api/connectors/import', 'POST', { config: parse(), containerConsent: consent, hostConsent })).items))}>미리보기</button></div>
    {items && <>
      <table className="connector-import"><thead><tr><th>이름</th><th>주소</th><th>인증</th><th>결과</th></tr></thead><tbody>{items.map((item, index) => <tr key={index}><td>{item.name}</td><td className="connector-address">{item.address ?? '-'}</td><td>{item.auth ? authLabels[item.auth] : '-'}{item.needsCredentials ? ' · 인증 필요' : ''}</td><td>{actionLabels[item.action]}{item.reason ? ` — ${item.reason}` : ''}</td></tr>)}</tbody></table>
      {items.some(item => item.transport === 'stdio' && item.action === 'create') && <label className="connector-check"><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />가져오는 컨테이너 이미지를 신뢰하며 격리 컨테이너 실행을 승인합니다.</label>}
      {items.some(item => item.action === 'create' && (item.transport === 'host' || isLoopbackUrl(item.address ?? ''))) && <label className="connector-check"><input type="checkbox" checked={hostConsent} onChange={event => setHostConsent(event.target.checked)} />위 명령을 이 Mac에서 샌드박스 없이 내 권한으로 실행하거나 이 Mac의 로컬 서버에 연결하는 것에 동의합니다.</label>}
      <button disabled={busy || !items.some(item => item.action === 'create')} onClick={() => void act(async () => { await request('/api/connectors/import', 'POST', { config: parse(), apply: true, containerConsent: consent, hostConsent }); setItems(null); setText(''); }).then(ok => { if (ok) onImported(); })}>{items.filter(item => item.action === 'create').length}개 가져오기</button>
    </>}
  </div>;
}

/** A connector a bot added from chat that still needs the user: a browser login, or a token typed here (never into the chat). */
function ConnectorChatCardView({ card, sessionId, onChange }: { card: ConnectorChatCard; sessionId: string; onChange(): void }) {
  const [token, setToken] = useState('');
  const [headerName, setHeaderName] = useState('Authorization');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const recipe = card.catalogId ? connectorCatalog.find(entry => entry.id === card.catalogId)?.recipes.find(entry => entry.id === card.recipeId) : undefined;
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await action(); onChange(); } catch (reason) { setError(reason instanceof Error ? reason.message : '작업에 실패했습니다.'); } finally { setBusy(false); }
  };
  const restartLogin = () => void run(async () => {
    const connector = await request<ConnectorInfo>(`/api/connectors/${card.connectorId}/connect`, 'POST', { accountId: card.accountId, sessionId });
    const url = connector.accounts.find(entry => entry.id === card.accountId)?.authorizationUrl;
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  });
  const saveToken = () => void run(async () => {
    if (recipe?.auth === 'headers') await request('/api/connectors/connect', 'POST', { connectorId: card.connectorId, accountId: card.accountId, token, sessionId });
    else {
      await request(`/api/connectors/${card.connectorId}/credentials`, 'PUT', { accountId: card.accountId, headers: { [headerName.trim()]: token } });
      await request(`/api/connectors/${card.connectorId}/connect`, 'POST', { accountId: card.accountId, sessionId });
    }
    setToken('');
  });
  const deviceTarget = useMemo(() => ({ connectorId: card.connectorId }), [card.connectorId]);
  const deviceApproved = useCallback((flowId: string) => void run(() => request('/api/connectors/connect', 'POST', { connectorId: card.connectorId, accountId: card.accountId, source: 'device', flowId, sessionId })), [card.connectorId, card.accountId, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps
  return <section className="connector-card connector-chat-card" aria-label={`${card.name} 연결`}>
    <div className="connector-installed-row">
      <ServiceTile entry={connectorCatalog.find(entry => entry.id === card.catalogId)} name={card.name} small />
      <div className="connector-installed-text"><strong>{card.needs === 'login' || recipe?.device ? `${card.name} 로그인이 필요합니다` : `${card.name} 자격 증명이 필요합니다`}</strong><small>봇이 추가한 연결입니다. 마치면 다음 메시지부터 봇이 이 도구를 쓸 수 있습니다.</small></div>
      <button type="button" className="gk-icon-button" aria-label="닫기" title="닫기" onClick={() => void run(() => request(`/api/connectors/chat/${card.connectorId}?sessionId=${encodeURIComponent(sessionId)}`, 'DELETE'))}><Icon name="close" size={14} /></button>
    </div>
    {card.status === 'error' && card.message && <p className="connector-help connector-detail">{card.message}</p>}
    {card.needs === 'login' && <div className="connector-actions">
      {card.authorizationUrl ? <a className="connector-button gk-primary" href={card.authorizationUrl} target="_blank" rel="noopener noreferrer">로그인 창 열기</a>
        : <button type="button" className="gk-primary" disabled={busy} onClick={restartLogin}>로그인 시작</button>}
      <small className="connector-help">로그인 페이지 주소가 예상한 서비스인지 확인한 뒤 진행하세요.</small>
    </div>}
    {card.needs === 'credential' && recipe?.device && <div className="connect-body"><DeviceLogin name={card.name} target={deviceTarget} disabled={busy} onApproved={deviceApproved} /></div>}
    {card.needs === 'credential' && !recipe?.device && (card.auth === 'headers' ? <form className="connect-body" onSubmit={event => { event.preventDefault(); if (tokenReady(token)) saveToken(); }}>
      {recipe ? <TokenInput recipe={recipe} value={token} onChange={setToken} /> : <>
        <label>헤더 이름<input value={headerName} onChange={event => setHeaderName(event.target.value)} autoComplete="off" /></label>
        <label>헤더 값<input type="password" value={token} onChange={event => setToken(event.target.value)} placeholder="Bearer your-token" autoComplete="new-password" /></label>
      </>}
      {recipe?.token && <a href={recipe.token.url} target="_blank" rel="noopener noreferrer">토큰 만들기</a>}
      <small>값은 {SECURE_STORE}에만 저장되고 봇과 채팅에는 전달되지 않습니다.</small>
      <div className="connector-actions"><button type="submit" className="gk-primary" disabled={busy || !tokenReady(token)}>저장하고 연결</button></div>
    </form> : <p className="connector-help">이 서비스는 직접 만든 OAuth 앱(Client ID)이 필요합니다. 플러그인 &gt; 설치됨에서 이 연결의 "계정 관리"를 열어 입력하세요.</p>)}
    {error && <p className="connector-error" role="alert">{error}</p>}
  </section>;
}
/** Connector cards for this conversation, polled like approvals. */
export function ConnectorChatCards({ sessionId }: { sessionId: string }) {
  const [cards, setCards] = useState<ConnectorChatCard[]>([]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let disposed = false;
    const reload = () => { void request<{ cards: ConnectorChatCard[] }>(`/api/connectors/chat?sessionId=${encodeURIComponent(sessionId)}`).then(data => { if (!disposed) setCards(data.cards); }).catch(() => undefined); };
    reload();
    const timer = setInterval(reload, 3000);
    return () => { disposed = true; clearInterval(timer); };
  }, [sessionId, revision]);
  return <>{cards.map(card => <ConnectorChatCardView key={card.connectorId} card={card} sessionId={sessionId} onChange={() => setRevision(value => value + 1)} />)}</>;
}

export type ConnectorView = 'catalog' | 'installed' | 'custom' | 'transfer' | 'plugins';
/** Connector surfaces hosted by the Plugins modal; the modal owns navigation between views. */
export function ConnectorsPanel({ sessionId, view, onView, onGoogle }: { sessionId?: string; view: ConnectorView; onView(view: ConnectorView): void; onGoogle?(): void }) {
  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [callbackUrl, setCallbackUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<'global' | 'bot'>('global');
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const load = useCallback(async () => {
    const data = await request<{ connectors: ConnectorInfo[]; callbackUrl: string }>(`/api/connectors${query}`);
    setConnectors(data.connectors); setCallbackUrl(data.callbackUrl);
  }, [query]);
  useEffect(() => {
    let disposed = false;
    const reload = () => { void request<{ connectors: ConnectorInfo[]; callbackUrl: string }>(`/api/connectors${query}`).then(data => { if (!disposed) { setConnectors(data.connectors); setCallbackUrl(data.callbackUrl); } }).catch(reason => { if (!disposed) setError(reason.message); }); };
    reload();
    const timer = setInterval(reload, 4000);
    return () => { disposed = true; clearInterval(timer); };
  }, [query]);
  const act = useCallback(async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true); setError('');
    try { await action(); await load(); return true; } catch (reason) { setError(reason instanceof Error ? reason.message : '작업에 실패했습니다.'); return false; }
    finally { setBusy(false); }
  }, [load]);
  const connected = connectors.filter(item => item.status === 'connected').length;
  const attention = connectors.filter(item => item.status !== 'connected').length;
  return <section className="connections-panel" aria-label="연결된 앱">
    {error && <p className="connector-error" role="alert">{error}</p>}
    {view === 'catalog' && <Catalog connectors={connectors} callbackUrl={callbackUrl} sessionId={sessionId} scope={scope} busy={busy} act={act} onReload={load} onInstalled={() => onView('installed')} onGoogle={onGoogle} />}
    {view === 'custom' && <CustomConnectorForm callbackUrl={callbackUrl} busy={busy} sessionId={sessionId} act={act} onSaved={() => onView('installed')} />}
    {view === 'transfer' && <ImportExport busy={busy} act={act} onImported={() => onView('installed')} />}
    {view === 'plugins' && <PluginsPanel onChanged={() => void load()} />}
    {view === 'installed' && <>
      <div className="connector-installed-head"><strong>연결됨 {connected}개{attention ? ` · 확인 필요 ${attention}개` : ''}</strong><span className="gk-spacer" /><label className="connector-scope">적용 범위<select value={scope} onChange={event => setScope(event.target.value as 'global' | 'bot')}><option value="global">모든 봇</option><option value="bot" disabled={!sessionId}>현재 봇만</option></select></label><button type="button" className="gk-icon-button" disabled={busy} aria-label="상태 새로고침" title="상태 새로고침" onClick={() => void act(load)}><Icon name="refresh" size={16} /></button></div>
      {!connectors.length && <div className="gk-empty"><Icon name="plug" size={24} /><p>연결된 앱이 없습니다.</p><button type="button" onClick={() => onView('catalog')}>앱 둘러보기</button></div>}
      {connectors.map(item => <InstalledConnector key={item.id} item={item} connectors={connectors} scope={scope} sessionId={sessionId} callbackUrl={callbackUrl} busy={busy} act={act} onReload={load} />)}
    </>}
  </section>;
}
