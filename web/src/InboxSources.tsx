import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { DoorayAccountInfo, DoorayStreamStatus, DoorayStatus } from '../../shared/dooray';
import type { GoogleAccountInfo, GoogleStatus } from '../../shared/google';
import type { ImapAccountInfo, ImapStatus } from '../../shared/imap';
import { watchFeatures } from './activity';
import { Icon } from './Icon';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './inbox-sources.css';

type Tone = 'ok' | 'warn' | 'danger' | 'muted';
type SourceState = { label: string; tone: Tone };
type ReadErrors = Partial<Record<'dooray' | 'gmail' | 'imap', string>>;
type DooraySource = {
  key: 'tasks' | 'messenger' | 'mail'; label: string; enabled: boolean; stream: DoorayStreamStatus;
  field: 'deliverTasks' | 'deliverMessenger' | 'deliverMail'; targetId: string | null;
};

const json = (method: string, body?: unknown): RequestInit => body === undefined
  ? { method }
  : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };

function StateChip({ state }: { state: SourceState }) {
  return <span className={`inbox-sources-state ${state.tone}`}>{state.label}</span>;
}

function DeliverySwitch({ label, checked, disabled, t, onChange }: {
  label: string; checked: boolean; disabled: boolean; t: Translate; onChange(): void;
}) {
  return <button type="button" className="inbox-sources-switch" role="switch" aria-checked={checked} aria-label={label}
    title={checked ? t('전달 켜짐', 'Delivery on') : t('전달 꺼짐', 'Delivery off')} disabled={disabled} onClick={onChange}>
    <span className="inbox-sources-switch-track" aria-hidden="true"><span /></span>
  </button>;
}

function doorayState(account: DoorayAccountInfo, enabled: boolean, stream: DoorayStreamStatus, t: Translate): SourceState {
  if (account.status === 'auth_failed') return { label: t('인증 오류', 'Authentication error'), tone: 'danger' };
  if (!enabled) return { label: t('전달 꺼짐', 'Delivery off'), tone: 'muted' };
  if (stream.state === 'error') return { label: t('수신 오류', 'Receiving error'), tone: 'danger' };
  if (stream.state === 'idle') return { label: t('첫 확인 대기', 'Waiting for first check'), tone: 'warn' };
  if (stream.state === 'off') return { label: t('수신 꺼짐', 'Receiving off'), tone: 'muted' };
  return { label: t('수신 중', 'Receiving'), tone: 'ok' };
}

function mailState(account: GoogleAccountInfo | ImapAccountInfo, t: Translate): SourceState {
  if ('gmail' in account && !account.gmail) return { label: t('Gmail 권한 없음', 'Gmail access missing'), tone: 'warn' };
  if (account.status === 'reauth_required') return { label: t('다시 로그인 필요', 'Sign-in required'), tone: 'danger' };
  if (account.status === 'error') return { label: t('계정 오류', 'Account error'), tone: 'danger' };
  return { label: t('연결됨', 'Connected'), tone: 'ok' };
}

function when(value: string | null, t: Translate): string {
  return value ? new Date(value).toLocaleString() : t('아직 확인 전', 'Not checked yet');
}

function DoorayDetails({ account, sources, busy, act, t }: {
  account: DoorayAccountInfo; sources: DooraySource[]; busy: boolean;
  act(action: () => Promise<unknown>): Promise<boolean>; t: Translate;
}) {
  return <section className="inbox-sources-group" aria-label={t('두레이 수신 출처', 'Dooray sources')}>
    <div className="inbox-sources-group-head">
      <strong>{t('두레이', 'Dooray')} · {account.name}{account.email ? ` · ${account.email}` : ''}</strong>
      <StateChip state={account.status === 'connected'
        ? { label: t('연결됨', 'Connected'), tone: 'ok' }
        : { label: t('인증 오류', 'Authentication error'), tone: 'danger' }} />
    </div>
    {account.error && <p className="inbox-sources-problem" role="status">{account.error}</p>}
    {sources.map(source => {
      const state = doorayState(account, source.enabled, source.stream, t);
      return <div className="inbox-sources-row" key={source.key}>
        <div className="inbox-sources-row-copy">
          <strong>{source.label}</strong><StateChip state={state} />
          <small>{source.stream.error ?? t(`마지막 확인: ${when(source.stream.lastPolledAt, t)}`, `Last checked: ${when(source.stream.lastPolledAt, t)}`)}</small>
        </div>
        <DeliverySwitch
          label={t(`두레이 ${source.label} 전달`, `Dooray ${source.label} delivery`)}
          checked={source.enabled}
          disabled={busy || (!source.enabled && account.status !== 'connected')}
          t={t}
          onChange={() => void act(() => api('/api/dooray/settings', json('PUT', { [source.field]: !source.enabled })))}
        />
      </div>;
    })}
  </section>;
}

