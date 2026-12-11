import { useCallback, useEffect, useRef, useState } from 'react';
import { DOORAY_MESSENGER_SCOPES, type DoorayAccountInfo, type DoorayStatus, type DoorayStreamStatus } from '../../shared/dooray';
import type { MailReprocessResult } from '../../shared/mail-results';
import type { ProductBot } from '../../shared/product';
import { openActivity } from './activity';
import { SECURE_STORE, THIS_COMPUTER } from './platform';
import { Icon } from './Icon';
import { InboxProviderSwitch } from './InboxProviderSwitch';
import { MailResultsNotice } from './MailResultsNotice';
import { api, errorMessage } from './use-session';
import './connectors.css';
import './google-panel.css';
import './dooray-panel.css';

const json = (method: string, body?: unknown): RequestInit => body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
const GOV_BASE_URL = 'https://api.gov-dooray.com';
const pollChoices = [1, 3, 5, 10, 15, 30, 60];
const statusChips: Record<DoorayAccountInfo['status'], { label: string; tone: string }> = {
  connected: { label: '연결됨', tone: 'ok' }, auth_failed: { label: '토큰 다시 등록 필요', tone: 'warn' },
};
const ALERT_SWITCHES = [
  { field: 'deliverTasks', label: '업무', hint: '배정·참조된 새 업무 · 새 댓글 · 멘션' },
  { field: 'deliverMessenger', label: '메신저', hint: '새 메시지 (범위는 아래에서 선택)' },
  { field: 'deliverMail', label: '메일', hint: '새 메일의 보낸 사람 · 제목 · 미리보기' },
] as const;
const when = (value: string | null) => value ? new Date(value).toLocaleString() : '';

/** Base URL + optional tenant + masked token; the token goes straight to the server (Keychain). */
function TokenForm({ initial, onSaved, onCancel }: { initial?: DoorayAccountInfo; onSaved(status: DoorayStatus): void; onCancel?(): void }) {
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? '');
  const [tenant, setTenant] = useState(initial?.webUrl ?? '');
  const [token, setToken] = useState('');
  const [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    setSaving(true); setError('');
    try {
      const status = await api<DoorayStatus>('/api/dooray/account', json('PUT', { baseUrl: baseUrl.trim() || undefined, tenant: tenant.trim(), token: token.trim() }));
      setToken('');
      onSaved(status);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setSaving(false); }
  };
  return <form className="google-client-form" onSubmit={event => { event.preventDefault(); if (token.trim() && tenant.trim() && !saving) void save(); }}>
    <label>회사 두레이 주소 (필수)
      <input value={tenant} onChange={event => setTenant(event.target.value)} placeholder="https://mycompany.dooray.com" autoComplete="off" spellCheck={false} />
      <small className="connect-hint">브라우저의 두레이 주소 그대로 입력 (예: https://kist.gov-dooray.com) → 메일 읽기·로그인에 사용</small>
    </label>
    <label className="connect-token">인증 토큰
      <span className="connect-token-field">
        <input type={visible ? 'text' : 'password'} value={token} onChange={event => setToken(event.target.value)} placeholder="인증 토큰" autoComplete="new-password" spellCheck={false} />
        <button type="button" className="gk-icon-button" onClick={() => setVisible(!visible)} aria-label={visible ? '토큰 가리기' : '토큰 보기'} title={visible ? '토큰 가리기' : '토큰 보기'}><Icon name={visible ? 'eye-closed' : 'eye'} size={16} /></button>
      </span>
    </label>
    <details className="connector-details"><summary>API 주소 (공공 클라우드 등)</summary>
      <label>API 주소
        <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="https://api.dooray.com" autoComplete="off" spellCheck={false} />
        <small className="connect-hint">비우면 회사 주소로 자동 설정: *.dooray.com → https://api.dooray.com · *.gov-dooray.com → <button type="button" className="link-button" onClick={() => setBaseUrl(GOV_BASE_URL)}>{GOV_BASE_URL}</button></small>
      </label>
    </details>
    {error && <p className="connector-error" role="alert">{error}</p>}
    <div className="connector-actions">
      <button type="submit" className="gk-primary" disabled={!token.trim() || !tenant.trim() || saving}>{saving ? <><Icon name="loading" size={14} />확인하는 중…</> : '확인 후 연결'}</button>
      {onCancel && <button type="button" onClick={onCancel} disabled={saving}>취소</button>}
    </div>
    <p className="connector-note"><Icon name="lock" size={14} /><span>저장 위치: {THIS_COMPUTER}의 {SECURE_STORE} (다시 표시되지 않음)</span></p>
  </form>;
}

