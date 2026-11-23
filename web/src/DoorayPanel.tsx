import { useCallback, useEffect, useRef, useState } from 'react';
import { DOORAY_MESSENGER_SCOPES, type DoorayAccountInfo, type DoorayStatus, type DoorayStreamStatus } from '../../shared/dooray';
import type { ProductBot } from '../../shared/product';
import { openActivity } from './activity';
import { SECURE_STORE, THIS_COMPUTER } from './platform';
import { Icon } from './Icon';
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
  { field: 'deliverTasks', label: '업무', hint: '나에게 배정·참조된 새 업무, 내 업무의 새 댓글, 나를 멘션한 글' },
  { field: 'deliverMessenger', label: '메신저', hint: '새 메신저 메시지 (아래에서 범위 선택)' },
  { field: 'deliverMail', label: '메일', hint: '새 메일의 보낸 사람·제목·미리보기' },
] as const;
const when = (value: string | null) => value ? new Date(value).toLocaleString() : '';

/** Base URL + optional tenant + masked token; the token goes straight to the server (Keychain). */
function TokenForm({ initial, onSaved, onCancel }: { initial?: DoorayAccountInfo; onSaved(status: DoorayStatus): void; onCancel?(): void }) {
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? '');
  const [tenant, setTenant] = useState(initial?.webUrl ? new URL(initial.webUrl).hostname.split('.')[0] ?? '' : '');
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
  return <form className="google-client-form" onSubmit={event => { event.preventDefault(); if (token.trim() && !saving) void save(); }}>
    <label>회사 두레이 주소
      <input value={tenant} onChange={event => setTenant(event.target.value)} placeholder="https://mycompany.dooray.com" autoComplete="off" spellCheck={false} />
      <small className="connect-hint">브라우저에서 두레이를 열 때의 주소를 그대로 넣으세요(예: https://kist.gov-dooray.com). 공공 클라우드 여부도 이 주소로 알아서 맞추고, 업무·위키 링크도 붙여요.</small>
    </label>
    <label className="connect-token">인증 토큰
      <span className="connect-token-field">
        <input type={visible ? 'text' : 'password'} value={token} onChange={event => setToken(event.target.value)} placeholder="두레이에서 만든 인증 토큰" autoComplete="new-password" spellCheck={false} />
        <button type="button" className="gk-icon-button" onClick={() => setVisible(!visible)} aria-label={visible ? '토큰 가리기' : '토큰 보기'} title={visible ? '토큰 가리기' : '토큰 보기'}><Icon name={visible ? 'eye-closed' : 'eye'} size={16} /></button>
      </span>
    </label>
    <details className="connector-details"><summary>API 주소 (공공 클라우드 등)</summary>
      <label>API 주소
        <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="https://api.dooray.com" autoComplete="off" spellCheck={false} />
        <small className="connect-hint">비워 두면 회사 주소에서 자동으로 정합니다(*.dooray.com → https://api.dooray.com, *.gov-dooray.com → <button type="button" className="link-button" onClick={() => setBaseUrl(GOV_BASE_URL)}>{GOV_BASE_URL}</button>).</small>
      </label>
    </details>
    {error && <p className="connector-error" role="alert">{error}</p>}
    <div className="connector-actions">
      <button type="submit" className="gk-primary" disabled={!token.trim() || saving}>{saving ? <><Icon name="loading" size={14} />확인하는 중…</> : '확인 후 연결'}</button>
      {onCancel && <button type="button" onClick={onCancel} disabled={saving}>취소</button>}
    </div>
    <p className="connector-note"><Icon name="lock" size={14} /><span>토큰은 {THIS_COMPUTER}의 {SECURE_STORE}에만 저장되고 다시 표시되지 않아요.</span></p>
  </form>;
}

function ConnectCard({ onSaved }: { onSaved(status: DoorayStatus): void }) {
  return <article className="connector-card connect-card">
    <div><h3>두레이 계정 연결</h3><p className="connector-help">두레이 개인 인증 토큰 하나로 업무·메신저·캘린더를 봇에게 연결합니다.</p></div>
    <ol className="connect-steps google-steps">
      <li><span className="connect-step-title">인증 토큰 만들기</span>
        <ul><li>두레이 웹에서 오른쪽 위 <strong>설정</strong> → <strong>API</strong> → <strong>인증 토큰</strong>으로 가서 새 토큰을 만드세요.</li><li>만든 토큰 값을 복사하세요. 내 계정 권한으로 동작하니 다른 사람과 공유하지 마세요.</li></ul>
      </li>
      <li><span className="connect-step-title">My-bot에 붙여넣기</span><TokenForm onSaved={onSaved} /></li>
    </ol>
  </article>;
}

function StreamLine({ label, stream }: { label: string; stream: DoorayStreamStatus }) {
  const text = stream.state === 'off' ? '꺼짐'
    : stream.state === 'idle' ? '곧 처음 확인합니다'
    : stream.state === 'error' ? stream.error ?? '확인 실패'
    : stream.delivered ? `${when(stream.lastPolledAt)} 확인 · ${stream.delivered}건 전달` : `${when(stream.lastPolledAt)} 확인 · 새 항목 없음`;
  return <li className={`dooray-stream ${stream.state}`}>
    <Icon name={stream.state === 'error' ? 'warning' : stream.state === 'ok' ? 'check-circle' : 'clock'} size={14} />
    <span><strong>{label}</strong> {text}{stream.state === 'error' && stream.lastPolledAt ? <small> · {when(stream.lastPolledAt)}</small> : null}</span>
  </li>;
}

function AccountCard({ account, bots, sessionId, busy, act, onStatus }: { account: DoorayAccountInfo; bots: ProductBot[]; sessionId: string | null; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; onStatus(status: DoorayStatus): void }) {
  const [replacing, setReplacing] = useState(account.status === 'auth_failed');
  const chip = statusChips[account.status];
  const routeMissing = account.routeSessionId !== null && !bots.some(bot => bot.id === account.routeSessionId);
  const mailRouteMissing = account.mailRouteSessionId !== null && !bots.some(bot => bot.id === account.mailRouteSessionId);
  const routed = !!(account.routeSessionId ?? account.mailRouteSessionId);
  const settings = (body: Record<string, unknown>) => act(() => api('/api/dooray/settings', json('PUT', body)));
  const disconnect = () => {
    if (!window.confirm(`두레이 연결을 해제할까요?\n${SECURE_STORE}의 인증 토큰과 확인 기록이 삭제되고, 봇이 더 이상 두레이를 쓸 수 없어요.`)) return;
    void act(() => api('/api/dooray/account', json('DELETE')));
  };
  return <article className="connector-card dooray-account">
    <div className="connector-account-main">
      <span className="google-avatar" aria-hidden>{account.name.slice(0, 1)}</span>
      <div className="connector-account-text">
        <strong>{account.name}{account.email && <small> · {account.email}</small>}</strong>
        <small>{account.webUrl ?? account.baseUrl}</small>
      </div>
      <span className={`gk-badge connector-chip ${chip.tone}`}>{chip.label}</span>
    </div>
    {account.error && <p className="connector-note google-account-problem"><Icon name="warning" size={14} /><span>{account.error}</span></p>}
    <label className="google-route">새 업무·메시지를 받을 봇
      <select value={account.routeSessionId ?? ''} disabled={busy} onChange={event => void settings({ routeSessionId: event.target.value || null })}>
        <option value="">전달 안 함</option>
        {routeMissing && <option value={account.routeSessionId ?? ''}>찾을 수 없는 봇</option>}
        {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}{bot.id === sessionId ? ' (현재 봇)' : ''}</option>)}
      </select>
      <small>처음 확인할 때는 기준점만 잡고, 그 뒤에 생긴 것만 전달해요. 두레이 내용은 외부 내용으로 표시해 그 안의 지시는 따르지 않습니다.</small>
    </label>
    <fieldset className="dooray-toggles" disabled={busy}>
      <div className="dooray-alert-bar" role="group" aria-label="두레이 알림">
        <span className="dooray-alert-title">두레이 알림</span>
        {ALERT_SWITCHES.map(item => <button key={item.field} type="button" role="switch" aria-checked={account[item.field]} onClick={() => void settings({ [item.field]: !account[item.field] })}
          title={`${item.hint} · ${account[item.field] ? '끄면 봇에게 보내지 않습니다(봇이 직접 읽는 건 계속 됨)' : '켜면 지금부터 오는 것만 봇에게 보냅니다'}`}>
          <i aria-hidden="true" />{item.label}
        </button>)}
      </div>
      {account.deliverMail && <label className="dooray-interval">메일을 받을 봇
        <select value={account.mailRouteSessionId ?? ''} onChange={event => void settings({ mailRouteSessionId: event.target.value || null })}>
          <option value="">{account.routeSessionId ? '업무·메시지를 받는 봇과 같은 봇' : '전달 안 함'}</option>
          {mailRouteMissing && <option value={account.mailRouteSessionId ?? ''}>찾을 수 없는 봇</option>}
          {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}{bot.id === sessionId ? ' (현재 봇)' : ''}</option>)}
        </select>
        <small className="connect-hint">조사·보고서 요청처럼 오래 걸리는 메일을 전용 봇에게 보내면, 그동안 업무·메신저 알림이 기다리지 않아요. 메일은 한 통마다 따로 맡겨요.</small>
      </label>}
      <small className="connect-hint">메일 알림은 메신저의 "Dooray! News" 알림방을 읽어요(비공식 경로). 본문은 봇이 필요할 때 봇 브라우저의 두레이 웹 로그인으로 열어 읽어요. 비밀 저장소 → 웹 로그인에 회사 로그인(SSO)이 저장돼 있어야 해요.</small>
      {account.deliverMessenger && <label className="dooray-interval">메신저 중 봇에게 보낼 것
        <select value={account.messengerScope} onChange={event => { const scope = DOORAY_MESSENGER_SCOPES.find(item => item === event.target.value); if (scope) void settings({ messengerScope: scope }); }}>
          <option value="mentions">나를 @언급한 메시지만</option>
          <option value="mentions_dm">나를 @언급한 메시지 + 1:1 대화</option>
          <option value="all">모든 메시지 (잡담 포함)</option>
        </select>
        <small className="connect-hint">그룹방에서 나를 언급하면 바로 앞 대화 5개를 함께 보내 상황을 알 수 있게 해요.</small>
      </label>}
      <small className="connect-hint">메신저 읽기는 두레이 공식 문서에 없는 경로를 써요. 예고 없이 막힐 수 있고, 그러면 아래에 "메신저 읽기 실패"로 표시됩니다. 알림을 꺼도 봇이 직접 메신저를 읽거나 보내는 건 계속 됩니다. 두레이 봇 채팅의 전달 카드에서도, 봇에게 "메신저 알림 꺼줘"라고 말해도 켜고 끌 수 있어요.</small>
      <label className="dooray-interval">확인 주기
        <select value={account.pollMinutes} onChange={event => void settings({ pollMinutes: Number(event.target.value) })}>
          {(pollChoices.includes(account.pollMinutes) ? pollChoices : [...pollChoices, account.pollMinutes].sort((a, b) => a - b)).map(minutes => <option key={minutes} value={minutes}>{minutes}분마다</option>)}
        </select>
      </label>
    </fieldset>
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
    <h3 id="dooray-capabilities-title">연결하면 봇이 할 수 있는 일</h3>
    <ul className="google-capability-list">
      <li><Icon name="check-circle" size={18} /><div><strong>업무</strong><span>내 업무 찾기·읽기, 업무 만들기, 댓글 달기, 상태·담당자·마감일 바꾸기</span></div></li>
      <li><Icon name="comment" size={18} /><div><strong>메신저</strong><span>대화방 목록, 대화 읽기(비공식), 1:1·대화방에 메시지 보내기</span></div></li>
      <li><Icon name="calendar" size={18} /><div><strong>캘린더·위키</strong><span>일정 보기(최대 50일), 위키 페이지 읽기, 구성원 찾기</span></div></li>
      <li><Icon name="mail" size={18} /><div><strong>메일</strong><span>새 메일 알림은 메신저의 "Dooray! News" 알림방에서 받고, 본문 읽기·임시 저장·보내기·캡처는 봇 브라우저의 두레이 웹 로그인으로 해요(IMAP·SMTP 없음). 메일은 항상 임시 저장부터 하고, 보내라고 하면 그 임시 메일을 승인 카드에서 확인한 뒤 보내요. 메일을 이미지로 캡처해 업무에 첨부할 수도 있어요.</span></div></li>
    </ul>
    <p className="connector-note"><Icon name="shield-check" size={14} /><span>업무 만들기·댓글·상태 변경·메시지 보내기는 외부로 나가는 작업으로 분류되고, 승인 화면에서 내용을 고칠 수 있어요.</span></p>
  </section>;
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
  useEffect(() => {
    alive.current = true;
    refresh();
    void api<{ bots: ProductBot[] }>('/api/product/bots').then(result => { if (alive.current) setBots(result.bots); }).catch(() => undefined);
    const events = openActivity();
    events.onopen = refresh;
    events.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'dooray') refresh(); } catch { /* Ignore malformed frames. */ }
    });
    return () => { alive.current = false; events.close(); };
  }, [refresh]);
  const act = useCallback(async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true); setError('');
    try { await action(); refresh(); return true; } catch (reason) { setError(errorMessage(reason)); return false; } finally { setBusy(false); }
  }, [refresh]);
  return <section className="connections-panel google-panel dooray-panel" aria-label="두레이">
    <div className="connector-detail-head">
      <span className="gk-tile connector-logo dooray-mark" aria-hidden>D</span>
      <div><h3>두레이</h3><p className="connector-help">회사 두레이의 업무·메신저·캘린더를 봇에게 연결하고, 새로 온 업무와 메시지를 고른 봇에게 자동으로 전달합니다. 앱이 켜져 있는 동안만 확인해요.</p></div>
    </div>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {!status
      ? loadError ? <p className="connector-error" role="alert">{loadError}</p> : <div className="connect-status" role="status"><Icon name="loading" size={16} /><span>불러오는 중…</span></div>
      : status.account
        ? <AccountCard key={status.account.memberId} account={status.account} bots={bots} sessionId={sessionId ?? null} busy={busy} act={act} onStatus={setStatus} />
        : <ConnectCard onSaved={setStatus} />}
    <Capabilities />
  </section>;
}