function GoogleDetails({ accounts, busy, act, t }: {
  accounts: GoogleAccountInfo[]; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; t: Translate;
}) {
  return <section className="inbox-sources-group" aria-label="Gmail">
    <strong className="inbox-sources-group-title">Gmail</strong>
    {accounts.map(account => <article className="inbox-sources-account" key={account.id}>
      <div className="inbox-sources-account-head">
        <strong>{account.email}{account.name ? ` · ${account.name}` : ''}</strong>
        <StateChip state={mailState(account, t)} />
      </div>
      {account.error && <p className="inbox-sources-problem" role="status">{account.error}</p>}
      {!account.gmail && <p className="inbox-sources-problem">{t('이 계정에 Gmail 권한이 없습니다.', 'This account has no Gmail access.')}</p>}
      {account.gmail && <DeliverySwitch
        label={t(`${account.email} 메일 전달`, `Deliver mail from ${account.email}`)}
        checked={account.deliver}
        disabled={busy || (!account.deliver && account.status !== 'connected')}
        t={t}
        onChange={() => void act(() => api(`/api/google/accounts/${encodeURIComponent(account.id)}/routing`, json('PUT', { sessionId: account.routeSessionId, deliver: !account.deliver })))}
      />}
    </article>)}
  </section>;
}

function OtherMailDetails({ accounts, busy, act, t }: {
  accounts: ImapAccountInfo[]; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; t: Translate;
}) {
  return <section className="inbox-sources-group" aria-label={t('기타 메일', 'Other mail')}>
    <strong className="inbox-sources-group-title">{t('기타 메일', 'Other mail')}</strong>
    {accounts.map(account => <article className="inbox-sources-account" key={account.id}>
      <div className="inbox-sources-account-head">
        <strong>{account.label} · {account.user}</strong>
        <StateChip state={mailState(account, t)} />
      </div>
      <small className="inbox-sources-account-meta">{account.host} · {account.mailbox} · {t(`마지막 확인: ${when(account.lastPolledAt, t)}`, `Last checked: ${when(account.lastPolledAt, t)}`)}</small>
      {account.error && <p className="inbox-sources-problem" role="status">{account.error}</p>}
      <DeliverySwitch
        label={t(`${account.label} 메일 전달`, `Deliver mail from ${account.label}`)}
        checked={account.deliver}
        disabled={busy || (!account.deliver && account.status !== 'connected')}
        t={t}
        onChange={() => void act(() => api(`/api/imap/accounts/${encodeURIComponent(account.id)}`, json('PATCH', { deliver: !account.deliver })))}
      />
    </article>)}
  </section>;
}