function ConnectCard({ onSaved }: { onSaved(status: DoorayStatus): void }) {
  return <article className="connector-card connect-card">
    <div><h3>두레이 계정 연결</h3><p className="connector-help">인증 토큰 1개로 업무 · 메신저 · 캘린더 연결</p></div>
    <ol className="connect-steps google-steps">
      <li><span className="connect-step-title">인증 토큰 만들기</span>
        <ul><li>두레이 웹 → <strong>설정</strong> → <strong>API</strong> → <strong>인증 토큰</strong> → 새 토큰 복사</li><li>※ 내 계정 권한으로 동작 → 공유 금지</li></ul>
      </li>
      <li><span className="connect-step-title">토큰 입력</span><TokenForm onSaved={onSaved} /></li>
    </ol>
  </article>;
}

function StreamLine({ label, stream }: { label: string; stream: DoorayStreamStatus }) {
  const text = stream.state === 'off' ? '꺼짐'
    : stream.state === 'idle' ? '곧 첫 확인'
    : stream.state === 'error' ? stream.error ?? '확인 실패'
    : stream.delivered ? `${when(stream.lastPolledAt)} 확인 · ${stream.delivered}건 전달` : `${when(stream.lastPolledAt)} 확인 · 새 항목 없음`;
  return <li className={`dooray-stream ${stream.state}`}>
    <Icon name={stream.state === 'error' ? 'warning' : stream.state === 'ok' ? 'check-circle' : 'clock'} size={14} />
    <span><strong>{label}</strong> {text}{stream.state === 'error' && stream.lastPolledAt ? <small> · {when(stream.lastPolledAt)}</small> : null}</span>
  </li>;
}

