import { watchFeatures } from './activity';
import { useCallback, useEffect, useState } from 'react';
import { Icon } from './Icon';
import { providerEvents, type AutomationPreview, type EventProvider, type ListenerConnection, type Routine, type RoutineEventFilter, type RoutineEventLogEntry, type RoutineEventOutcome, type RoutineRun, type RoutineSchedule } from '../../shared/automation';
import type { GoogleAccountInfo, GoogleStatus } from '../../shared/google';
import type { DoorayAccountInfo, DoorayStatus } from '../../shared/dooray';
import type { ImapAccountInfo, ImapStatus } from '../../shared/imap';
import { resolveTimezone, type Preferences } from '../../shared/preferences';
import { EventSourcesPanel, listenerStateLabel } from './EventSourcesPanel';
import type { Translate } from './shell-locale';
import './automation-panel.css';

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}
interface Draft { name: string; prompt: string; kind: RoutineSchedule['kind']; timezone: string; expression: string; minutes: string; at: string; enabled: boolean; provider: RoutineEventFilter['provider']; types: string; senders: string; matches: string; keywords: string; automated: boolean; description: string; eventProvider: EventProvider; connectionId: string; event: string; source: string; url: string; selector: string; watchMode: 'items' | 'value'; watchMinutes: string }
const blank = (timezone: string): Draft => ({ name: '', prompt: '', kind: 'cron', timezone, expression: '0 9 * * 1-5', minutes: '60', at: '', enabled: true, provider: 'generic', types: '', senders: '', matches: '[]', keywords: '', automated: true, description: '', eventProvider: 'github', connectionId: '', event: 'issues', source: '', url: '', selector: '', watchMode: 'items', watchMinutes: '60' });
const osTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const providerLabel = (provider: EventProvider, t: Translate) => ({ github: t('GitHub', 'GitHub'), gmail: t('Gmail', 'Gmail'), dooray: t('두레이', 'Dooray'), imap: t('기타 메일', 'Other email') })[provider];
const providerEventLabel = (provider: EventProvider, event: string, t: Translate) => {
  if (provider !== 'github') return t('새 메일', 'New mail');
  switch (event) {
    case 'issues': return t('Issue 생성·변경', 'Issues created or updated');
    case 'pull_request': return t('Pull request 생성·변경', 'Pull requests created or updated');
    case 'issue_comment': return t('Issue·PR 댓글', 'Issue and pull request comments');
    case 'repo_events': return t('저장소 활동 피드 (push, release 등)', 'Repository activity (push, release, etc.)');
    case 'notifications': return t('내 GitHub 알림', 'My GitHub notifications');
    default: return event;
  }
};
/** Keep the persisted Routine contract while consistently naming it Automation in user-facing copy. */
const triggerLabel = (schedule: RoutineSchedule, t: Translate) => schedule.kind === 'provider'
  ? `${providerLabel(schedule.provider, t)} · ${providerEventLabel(schedule.provider, schedule.event, t)}${schedule.source ? ` · ${schedule.source}` : ''}`
  : schedule.kind;
const dateLabel = (value: string | null, none: string, timeZone?: string) => value ? new Date(value).toLocaleString(undefined, timeZone ? { timeZone } : undefined) : none;
const commaList = (value: string) => value.split(',').map(item => item.trim()).filter(Boolean);
/** Event triggers offered in the editor; the mail ones take the account's new mail before the 받은 요청 bot. */
const triggerProviders: EventProvider[] = ['gmail', 'imap', 'dooray', 'github'];
const isMail = (provider: EventProvider) => provider !== 'github';
const googleState: Record<GoogleAccountInfo['status'], [string, string]> = { connected: ['연결됨', 'Connected'], error: ['오류', 'Error'], reauth_required: ['다시 로그인 필요', 'Sign in again'] };
interface JudgingMail { subject: string; from: string; parkedAt: string }