export function useInboxSources(enabled: boolean) {
  const [dooray, setDooray] = useState<DoorayStatus | null>(null);
  const [gmail, setGmail] = useState<GoogleStatus | null>(null);
  const [imap, setImap] = useState<ImapStatus | null>(null);
  const [readErrors, setReadErrors] = useState<ReadErrors>({});
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++generation.current;
    const [doorayResult, gmailResult, imapResult] = await Promise.allSettled([
      api<DoorayStatus>('/api/dooray/status'),
      api<GoogleStatus>('/api/google/status'),
      api<ImapStatus>('/api/imap/accounts'),
    ]);
    if (request !== generation.current) return;
    setDooray(doorayResult.status === 'fulfilled' ? doorayResult.value : null);
    setGmail(gmailResult.status === 'fulfilled' ? gmailResult.value : null);
    setImap(imapResult.status === 'fulfilled' ? imapResult.value : null);
    setReadErrors({
      ...(doorayResult.status === 'rejected' ? { dooray: errorMessage(doorayResult.reason) } : {}),
      ...(gmailResult.status === 'rejected' ? { gmail: errorMessage(gmailResult.reason) } : {}),
      ...(imapResult.status === 'rejected' ? { imap: errorMessage(imapResult.reason) } : {}),
    });
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const unsubscribe = watchFeatures(topic => {
      if (['dooray', 'google', 'imap', 'web-logins'].includes(topic)) void refresh();
    }, refresh);
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    return () => { generation.current++; unsubscribe(); window.removeEventListener('focus', onFocus); };
  }, [enabled, refresh]);

  const act = useCallback(async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setActionError('');
    try {
      await action();
      await refresh();
      return true;
    } catch (cause) {
      setActionError(errorMessage(cause));
      await refresh();
      return false;
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  return { dooray, gmail, imap, readErrors, loaded, busy, actionError, act };
}

export type InboxSourceState = ReturnType<typeof useInboxSources>;

export function InboxSources({ sources, sessionId, t, children }: { sources: InboxSourceState; sessionId: string; t: Translate; children: React.ReactNode }) {
  const { dooray, gmail, imap, readErrors, loaded, busy, actionError, act } = sources;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsId = `inbox-source-settings-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const toggleId = `${settingsId}-toggle`;
  const current = (targetId: string | null) => targetId === sessionId;
  const accountTarget = (account: GoogleAccountInfo | ImapAccountInfo) => account.routeSessionId ?? sessionId;
  const doorayAccount = dooray?.account ?? null;
  const dooraySources = doorayAccount ? ([
    { key: 'mail', label: t('메일', 'Mail'), enabled: doorayAccount.deliverMail, stream: doorayAccount.mail, field: 'deliverMail', targetId: doorayAccount.mailRouteSessionId ?? doorayAccount.routeSessionId },
    { key: 'tasks', label: t('업무', 'Tasks'), enabled: doorayAccount.deliverTasks, stream: doorayAccount.tasks, field: 'deliverTasks', targetId: doorayAccount.routeSessionId },
    { key: 'messenger', label: t('메신저', 'Messenger'), enabled: doorayAccount.deliverMessenger, stream: doorayAccount.messenger, field: 'deliverMessenger', targetId: doorayAccount.routeSessionId },
  ] satisfies DooraySource[]).filter(source => current(source.targetId)) : [];
  const googleAccounts = gmail?.accounts.filter(account => current(accountTarget(account))) ?? [];
  const imapAccounts = imap?.accounts.filter(account => current(accountTarget(account))) ?? [];
  const enabledDooray = dooraySources.filter(source => source.enabled).map(source => source.label);
  const hasGmail = googleAccounts.some(account => account.deliver && account.gmail);
  const hasOtherMail = imapAccounts.some(account => account.deliver);
  const otherSources = [...(hasGmail ? ['Gmail'] : []), ...(hasOtherMail ? [t('기타 메일', 'Other mail')] : [])];
  const summaryLines = [
    ...(enabledDooray.length ? [`${t('두레이', 'Dooray')} ${enabledDooray.join(' · ')}`] : []),
    ...(otherSources.length ? [otherSources.join(' · ')] : []),
  ];
  const hasReadError = !!(readErrors.dooray || readErrors.gmail || readErrors.imap);
  const nothingToSummarize = loaded && summaryLines.length === 0;
  const hasSourceError = !!(
    doorayAccount && dooraySources.length > 0 && (
      doorayAccount.status === 'auth_failed' || doorayAccount.error ||
      dooraySources.some(source => source.stream.state === 'error' || source.stream.error)
    )
  ) || googleAccounts.some(account => !account.gmail || account.status !== 'connected' || !!account.error)
    || imapAccounts.some(account => account.status !== 'connected' || !!account.error);
  const hasError = hasReadError || !!actionError || hasSourceError;
  const settingsLabel = hasError
    ? t('받은 요청 수신 설정 · 오류 있음', 'Inbox receiving settings · errors present')
    : t('받은 요청 수신 설정', 'Inbox receiving settings');

  return <>
    <button id={toggleId} type="button" className="inbox-sources-toggle" aria-label={settingsLabel} title={settingsLabel}
      aria-expanded={settingsOpen} aria-controls={settingsId} onClick={() => setSettingsOpen(open => !open)}>
      <Icon name="settings-gear" size={18} />
      {hasError && <span className="inbox-sources-error-indicator" aria-hidden="true">!</span>}
    </button>
    <div id={settingsId} className="inbox-sources-panel" role="region" aria-labelledby={toggleId} hidden={!settingsOpen}>
      <div className="inbox-sources-detail-body">
        <div className="inbox-sources-summary-lines" aria-live="polite">
          {!loaded && t('불러오는 중…', 'Loading…')}
          {loaded && summaryLines.map((line, index) => <span key={index}>{line}</span>)}
          {nothingToSummarize && hasReadError && t('수신 상태 확인 실패', 'Could not load source status')}
          {nothingToSummarize && !hasReadError && t('켜진 수신 출처 없음', 'No enabled sources')}
        </div>
        <p className="inbox-sources-detail-label">{t('끄면 새 요청만 중단돼요. 기존 기록과 별도 자동화는 유지됩니다.', 'Turning a source off stops new deliveries, not existing history or separate automations.')}</p>
        {actionError && <p className="inbox-sources-error" role="alert">{t('설정 변경 실패', 'Could not update delivery')}: {actionError}</p>}
        {readErrors.dooray && <p className="inbox-sources-error" role="alert">{t('두레이 상태 확인 실패', 'Could not load Dooray status')}: {readErrors.dooray}</p>}
        {doorayAccount && dooraySources.length > 0 && <DoorayDetails account={doorayAccount} sources={dooraySources} busy={busy} act={act} t={t} />}
        {readErrors.gmail && <p className="inbox-sources-error" role="alert">{t('Gmail 상태 확인 실패', 'Could not load Gmail status')}: {readErrors.gmail}</p>}
        {googleAccounts.length > 0 && <GoogleDetails accounts={googleAccounts} busy={busy} act={act} t={t} />}
        {readErrors.imap && <p className="inbox-sources-error" role="alert">{t('기타 메일 상태 확인 실패', 'Could not load other mail status')}: {readErrors.imap}</p>}
        {imapAccounts.length > 0 && <OtherMailDetails accounts={imapAccounts} busy={busy} act={act} t={t} />}
        {loaded && !dooraySources.length && !googleAccounts.length && !imapAccounts.length && !hasReadError && <p className="inbox-sources-empty">{t('이 봇으로 전달되는 수신 출처가 없습니다.', 'No sources are routed to this bot.')}</p>}
        {children}
      </div>
    </div>
  </>;
}