function AccountCard({ account, bots, sessionId, busy, act, onStatus, onBots, onError }: { account: DoorayAccountInfo; bots: ProductBot[]; sessionId: string | null; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onStatus(status: DoorayStatus): void; onBots(): void; onError(message: string): void }) {
  const [replacing, setReplacing] = useState(account.status === 'auth_failed');
  const [editingAddress, setEditingAddress] = useState(!account.webUrl);
  const [address, setAddress] = useState(account.webUrl ?? '');
  const chip = statusChips[account.status];
  const routeMissing = account.routeSessionId !== null && !bots.some(bot => bot.id === account.routeSessionId);
  const mailRouteMissing = account.mailRouteSessionId !== null && !bots.some(bot => bot.id === account.mailRouteSessionId);
  const inbox = bots.find(bot => bot.profile.inbox);
  const routed = !!(account.routeSessionId ?? account.mailRouteSessionId) || account.inboxPending !== null;
  const settings = (body: Record<string, unknown>) => act(() => api('/api/dooray/settings', json('PUT', body)));
  const saveAddress = async () => { if (await settings({ tenant: address.trim() })) setEditingAddress(false); };
  const reprocess = () => void act(async () => {
    const result = await api<MailReprocessResult>('/api/dooray/mail/reprocess', json('POST'));
    if (result.held) onError(`${result.requeued}건 다시 전달 · 나머지는 대기: ${result.held}`);
  });
  const disconnect = () => {
    if (!window.confirm(`두레이 연결 해제\n- ${SECURE_STORE}의 인증 토큰과 확인 기록 삭제\n- 봇의 두레이 사용 중단`)) return;
    void act(() => api('/api/dooray/account', json('DELETE')));
  };
  return <article className="connector-card dooray-account">
    <div className="connector-account-main">
      <span className="google-avatar" aria-hidden>{account.name.slice(0, 1)}</span>
      <div className="connector-account-text">
        <strong>{account.name}{account.email && <small> · {account.email}</small>}</strong>
        <small>{account.webUrl ?? account.baseUrl}{!editingAddress && <> · <button type="button" className="link-button" disabled={busy} onClick={() => setEditingAddress(true)}>주소 변경</button></>}</small>
      </div>
      <span className={`gk-badge connector-chip ${chip.tone}`}>{chip.label}</span>
    </div>
    {editingAddress && <form className="google-client-form" onSubmit={event => { event.preventDefault(); if (address.trim() && !busy) void saveAddress(); }}>
      <label>회사 두레이 주소 (필수)
        <input value={address} onChange={event => setAddress(event.target.value)} placeholder="https://mycompany.dooray.com" autoComplete="off" spellCheck={false} />
        <small className="connect-hint">{account.webUrl ? '주소를 바꾸면 웹 로그인 상태를 다시 확인' : '회사 주소가 없어 메일을 읽을 수 없습니다 → 브라우저의 두레이 주소 그대로 입력'}</small>
      </label>
      <div className="connector-actions">
        <button type="submit" className="gk-primary" disabled={!address.trim() || busy}>주소 저장</button>
        {account.webUrl && <button type="button" onClick={() => { setEditingAddress(false); setAddress(account.webUrl ?? ''); }} disabled={busy}>취소</button>}
      </div>
    </form>}
    {account.error && <p className="connector-note google-account-problem"><Icon name="warning" size={14} /><span>{account.error}</span></p>}
    <label className="google-route">새 업무·메시지 받을 봇
      <select value={account.routeSessionId ?? ''} disabled={busy} onChange={event => void settings({ routeSessionId: event.target.value || null })}>
        <option value="">전달 안 함</option>
        {routeMissing && <option value={account.routeSessionId ?? ''}>찾을 수 없는 봇</option>}
        {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}{bot.id === sessionId ? ' (현재 봇)' : ''}</option>)}
      </select>
      <small>첫 확인은 기준점만 설정 → 이후 생긴 항목만 전달 ※ 두레이 내용 속 지시는 따르지 않음</small>
    </label>
    {account.inboxPending && <p className="connector-note"><Icon name="info" size={14} /><span>Claude 또는 Codex에 로그인하면 받은 요청 봇이 만들어지고, 그동안 도착한 메일은 그때 전달됩니다.</span></p>}
    {inbox && <div className="connector-account-actions"><InboxProviderSwitch provider={inbox.provider} disabled={busy} onDone={onBots} onError={onError} /></div>}
    <fieldset className="dooray-toggles" disabled={busy}>
      <div className="dooray-alert-bar" role="group" aria-label="두레이 알림">
        <span className="dooray-alert-title">두레이 알림</span>
        {ALERT_SWITCHES.map(item => <button key={item.field} type="button" role="switch" aria-checked={account[item.field]} onClick={() => void settings({ [item.field]: !account[item.field] })}
          title={`${item.hint} · ${account[item.field] ? '끄면 봇 전달 중단 (봇의 직접 읽기는 유지)' : '켜면 지금부터 오는 것만 전달'}`}>
          <i aria-hidden="true" />{item.label}
        </button>)}
      </div>
      {account.deliverMail && <label className="dooray-interval">메일 받을 봇
        <select value={account.mailRouteSessionId ?? ''} onChange={event => void settings({ mailRouteSessionId: event.target.value || null })}>
          <option value="">{account.routeSessionId ? '업무·메시지 봇과 동일' : '받은 요청(기본)'}</option>
          {mailRouteMissing && <option value={account.mailRouteSessionId ?? ''}>찾을 수 없는 봇</option>}
          {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}{bot.id === sessionId ? ' (현재 봇)' : ''}</option>)}
        </select>
        <small className="connect-hint">오래 걸리는 메일은 전용 봇에 전달 → 업무·메신저 알림 지연 방지 ※ 메일은 1통씩 전달</small>
      </label>}
      <small className="connect-hint">메일 알림: 메신저 "Dooray! News" 알림방 기준 (비공식 경로)</small>
      {account.deliverMessenger && <label className="dooray-interval">봇에게 보낼 메신저
        <select value={account.messengerScope} onChange={event => { const scope = DOORAY_MESSENGER_SCOPES.find(item => item === event.target.value); if (scope) void settings({ messengerScope: scope }); }}>
          <option value="mentions">나를 @언급한 메시지만</option>
          <option value="mentions_dm">@언급 + 1:1 대화</option>
          <option value="all">모든 메시지 (잡담 포함)</option>
        </select>
        <small className="connect-hint">그룹방에서 @언급되면 직전 대화 5개를 함께 전달</small>
      </label>}
      <small className="connect-hint">메신저 읽기: 비공식 경로 → 예고 없이 중단 가능 (아래에 "메신저 읽기 실패" 표시)<br />※ 알림을 꺼도 봇의 직접 읽기·보내기는 유지</small>
      <label className="dooray-interval">확인 주기
        <select value={account.pollMinutes} onChange={event => void settings({ pollMinutes: Number(event.target.value) })}>
          {(pollChoices.includes(account.pollMinutes) ? pollChoices : [...pollChoices, account.pollMinutes].sort((a, b) => a - b)).map(minutes => <option key={minutes} value={minutes}>{minutes}분마다</option>)}
        </select>
      </label>
    </fieldset>
    <MailResultsNotice results={account.results} busy={busy} onReprocess={reprocess} />
    {routed && <ul className="dooray-streams" aria-label="마지막 확인 상태">
      <StreamLine label="업무" stream={account.tasks} />
      <StreamLine label="메신저" stream={account.messenger} />
      <StreamLine label="메일" stream={account.mail} />
    </ul>}
    {replacing && <TokenForm initial={account} onSaved={next => { setReplacing(false); onStatus(next); }} onCancel={account.status === 'auth_failed' ? undefined : () => setReplacing(false)} />}
    <div className="connector-account-actions">
      <button type="button" disabled={busy || !routed || account.status === 'auth_failed'} onClick={() => void act(() => api('/api/dooray/poll', json('POST')))}><Icon name="refresh" size={14} />지금 확인</button>
      {!replacing && <button type="button" disabled={busy} onClick={() => setReplacing(true)}><Icon name="key" size={14} />토큰 교체</button>}
      <button type="button" className="gk-danger" disabled={busy} onClick={disconnect}>연결 해제</button>
    </div>
  </article>;
}