/** Automations of one bot, laid out for the bot detail pane: a list, or one automation's editor. `initialRoutineId` opens an automation (or 'new'). */
export function AutomationPanel({ sessionId, initialRoutineId, botName, t, onGitHub }: { sessionId: string | null; initialRoutineId?: string | null; botName?: string; t: Translate; onGitHub: () => void }) {
  const none = t('없음', 'None');
  const runStatus: Record<RoutineRun['status'], string> = { awaiting_approval: t('승인 대기', 'Awaiting approval'), waiting_network: t('네트워크 대기', 'Waiting for network'), waiting_queue: t('대기열 자리 대기', 'Waiting for queue space'), queued: t('대기열', 'Queued'), running: t('실행 중', 'Running'), succeeded: t('성공', 'Succeeded'), failed: t('실패', 'Failed'), cancelled: t('취소됨', 'Cancelled'), interrupted: t('중단됨', 'Interrupted'), deferred: t('연기됨 (오프라인)', 'Deferred (offline)'), tested: t('테스트됨', 'Tested') };
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState(initialRoutineId === 'new');
  const [defaultZone, setDefaultZone] = useState(osTimezone);
  const [draft, setDraft] = useState<Draft>(() => blank(osTimezone()));
  const [runs, setRuns] = useState<RoutineRun[]>([]);
  const [runOffset, setRunOffset] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState('');
  const [secret, setSecret] = useState<{ token: string; path: string } | null>(null);
  const [connections, setConnections] = useState<ListenerConnection[]>([]);
  const [gmailAccounts, setGmailAccounts] = useState<GoogleAccountInfo[]>([]);
  const [doorayAccount, setDoorayAccount] = useState<DoorayAccountInfo | null>(null);
  const [imapAccounts, setImapAccounts] = useState<ImapAccountInfo[]>([]);
  const [eventLog, setEventLog] = useState<{ events: RoutineEventLogEntry[]; waiting: number; judging: JudgingMail[] }>({ events: [], waiting: 0, judging: [] });
  const outcomeLabel: Record<RoutineEventOutcome, string> = { queued: t('대기', 'Waiting'), run: t('실행', 'Run'), filtered: t('조건 불일치', 'Condition not met'), before_enable: t('켜기 전 이벤트', 'Before activation'), limit: t('한도 초과', 'Over the limit'), dropped: t('대기열 가득', 'Queue full'), judge_failed: t('조건 확인 실패', 'Condition check failed'), rejected: t('시작 못 함', 'Could not start'), stopped: t('자동화 꺼짐', 'Automation off'), failed: t('확인 실패', 'Check failed') };
  const selected = routines.find(routine => routine.id === editing);
  /** Where the selected routine's events come from (its 최근 이벤트 list), or null for timed routines. */
  const eventSource = selected?.schedule.kind === 'provider' ? selected.schedule.provider : selected?.schedule.kind === 'webhook' ? 'webhook' : selected?.schedule.kind === 'watch' ? 'watch' : null;
  const load = async () => { const data = await request<{ routines: Routine[] }>(`/api/routines${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`); setRoutines(data.routines); };
  const loadRuns = async (id: string, offset = 0) => { const data = await request<{ runs: RoutineRun[] }>(`/api/routines/${id}/runs?limit=30&offset=${offset}`); setRuns(data.runs); setRunOffset(offset); };
  const loadSources = useCallback(async () => {
    const [listeners, google, dooray, imap] = await Promise.all([request<{ connections: ListenerConnection[] }>('/api/listeners'), request<GoogleStatus>('/api/google/status'), request<DoorayStatus>('/api/dooray/status'), request<ImapStatus>('/api/imap/accounts')]);
    setConnections(listeners.connections);
    setGmailAccounts(google.accounts.filter(account => account.gmail));
    setDoorayAccount(dooray.account);
    setImapAccounts(imap.accounts);
  }, []);
  useEffect(() => {
    let alive = true;
    const apply = (preferences: Preferences) => { const zone = resolveTimezone(preferences); setDefaultZone(zone); setDraft(current => current.name || current.prompt ? current : { ...current, timezone: zone }); };
    const changed = (event: Event) => { if (alive) apply((event as CustomEvent<Preferences>).detail); };
    request<Preferences>('/api/preferences').then(preferences => { if (alive) apply(preferences); }).catch(() => {});
    window.addEventListener('my-bot:preferences', changed);
    void loadSources().catch(reason => { if (alive) setError(String(reason)); });
    const reloadSources = () => { void loadSources().catch(() => {}); };
    const stop = watchFeatures(topic => { if (topic === 'listeners' || topic === 'google' || topic === 'dooray' || topic === 'imap') reloadSources(); }, reloadSources);
    return () => { alive = false; window.removeEventListener('my-bot:preferences', changed); stop(); };
  }, [loadSources]);
  useEffect(() => {
    let alive = true;
    setEditing(null); setDraft(blank(defaultZone)); setRuns([]); setSecret(null); setPreview('');
    request<{ routines: Routine[] }>(`/api/routines${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`).then(data => {
      if (!alive) return;
      setRoutines(data.routines);
      const initial = data.routines.find(routine => routine.id === initialRoutineId);
      if (initial) select(initial);
    }).catch(reason => { if (alive) setError(String(reason)); });
    return () => { alive = false; };
    // Bot switches reset the editor; a preference change only updates the default zone of an untouched draft (first effect).
  }, [sessionId]);
  useEffect(() => {
    if (!editing) return;
    let alive = true;
    const refresh = () => {
      void request<{ runs: RoutineRun[] }>(`/api/routines/${editing}/runs?limit=30&offset=${runOffset}`).then(data => { if (alive) setRuns(data.runs); }).catch(reason => { if (alive) setError(String(reason)); });
      void request<{ routines: Routine[] }>(`/api/routines${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`).then(data => { if (alive) setRoutines(data.routines); }).catch(reason => { if (alive) setError(String(reason)); });
    };
    const events = () => {
      if (!eventSource) { setEventLog({ events: [], waiting: 0, judging: [] }); return; }
      const mail = eventSource !== 'webhook' && eventSource !== 'github' && eventSource !== 'watch';
      void Promise.all([request<{ events: RoutineEventLogEntry[]; waiting: number }>(`/api/routines/${editing}/events`), mail ? request<{ mails: JudgingMail[] }>(`/api/routines/${editing}/mail-judging`) : Promise.resolve({ mails: [] })])
        .then(([log, judging]) => { if (alive) setEventLog({ events: log.events.slice(0, 30), waiting: log.waiting, judging: judging.mails }); })
        .catch(reason => { if (alive) setError(String(reason)); });
    };
    refresh(); events();
    const stop = watchFeatures(topic => { if (topic === 'routines') refresh(); if (topic === 'routine-events' || topic === 'mail-owners') events(); }, () => { refresh(); events(); });
    return () => { alive = false; stop(); };
  }, [editing, runOffset, sessionId, eventSource]);
  const act = async (operation: () => Promise<void>) => { setBusy(true); setError(''); setNotice(''); try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); } };
  const select = (routine: Routine) => {
    const timing = routine.schedule;
    setEditing(routine.id); setDraft({ name: routine.name, prompt: routine.prompt, kind: timing.kind, timezone: timing.timezone, expression: timing.kind === 'cron' ? timing.expression : '0 9 * * 1-5', minutes: timing.kind === 'interval' ? String(timing.minutes) : '60', at: timing.kind === 'once' ? timing.at : '', enabled: routine.enabled, provider: routine.eventFilter.provider, types: routine.eventFilter.types.join(', '), senders: routine.eventFilter.senders.join(', '), matches: JSON.stringify(routine.eventFilter.matches, null, 2), keywords: routine.eventFilter.keywords.join(', '), automated: routine.eventFilter.automated === 'include', description: routine.eventFilter.description, eventProvider: timing.kind === 'provider' ? timing.provider : 'github', connectionId: timing.kind === 'provider' ? timing.connectionId : '', event: timing.kind === 'provider' ? timing.event : 'issues', source: timing.kind === 'provider' ? timing.source : '', url: timing.kind === 'watch' ? timing.url : '', selector: timing.kind === 'watch' ? timing.selector : '', watchMode: timing.kind === 'watch' ? timing.mode : 'items', watchMinutes: timing.kind === 'watch' ? String(timing.minutes) : '60' });
    setSecret(null); setPreview(''); setRuns([]); setRunOffset(0); setNotice(''); setCreating(false);
  };
  const reset = () => { setEditing(null); setCreating(false); setDraft(blank(defaultZone)); setRuns([]); setSecret(null); setPreview(''); setRunOffset(0); };
  const save = () => act(async () => {
    const target = selected?.sessionId ?? sessionId; if (!target) throw new Error(t('봇을 먼저 선택', 'Select a bot first'));
    let timing: RoutineSchedule;
    if (draft.kind === 'cron') timing = { kind: 'cron', expression: draft.expression, timezone: draft.timezone };
    else if (draft.kind === 'interval') timing = { kind: 'interval', minutes: Number(draft.minutes), timezone: draft.timezone };
    else if (draft.kind === 'once') timing = { kind: 'once', at: draft.at, timezone: draft.timezone };
    else if (draft.kind === 'provider') timing = { kind: 'provider', timezone: draft.timezone, provider: draft.eventProvider, connectionId: draft.connectionId, event: draft.event, source: draft.source.trim() };
    else if (draft.kind === 'watch') timing = { kind: 'watch', timezone: draft.timezone, url: draft.url.trim(), selector: draft.selector.trim(), mode: draft.watchMode, minutes: Number(draft.watchMinutes) };
    else timing = { kind: 'webhook', timezone: draft.timezone };
    let matches: unknown; try { matches = JSON.parse(draft.matches); } catch { throw new Error(t('페이로드 필터는 올바른 JSON이어야 함', 'Payload filters must be valid JSON')); }
    const payload = { name: draft.name, prompt: draft.prompt, sessionId: target, enabled: draft.enabled, ...(selected && JSON.stringify(selected.schedule) === JSON.stringify(timing) ? {} : { schedule: timing }), eventFilter: { provider: draft.kind === 'provider' ? (draft.eventProvider === 'github' ? 'github' : 'generic') : draft.provider, types: commaList(draft.types), senders: commaList(draft.senders), matches, keywords: commaList(draft.keywords), automated: draft.automated ? 'include' : 'exclude', description: timing.kind === 'provider' || timing.kind === 'webhook' || timing.kind === 'watch' ? draft.description.trim() : '' } };
    const data = await request<{ routine: Routine }>(editing ? `/api/routines/${editing}` : '/api/routines', editing ? 'PATCH' : 'POST', payload);
    await load(); select(data.routine); setNotice(draft.kind === 'watch' ? t('자동화 저장됨\n켤 때 페이지를 한 번 확인해 지금 있는 내용은 이미 본 것으로 처리\n이후 새로 생기거나 바뀐 것만 실행 · My-bot과 봇 브라우저가 켜져 있는 동안에만 확인', 'Automation saved\nThe page is checked once when you turn it on; what is there then counts as already seen\nOnly what is new or changed afterwards runs · checked only while My-bot and the bot browser are on') : draft.kind === 'provider' ? t('자동화 저장됨\n이벤트는 My-bot이 켜져 있는 동안에만 수신·확인\n활성화 이후의 이벤트만 실행', 'Automation saved\nEvents are received only while My-bot is running\nOnly events after activation run') : t('자동화 저장됨\n※ 이 컴퓨터가 켜져 있는 동안에만 예약 실행', 'Automation saved\n※ Scheduled runs happen only while this computer is on'));
  });
  const sourceOptions: { id: string; label: string; provider: EventProvider; state: string; grants: { id: string; name: string }[]; truncated: boolean }[] = [
    ...connections.map(connection => ({ id: connection.id, label: connection.label, provider: connection.provider, state: listenerStateLabel[connection.state], grants: connection.grants, truncated: connection.grantsTruncated })),
    ...gmailAccounts.map(account => ({ id: account.id, label: account.email, provider: 'gmail' as const, state: t(...googleState[account.status]), grants: [], truncated: false })),
    ...(doorayAccount ? [{ id: doorayAccount.memberId, label: doorayAccount.email ? `${doorayAccount.name} (${doorayAccount.email})` : doorayAccount.name, provider: 'dooray' as const, state: doorayAccount.status === 'connected' ? t('연결됨', 'Connected') : t('토큰 거부됨', 'Token rejected'), grants: [], truncated: false }] : []),
    ...imapAccounts.map(account => ({ id: account.id, label: `${account.label} (${account.user})`, provider: 'imap' as const, state: account.status === 'connected' ? t('연결됨', 'Connected') : t('오류', 'Error'), grants: [], truncated: false })),
  ];
  const accountOptions = sourceOptions.filter(option => option.provider === draft.eventProvider);
  const mailTrigger = draft.kind === 'provider' && isMail(draft.eventProvider);
  const chosen = sourceOptions.find(option => option.id === draft.connectionId);
  const eventKind = providerEvents[draft.eventProvider].find(item => item.id === draft.event);
  const testOrRun = (test: boolean) => act(async () => {
    if (!editing) return;
    const data = await request<AutomationPreview & { run: RoutineRun }>(`/api/routines/${editing}/run`, 'POST', { test });
    if (test) { setPreview(data.preview); setNotice(data.notice); }
    else setNotice(t('실행 생성됨 · 승인·대기·완료는 별도 상태 (아래 실행 기록에서 확인)', 'Run created · approval, queue and completion are separate states (see run history below)'));
    await loadRuns(editing);
  });
  return <section className="automation-panel routine-panel" aria-label={t('자동화', 'Automation')}>
    {error && <p className="automation-message" role="alert">{error}</p>}{notice && <p className="automation-message" role="status">{notice}</p>}
    {!creating && !selected ? <>
      <div className="routine-list-head"><h3>{t('자동화', 'Automation')}</h3><span className="gk-spacer" /><button type="button" className="gk-icon-button" disabled={busy} aria-label={t('자동화 새로고침', 'Refresh automations')} title={t('새로고침', 'Refresh')} onClick={() => void act(load)}><Icon name="refresh" size={16} /></button><button type="button" className="gk-primary" disabled={busy || !sessionId} onClick={() => { reset(); setCreating(true); }}><Icon name="plus" size={14} />{t('새 자동화', 'New automation')}</button></div>
      {!routines.length ? <div className="gk-empty"><Icon name="calendar-clock" size={24} /><p>{t('자동화 없음 · 정해진 시간이나 이벤트에 이 봇이 할 일 등록', 'No automations · schedule work for this bot by time or event')}</p></div> : <ul className="routine-list" aria-label={t('저장된 자동화', 'Saved automations')}>{routines.map(routine => <li key={routine.id}><button type="button" className="routine-row" disabled={busy} onClick={() => select(routine)}>
        <Icon name="clock" size={16} className={`routine-dot ${routine.enabled ? 'on' : 'off'}`} />
        <span><strong>{routine.name}</strong><small>{routine.enabled ? '' : t('일시정지 · ', 'Paused · ')}{routine.schedule.kind === 'provider' ? t(`${triggerLabel(routine.schedule, t)} 때`, `On ${triggerLabel(routine.schedule, t)}`) : routine.schedule.kind === 'watch' ? t(`웹페이지 변화 · ${routine.schedule.minutes}분마다`, `Web page change · every ${routine.schedule.minutes} min`) : t(`다음 실행 ${dateLabel(routine.nextRunAt, none, routine.schedule.timezone)}`, `Next run ${dateLabel(routine.nextRunAt, none, routine.schedule.timezone)}`)}{routine.owner ? ` · ${routine.owner}` : ''}</small></span>
        <Icon name="chevron-right" size={14} />
      </button></li>)}</ul>}
      <p className="automation-help">{t('※ 이 컴퓨터와 My-bot이 켜져 있어야 실행\n재시작 후 밀린 실행은 자동화당 1회만 실행', '※ Runs only while this computer and My-bot are on\nAfter a restart, missed runs execute once per automation').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p>
      <EventSourcesPanel connections={connections} onChanged={loadSources} onGitHub={onGitHub} />
    </> : <div className="routine-editor">
    <div className="routine-toolbar">
      <button type="button" className="gk-icon-button" disabled={busy} aria-label={t('자동화 목록으로', 'Back to automations')} title={t('자동화 목록', 'Automations')} onClick={reset}><Icon name="chevron-left" size={16} /></button>
      <label className="routine-active"><input type="checkbox" disabled={busy} checked={draft.enabled} onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />{t('활성', 'Active')}</label>
      <span className="gk-spacer" />
      {selected && <>
        <button type="button" disabled={busy} onClick={() => { if (window.confirm(t('자동화를 삭제합니까?\n※ 실행 중·대기 중인 작업은 먼저 중지', 'Delete this automation?\n※ Stop active or queued turns first'))) void act(async () => { await request(`/api/routines/${selected.id}`, 'DELETE'); await load(); reset(); }); }}>{t('삭제', 'Delete')}</button>
        <button type="button" className="gk-primary" disabled={busy} onClick={() => void testOrRun(true)} title={t('안전 테스트: 저장된 지시를 미리 볼 뿐 동작은 실행하지 않음', 'Safe test: previews the saved instruction without running any action')}>{t('테스트 실행', 'Test run')}</button>
      </>}
    </div>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>{t('이름', 'Name')}<input value={draft.name} required maxLength={120} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
      <label>{t('지시 (또는 /스킬 명령)', 'Instruction (or /skill command)')}<textarea rows={6} required maxLength={24000} value={draft.prompt} onChange={event => setDraft({ ...draft, prompt: event.target.value })} /></label>
      <div className="gk-section-label">{t('실행 시점', 'When to run')}</div>
      <div className="gk-card routine-when">
      <div className="automation-row"><label>{t('일정 종류', 'Schedule')}<select value={draft.kind === 'provider' ? `provider:${draft.eventProvider}` : draft.kind} onChange={event => { const value = event.target.value; if (value.startsWith('provider:')) { const provider = value.slice('provider:'.length) as EventProvider; setDraft({ ...draft, kind: 'provider', eventProvider: provider, event: draft.eventProvider === provider ? draft.event : providerEvents[provider][0]!.id, connectionId: draft.eventProvider === provider ? draft.connectionId : '', source: draft.eventProvider === provider ? draft.source : '' }); } else setDraft({ ...draft, kind: value as RoutineSchedule['kind'] }); }}><option value="cron">{t('요일·시각 반복', 'Calendar schedule (cron)')}</option><option value="interval">{t('일정 간격', 'Fixed interval')}</option><option value="once">{t('1회 실행', 'One-time')}</option>{triggerProviders.map(provider => <option key={provider} value={`provider:${provider}`}>{providerLabel(provider, t)} · {provider === 'github' ? t('이벤트', 'events') : t('새 메일', 'new mail')}</option>)}<option value="watch">{t('웹페이지 변화', 'Web page change')}</option><option value="webhook">{t('웹훅·이벤트 수신만', 'Webhook/event only')}</option></select></label><label>{t('시간대', 'Time zone')}<input required value={draft.timezone} placeholder="Asia/Seoul" onChange={event => setDraft({ ...draft, timezone: event.target.value })} /></label></div>
      {draft.kind === 'provider' && <fieldset className="automation-trigger"><legend>{t('이벤트 트리거', 'Event trigger')}</legend>
        {!accountOptions.length && <p>{draft.eventProvider === 'github' ? t('GitHub 계정 없음 → 자동화 목록에서 연결 → GitHub 열기', 'No GitHub account → open Connections → GitHub from the automation list') : draft.eventProvider === 'dooray' ? t('연결된 두레이 계정 없음 → 연결 → 두레이에서 연결', 'No Dooray account → connect under Connections → Dooray') : draft.eventProvider === 'imap' ? t('연결된 기타 메일함 없음 → 연결 → 기타 메일에서 연결', 'No other email account → connect under Connections → Other email') : t('연결된 Gmail 계정 없음 → 연결 → Gmail에서 로그인', 'No connected Gmail account → sign in under Connections → Gmail')}</p>}
        <div className="automation-row">
          <label>{t('계정', 'Account')}<select value={draft.connectionId} onChange={event => setDraft({ ...draft, connectionId: event.target.value })}><option value="">{t('계정 선택…', 'Choose an account…')}</option>{accountOptions.map(option => <option key={option.id} value={option.id}>{option.label} ({option.state})</option>)}</select></label>
          {!mailTrigger && <label>{t('이벤트', 'Event')}<select value={draft.event} onChange={event => { const nextEvent = providerEvents[draft.eventProvider].find(item => item.id === event.target.value); setDraft({ ...draft, event: event.target.value, source: nextEvent?.source === 'none' ? '' : draft.source }); }}>{providerEvents[draft.eventProvider].map(item => <option key={item.id} value={item.id}>{providerEventLabel(draft.eventProvider, item.id, t)}</option>)}</select></label>}
        </div>
        {eventKind && eventKind.source !== 'none' && <label>{t('저장소 (owner/name)', 'Repository (owner/name)')}<input list="automation-trigger-sources" value={draft.source} required={eventKind.source === 'required'} placeholder="owner/repository" onChange={event => setDraft({ ...draft, source: event.target.value })} /><datalist id="automation-trigger-sources">{(chosen?.grants ?? []).map(grant => <option key={grant.id} value={grant.id}>{grant.name}</option>)}</datalist><small>{chosen ? t(`접근 가능한 ${chosen.grants.length}${chosen.truncated ? '+' : ''}개 중 선택 또는 직접 입력`, `Pick from ${chosen.grants.length}${chosen.truncated ? '+' : ''} accessible items or type one`) : t('먼저 계정 선택', 'Choose an account first')}</small></label>}
        {eventKind && !mailTrigger && <small>{t('이벤트 형식', 'Event format')}: {eventKind.description}<br />{t('아래 필터의 유형·보낸 사람은 이 값과 비교', 'The type and sender filters below are compared with these values')}</small>}
        {chosen && <small>{t('연결 상태', 'Connection')}: {chosen.state}<br />{t('활성화(재활성화) 이후의 이벤트만 실행 (과거 이벤트는 재생 안 함)', 'Only events after activation run (no replay of past events)')}<br />{t('실행 중에는 다음 이벤트가 대기', 'The next event waits while a run is in progress')}</small>}
        {draft.eventProvider === 'imap' && <small>{t('기타 메일은 IMAP 프로토콜로 연결합니다.', 'Other email connects over the IMAP protocol.')}</small>}
        {mailTrigger && <p className="automation-help">{t('이 계정의 새 메일 중 아래 조건에 맞는 메일은 받은 요청 봇 대신 이 자동화가 처리\n같은 계정에 자동화가 여럿이면 먼저 만든 자동화가 먼저 확인\n맞는 자동화가 없거나 실행하지 못하면 받은 요청 봇이 받음 (알림으로 알려 줌, 이 계정의 받은 요청 봇 전달이 꺼져 있으면 기록만)\n메일은 보내지 않음: 답장은 임시보관함 초안까지\n예: 보낸 사람 *@거래처.com + 조건 "견적 요청일 때만" → 견적 메일만 이 자동화가 정리', 'New mail of this account that meets the conditions below goes to this automation instead of the 받은 요청 bot\nAutomations on one account are checked in creation order\nMail not handled by an automation, or mail an automation cannot run, goes to the 받은 요청 bot (you are notified; only recorded when 받은 요청 delivery is off for this account)\nNothing is sent: a reply ends as a draft\nExample: sender *@client.com + condition "only quote requests" → only quote mail goes to this automation').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p>}
      </fieldset>}
      {draft.kind === 'watch' && <fieldset className="automation-trigger"><legend>{t('웹페이지 감시', 'Web page watch')}</legend>
        <label>{t('웹페이지 주소', 'Page address')}<input type="url" required value={draft.url} placeholder="https://example.com/notices" onChange={event => setDraft({ ...draft, url: event.target.value })} /></label>
        <label>{t('감시할 부분 (CSS 선택자)', 'Part to watch (CSS selector)')}<input required maxLength={300} value={draft.selector} placeholder=".notice-list li" onChange={event => setDraft({ ...draft, selector: event.target.value })} /></label>
        <div className="automation-row">
          <label>{t('감시 방식', 'Watch for')}<select value={draft.watchMode} onChange={event => setDraft({ ...draft, watchMode: event.target.value as 'items' | 'value' })}><option value="items">{t('새 항목이 생길 때', 'New items appear')}</option><option value="value">{t('값이 바뀔 때', 'The value changes')}</option></select></label>
          <label>{t('확인 간격 (분)', 'Check every (min)')}<input type="number" required min={15} max={1440} step={1} value={draft.watchMinutes} onChange={event => setDraft({ ...draft, watchMinutes: event.target.value })} /></label>
        </div>
        <small>{t('봇 브라우저에서 확인 · 최소 15분 · 모든 자동화를 합쳐 5개 페이지까지\n새 항목: 선택한 부분이 여러 개일 때 처음 200개 중 새로 생긴 것\n저장할 때 한 번 확인해 보고, 읽지 못하면 자동화가 꺼진 채로 유지', 'Checked in the bot browser · at least 15 minutes · up to 5 pages across all automations\nNew items: what is new among the first 200 matches of the selector\nThe page is checked once when saving; if it cannot be read the automation stays off').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</small>
      </fieldset>}
      {(draft.kind === 'provider' || draft.kind === 'webhook' || draft.kind === 'watch') && <fieldset className="automation-trigger"><legend>{t('실행 조건 (선택)', 'Conditions (optional)')}</legend>
        <label>{t('조건 (평소 말로)', 'Condition (plain words)')}<textarea rows={2} maxLength={500} value={draft.description} placeholder={draft.kind === 'watch' ? t('예: 가격이 내려갔을 때만', 'e.g. only when the price drops') : mailTrigger ? t('예: 고객이 버그를 알릴 때만', 'e.g. only when a customer reports a bug') : t('예: 리뷰 요청일 때만', 'e.g. only review requests')} onChange={event => setDraft({ ...draft, description: event.target.value })} /><small>{t('이벤트마다 봇의 모델이 먼저 확인하고 맞을 때만 실행 · 확인은 1시간에 120번까지', 'The bot’s model checks each event first and runs only on a match · up to 120 checks an hour')}{mailTrigger ? t(' · 확인 중인 메일은 아래 “최근 이벤트”에 “자동화 작업 조건 확인 중”으로 표시 · 5분 안에 끝나지 않으면 받은 요청 봇이 받음', ' · mail being checked shows under “Recent events” as “자동화 작업 조건 확인 중” · not settled in 5 minutes → the 받은 요청 bot takes it') : ''}</small></label>
        <label>{t('포함 단어 (쉼표 구분, 비우면 모두)', 'Words to include (comma-separated; blank = any)')}<input value={draft.keywords} placeholder={mailTrigger ? '견적, 발주' : 'urgent, bug'} onChange={event => setDraft({ ...draft, keywords: event.target.value })} /></label>
        {draft.kind !== 'watch' && <label className="routine-active"><input type="checkbox" checked={draft.automated} onChange={event => setDraft({ ...draft, automated: event.target.checked })} />{mailTrigger ? t('자동 발송 메일(알림·뉴스레터)도 처리', 'Also handle automated mail (notifications, newsletters)') : t('자동 발생 이벤트도 실행', 'Also run automated events')}</label>}
      </fieldset>}
      {draft.kind === 'cron' && <label>{t('Cron 식 (분 시 일 월 요일)', 'Cron expression (minute hour day month weekday)')}<input required value={draft.expression} placeholder="0 9 * * 1-5" onChange={event => setDraft({ ...draft, expression: event.target.value })} /><small>{t('5개 필드 · 위 시간대 기준 (서머타임 포함)', 'Five fields · evaluated in the time zone above, including daylight saving')}</small></label>}
      {draft.kind === 'interval' && <label>{t('간격 (분)', 'Interval (minutes)')}<input required type="number" min={1} max={525600} step={1} value={draft.minutes} onChange={event => setDraft({ ...draft, minutes: event.target.value })} /><small>{t('경과 시간 기준 (서머타임과 무관)', 'Measured in elapsed time (unaffected by daylight saving)')}</small></label>}
      {draft.kind === 'once' && <label>{t('실행 일시 (시간대 오프셋 포함)', 'Run date and time (with UTC offset)')}<input required value={draft.at} placeholder="2026-12-01T09:00:00+09:00" onChange={event => setDraft({ ...draft, at: event.target.value })} /><small>{t('Z 또는 ±HH:MM 필수 (서머타임 모호성 방지)', 'Include Z or ±HH:MM (avoids daylight-saving ambiguity)')}</small></label>}
      </div>
      {draft.kind !== 'watch' && <details className="automation-details"><summary>{draft.kind === 'provider' ? t('이벤트 필터 (선택)', 'Event filters (optional)') : t('수신 웹훅 이벤트 필터', 'Incoming webhook event filters')}</summary>{draft.kind === 'provider' ? <p>{(mailTrigger ? t('걸러내는 기준: 보낸 사람(From 주소 또는 *@도메인)·payload 값(subject·snippet·automated)\n맞지 않는 메일은 다음 자동화나 받은 요청 봇이 받음 (평소 말 조건에서 빠진 메일만 이 자동화 기록에 남음)', 'Filters: sender (From address or *@domain), payload values (subject, snippet, automated)\nMail that does not match goes to the next automation or the 받은 요청 bot (only mail the plain-language condition rejects is logged here)') : t('걸러내는 기준: 이벤트 유형(예: issue.opened)·보낸 사람(GitHub 로그인)·payload 값\n조건에 맞지 않는 이벤트는 실행 없이 기록만 됨', 'Filters: event type (e.g. issue.opened), sender (GitHub login), payload values\nNon-matching events are only logged, not run')).split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p> : <><p>{t('인증된 수신 JSON용 선택 필터\n※ GitHub 선택은 payload 필드 해석만 지정 (구독 설치·인증 아님)\n요청 인증은 직접 구성한 신뢰 릴레이에서 처리', 'Optional filters for authenticated incoming JSON\n※ Choosing GitHub only selects payload fields (it does not subscribe or authorize)\nAuthenticate requests with your own trusted relay').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p><label>{t('Payload 형식', 'Payload format')}<select value={draft.provider} onChange={event => setDraft({ ...draft, provider: event.target.value as RoutineEventFilter['provider'] })}><option value="generic">{t('일반 JSON (type / sender)', 'Generic JSON (type / sender)')}</option><option value="github">GitHub (X-GitHub-Event / sender.login)</option></select></label></>}<label>{t('허용 이벤트 유형 (쉼표 구분, 비우면 모두)', 'Allowed event types (comma-separated; blank = any)')}<input value={draft.types} placeholder={draft.kind === 'provider' ? 'issue.opened, pull_request.merged' : 'message, app_mention'} onChange={event => setDraft({ ...draft, types: event.target.value })} /></label><label>{t('허용 보낸 사람 (쉼표 구분, 비우면 모두)', 'Allowed senders (comma-separated; blank = any)')}<input value={draft.senders} placeholder={mailTrigger ? 'kim@client.com, *@client.com' : undefined} onChange={event => setDraft({ ...draft, senders: event.target.value })} /></label><label>{t('Payload 값 필터 (JSON 배열)', 'Exact payload filters (JSON array)')}<textarea rows={4} value={draft.matches} onChange={event => setDraft({ ...draft, matches: event.target.value })} /><small>{t('예', 'Example')}: [{draft.kind === 'provider' ? '{"path":"issue.state","equals":"open"}' : '{"path":"action","equals":"opened"}'}]<br />{t('점(.) 경로와 단순 값 일치만 지원', 'Dot paths and primitive equality only')}</small></label></details>}
      <div className="automation-actions"><button type="submit" disabled={busy || (!sessionId && !editing)}><Icon name="save" size={16} />{editing ? t('변경 저장', 'Save changes') : t('자동화 만들기', 'Create automation')}</button></div>
      {!sessionId && !editing && <p>{t('자동화를 만들려면 봇 선택', 'Select a bot before creating an automation')}</p>}
    </form>
    {selected && <>
      {preview && <section className="automation-use"><h3>{t('테스트 미리보기', 'Test preview')}</h3><pre className="automation-preview">{preview}</pre></section>}
      <section className="automation-use"><h3>{t('저장된 자동화', 'Saved automation')}</h3><p>{t('봇', 'Bot')}: {botName || <code>{selected.sessionId}</code>}{selected.owner && <><br />{t('설치', 'Installed by')}: <code>{selected.owner}</code></>}<br />{selected.schedule.kind === 'provider' ? <>{t('트리거', 'Trigger')}: {triggerLabel(selected.schedule, t)} · {sourceOptions.find(option => option.id === (selected.schedule.kind === 'provider' ? selected.schedule.connectionId : ''))?.state ?? t('연결 없음', 'Not connected')}</> : selected.schedule.kind === 'watch' ? <>{t(`웹페이지 변화 · ${selected.schedule.minutes}분마다 확인`, `Web page change · checked every ${selected.schedule.minutes} min`)} · <code>{selected.schedule.url}</code></> : <>{t('다음 실행', 'Next run')}: {dateLabel(selected.nextRunAt, none, selected.schedule.timezone)} · {selected.schedule.timezone}</>}</p><p>{t('테스트·실행 전 변경 저장 필요\n일시정지: 이후 예약과 새 웹훅 실행 차단 (승인·네트워크 대기 중인 실행은 취소, 대기열·실행 중인 작업은 취소 안 됨 → 대화에서 중지)\n[지금 실행]: 일시정지 상태에서도 1회 실행 가능', 'Save changes before testing or running\nPause blocks future schedules and new webhook runs (runs awaiting approval or the network are cancelled; queued or running turns are not → stop them in the conversation)\nRun now: runs once even while paused').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p><div className="automation-actions"><button type="button" disabled={busy} onClick={() => void testOrRun(false)}><Icon name="play" size={16} />{t('지금 실행', 'Run now')}</button></div></section>
      {selected.schedule.kind !== 'provider' && selected.schedule.kind !== 'watch' && <section className="automation-use"><h3>{t('웹훅 인증', 'Webhook authentication')}</h3><p>{t('JSON 최대 64 KiB\n토큰은 해시로만 저장 · 교체 시 이전 토큰은 즉시 무효\n보낸 사람·이벤트 필드는 필터일 뿐 제공자 서명 검증이 아님\n이 토큰을 쓰는 신뢰 릴레이 필요\n웹훅·이벤트로 시작한 실행은 수동·예약 실행과 승인이 따로임\n승인 카드에서 "항상 허용"을 고르면 이 자동화의 같은 트리거(웹훅 또는 이벤트)로 시작한 이후 실행은 묻지 않음 (자동화 이름·내용이 바뀌면 다시 물음)', 'JSON up to 64 KiB\nTokens are stored only as hashes · rotating invalidates the old token at once\nSender and event fields are filters, not provider signature checks\nA trusted relay using this token is required\nApproval for runs started by a webhook or event is separate from manual or scheduled runs\nChoosing "Always allow" on its approval card lets this automation’s later runs from the same trigger (webhook or event) start without asking (changing the automation name or prompt asks again)').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p><div className="automation-actions"><button type="button" disabled={busy} onClick={() => { if (!selected.webhookEnabled || window.confirm(t('웹훅 토큰을 교체합니까?\n※ 기존 호출은 동작 중지', 'Rotate the webhook token?\n※ Existing callers will stop working'))) void act(async () => { const data = await request<{ token: string; path: string; notice: string }>(`/api/routines/${selected.id}/token`, 'POST', {}); setSecret({ token: data.token, path: data.path }); setNotice(data.notice); await load(); }); }}><Icon name="key" size={16} />{selected.webhookEnabled ? t('토큰 교체', 'Rotate token') : t('웹훅 켜기·토큰 발급', 'Enable webhook / issue token')}</button>{selected.webhookEnabled && <button type="button" disabled={busy} onClick={() => void act(async () => { await request(`/api/routines/${selected.id}/token`, 'DELETE'); setSecret(null); await load(); setNotice(t('웹훅 해제됨 · 토큰 폐기됨', 'Webhook disabled · token revoked')); })}>{t('토큰 폐기', 'Revoke token')}</button>}</div>{secret && <div className="automation-secret"><p>{t('지금 복사 · 이 자동화를 벗어나면 토큰이 다시 표시되지 않음', 'Copy now · the token is not shown again after you leave this automation')}</p><label>{t('엔드포인트', 'Endpoint')}<input readOnly value={`${window.location.origin}${secret.path}`} onFocus={event => event.target.select()} /></label><label>{t('Authorization 헤더', 'Authorization header')}<input readOnly value={`Bearer ${secret.token}`} onFocus={event => event.target.select()} /></label><button type="button" onClick={() => setSecret(null)}>{t('토큰 숨기기', 'Hide token')}</button></div>}{!secret && selected.webhookEnabled && <p>{t('엔드포인트', 'Endpoint')}: <code>/api/routines/{selected.id}/webhook</code></p>}</section>}
      <section className="automation-use"><h3>{t('실행 기록', 'Run history')}</h3>{!runs.length ? <p>{t('실행 기록 없음', 'No runs yet')}</p> : <ol className="automation-history">{runs.map(run => <li key={run.id}><div><span>{dateLabel(run.startedAt, none, defaultZone)}</span><span className={`gk-badge${run.status === 'succeeded' || run.status === 'tested' ? ' ok' : run.status === 'failed' || run.status === 'interrupted' ? ' danger' : ''}`}>{run.status === 'succeeded' && <Icon name="check" size={12} />}{runStatus[run.status]}</span></div><small>{run.trigger}{run.completedAt ? ` · ${t('완료', 'Finished')}: ${dateLabel(run.completedAt, none, defaultZone)}` : ''}{run.turnId ? ` · ${t('작업', 'Turn')}: ${run.turnId}` : ''}</small>{run.error && <p role="status">{run.error}</p>}</li>)}</ol>}<p className="automation-help">{t('승인 대기·네트워크 대기·대기열은 완료가 아님\n테스트는 지시 펼침만 기록 (동작은 실행 안 함)', 'Awaiting approval, waiting for network and queued do not mean completed\nA test records the expanded instruction only (no action runs)').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p><div className="automation-actions"><button type="button" disabled={busy || runOffset === 0} onClick={() => void act(() => loadRuns(selected.id, Math.max(0, runOffset - 30)))}>{t('최신', 'Newer')}</button><span>{t('실행', 'Runs')} {runs.length ? runOffset + 1 : 0}–{runOffset + runs.length}</span><button type="button" disabled={busy || runs.length < 30} onClick={() => void act(() => loadRuns(selected.id, runOffset + 30))}>{t('이전', 'Older')}</button></div></section>
      {(selected.schedule.kind === 'provider' || selected.schedule.kind === 'webhook' || selected.schedule.kind === 'watch') && <section className="automation-use"><h3>{t('최근 이벤트', 'Recent events')}</h3>
        {!!eventLog.judging.length && <ol className="automation-history">{eventLog.judging.map(mail => <li key={`${mail.parkedAt}-${mail.subject}`}><div><span>{dateLabel(mail.parkedAt, none, defaultZone)}</span><span className="gk-badge">{t('자동화 조건 확인 중', 'Checking automation conditions')}</span></div><small>{mail.subject || t('(제목 없음)', '(no subject)')} · {mail.from}</small></li>)}</ol>}
        {!!eventLog.waiting && <p>{t(`실행 대기 ${eventLog.waiting}건`, `${eventLog.waiting} waiting to run`)}</p>}
        {!eventLog.events.length && !eventLog.judging.length ? <p>{t('받은 이벤트 없음', 'No events yet')}</p> : <ol className="automation-history">{eventLog.events.map(entry => <li key={entry.id}><div><span>{dateLabel(entry.at, none, defaultZone)}</span><span className={`gk-badge${entry.outcome === 'run' ? ' ok' : entry.outcome === 'limit' || entry.outcome === 'dropped' || entry.outcome === 'judge_failed' || entry.outcome === 'rejected' || entry.outcome === 'failed' ? ' danger' : ''}`}>{outcomeLabel[entry.outcome]}</span></div><small>{entry.summary}</small>{entry.reason && <p role="status">{entry.reason}</p>}</li>)}</ol>}
      </section>}
    </>}
    </div>}
  </section>;
}