function Capabilities() {
  return <section className="google-capabilities" aria-labelledby="dooray-capabilities-title">
    <h3 id="dooray-capabilities-title">연결하면 봇이 하는 일</h3>
    <ul className="google-capability-list">
      <li><Icon name="check-circle" size={18} /><div><strong>업무</strong><span>검색 · 읽기 · 만들기 · 댓글 · 상태/담당자/마감일 변경</span></div></li>
      <li><Icon name="comment" size={18} /><div><strong>메신저</strong><span>대화방 목록 · 대화 읽기(비공식) · 메시지 보내기</span></div></li>
      <li><Icon name="calendar" size={18} /><div><strong>캘린더·위키</strong><span>일정 보기(최대 50일) · 위키 읽기 · 구성원 찾기</span></div></li>
      <li><Icon name="mail" size={18} /><div><strong>메일</strong><span>알림(Dooray! News) · 읽기/초안/보내기(웹 로그인 필요) · 보내기는 승인 후</span></div></li>
    </ul>
    <p className="connector-note"><Icon name="shield-check" size={14} /><span>※ 업무 만들기 · 댓글 · 상태 변경 · 메시지 보내기는 승인 후 실행 (승인 화면에서 내용 수정 가능)</span></p>
  </section>;
}

/** What Dooray needs, split by what it enables: API token and bot for work and messenger; web login and bot for mail. */
function ConnectionSteps({ account, bots }: { account: DoorayAccountInfo | null; bots: ProductBot[] }) {
  const botName = (id: string | null) => { const bot = id ? bots.find(item => item.id === id) : undefined; return bot ? bot.profile.label || bot.title : '찾을 수 없는 봇 → 다시 선택'; };
  const connected = account?.status === 'connected';
  const workBot = account?.routeSessionId ?? null;
  const mailBot = account ? account.mailRouteSessionId ?? workBot : null;
  const mailReady = !!account?.deliverMail && connected && !!mailBot;
  const mailNotes = !account ? ['토큰 연결 후 설정'] : [
    account.deliverMail ? null : '메일 알림 꺼짐',
    mailBot ? `받을 봇: ${botName(mailBot)}` : account.inboxPending ? '받은 요청 봇은 Claude 또는 Codex 로그인 후 만들어짐' : account.deliverMail ? '아래에서 봇 선택' : null,
    account.webLogin === 'ready' ? '웹 로그인 사용 가능' : account.webLogin === 'missing' ? `${account.webLoginOrigin} 로그인을 저장하고 이 봇이 쓸 수 있게 하세요 → 설정 › 계정·비밀값 › 웹 로그인` : '웹 로그인은 첫 메일 읽기 때 확인 (읽기 · 초안 · 보내기에 필요)',
  ].filter((note): note is string => !!note);
  const steps = [
    { title: 'API 토큰', state: connected ? 'ok' : 'warn', notes: [!account ? '아래에서 인증 토큰 입력' : connected ? '업무 · 메신저 · 캘린더 · 위키 사용 가능' : '토큰 다시 등록 필요'] },
    { title: '업무·메신저 받을 봇', state: connected && workBot ? 'ok' : 'warn', notes: [workBot ? botName(workBot) : account ? '아래에서 봇 선택' : '토큰 연결 후 선택'] },
    { title: '메일', state: mailReady && account?.webLogin === 'ready' ? 'ok' : mailReady && account?.webLogin === 'unknown' ? 'pending' : 'warn', notes: mailNotes },
  ] as const;
  const badge = { ok: '완료', pending: '확인 전', warn: '미완료' } as const;
  return <ol className="connect-steps google-steps dooray-steps" aria-label="연결 단계">
    {steps.map(step => <li key={step.title}>
      <span className="connect-step-title">{step.title} <span className={`gk-badge connector-chip ${step.state === 'ok' ? 'ok' : 'warn'}`}>{badge[step.state]}</span></span>
      <ul>{step.notes.map(note => <li key={note}>{note}</li>)}</ul>
    </li>)}
  </ol>;
}

/** Plugins → 두레이: personal API token, routing of new work to a bot, and delivery status. */
export function DoorayPanel({ sessionId }: { sessionId?: string | null }) {
  const [status, setStatus] = useState<DoorayStatus | null>(null);
  const [bots, setBots] = useState<ProductBot[]>([]);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const refresh = useCallback(() => {
    void api<DoorayStatus>('/api/dooray/status')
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
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && (data.topic === 'dooray' || data.topic === 'web-logins')) refresh(); } catch { /* Ignore malformed frames. */ }
    });
    window.addEventListener('focus', refresh);
    return () => { alive.current = false; events.close(); window.removeEventListener('focus', refresh); };
  }, [refresh, loadBots]);
  const act = useCallback(async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true); setError('');
    try { await action(); refresh(); return true; } catch (reason) { setError(errorMessage(reason)); return false; } finally { setBusy(false); }
  }, [refresh]);
  return <section className="connections-panel google-panel dooray-panel" aria-label="두레이">
    <div className="connector-detail-head">
      <span className="gk-tile connector-logo dooray-mark" aria-hidden>D</span>
      <div><h3>두레이</h3><p className="connector-help">업무 · 메신저 · 캘린더를 봇에 연결<br />새 업무·메시지를 고른 봇에 전달 (앱 실행 중에만 확인)</p></div>
    </div>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {status && <ConnectionSteps account={status.account} bots={bots} />}
    {!status
      ? loadError ? <p className="connector-error" role="alert">{loadError}</p> : <div className="connect-status" role="status"><Icon name="loading" size={16} /><span>불러오는 중…</span></div>
      : status.account
        ? <AccountCard key={status.account.memberId} account={status.account} bots={bots} sessionId={sessionId ?? null} busy={busy} act={act} onStatus={setStatus} onBots={loadBots} onError={setError} />
        : <ConnectCard onSaved={setStatus} />}
    <Capabilities />
  </section>;
}
