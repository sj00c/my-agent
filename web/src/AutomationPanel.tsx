import { useCallback, useEffect, useState } from 'react';
import { Icon } from './Icon';
import { providerEvents, type AutomationPreview, type EventProvider, type ListenerConnection, type Routine, type RoutineEventFilter, type RoutineRun, type RoutineSchedule, type SlackStatus } from '../../shared/automation';
import { resolveTimezone, type Preferences } from '../../shared/preferences';
import { EventSourcesPanel, listenerStateLabel } from './EventSourcesPanel';
import './automation-panel.css';

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}
interface Draft { name: string; prompt: string; kind: RoutineSchedule['kind']; timezone: string; expression: string; minutes: string; at: string; enabled: boolean; provider: RoutineEventFilter['provider']; types: string; senders: string; matches: string; eventProvider: EventProvider; connectionId: string; event: string; source: string }
const blank = (timezone: string): Draft => ({ name: '', prompt: '', kind: 'cron', timezone, expression: '0 9 * * 1-5', minutes: '60', at: '', enabled: true, provider: 'generic', types: '', senders: '', matches: '[]', eventProvider: 'github', connectionId: '', event: 'issues', source: '' });
const osTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const triggerLabel = (schedule: RoutineSchedule) => schedule.kind === 'provider' ? `${schedule.provider} · ${schedule.event}${schedule.source ? ` · ${schedule.source}` : ''}` : schedule.kind;
const dateLabel = (value: string | null, timeZone?: string) => value ? new Date(value).toLocaleString(undefined, timeZone ? { timeZone } : undefined) : 'None';
const commaList = (value: string) => value.split(',').map(item => item.trim()).filter(Boolean);

/** Routines of one bot, laid out for the bot detail pane: a list, or one routine's editor. `initialRoutineId` opens a routine (or 'new'). */
export function AutomationPanel({ sessionId, initialRoutineId }: { sessionId: string | null; initialRoutineId?: string | null }) {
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
  const [slack, setSlack] = useState<SlackStatus | null>(null);
  const selected = routines.find(routine => routine.id === editing);
  const load = async () => { const data = await request<{ routines: Routine[] }>(`/api/routines${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`); setRoutines(data.routines); };
  const loadRuns = async (id: string, offset = 0) => { const data = await request<{ runs: RoutineRun[] }>(`/api/routines/${id}/runs?limit=30&offset=${offset}`); setRuns(data.runs); setRunOffset(offset); };
  const loadSources = useCallback(async () => {
    const [listeners, slackData] = await Promise.all([request<{ connections: ListenerConnection[] }>('/api/listeners'), request<{ status: SlackStatus }>('/api/slack')]);
    setConnections(listeners.connections); setSlack(slackData.status);
  }, []);
  useEffect(() => {
    let alive = true;
    const apply = (preferences: Preferences) => { const zone = resolveTimezone(preferences); setDefaultZone(zone); setDraft(current => current.name || current.prompt ? current : { ...current, timezone: zone }); };
    const changed = (event: Event) => { if (alive) apply((event as CustomEvent<Preferences>).detail); };
    request<Preferences>('/api/preferences').then(preferences => { if (alive) apply(preferences); }).catch(() => {});
    window.addEventListener('my-bot:preferences', changed);
    void loadSources().catch(reason => { if (alive) setError(String(reason)); });
    const interval = window.setInterval(() => { void loadSources().catch(() => {}); }, 15000);
    return () => { alive = false; window.removeEventListener('my-bot:preferences', changed); window.clearInterval(interval); };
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
    refresh(); const interval = window.setInterval(refresh, 5000);
    return () => { alive = false; window.clearInterval(interval); };
  }, [editing, runOffset, sessionId]);
  const act = async (operation: () => Promise<void>) => { setBusy(true); setError(''); setNotice(''); try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); } };
  const select = (routine: Routine) => {
    const timing = routine.schedule;
    setEditing(routine.id); setDraft({ name: routine.name, prompt: routine.prompt, kind: timing.kind, timezone: timing.timezone, expression: timing.kind === 'cron' ? timing.expression : '0 9 * * 1-5', minutes: timing.kind === 'interval' ? String(timing.minutes) : '60', at: timing.kind === 'once' ? timing.at : '', enabled: routine.enabled, provider: routine.eventFilter.provider, types: routine.eventFilter.types.join(', '), senders: routine.eventFilter.senders.join(', '), matches: JSON.stringify(routine.eventFilter.matches, null, 2), eventProvider: timing.kind === 'provider' ? timing.provider : 'github', connectionId: timing.kind === 'provider' ? timing.connectionId : '', event: timing.kind === 'provider' ? timing.event : 'issues', source: timing.kind === 'provider' ? timing.source : '' });
    setSecret(null); setPreview(''); setRuns([]); setRunOffset(0); setNotice(''); setCreating(false);
  };
  const reset = () => { setEditing(null); setCreating(false); setDraft(blank(defaultZone)); setRuns([]); setSecret(null); setPreview(''); setRunOffset(0); };
  const save = () => act(async () => {
    const target = selected?.sessionId ?? sessionId; if (!target) throw new Error('Select a bot first.');
    let timing: RoutineSchedule;
    if (draft.kind === 'cron') timing = { kind: 'cron', expression: draft.expression, timezone: draft.timezone };
    else if (draft.kind === 'interval') timing = { kind: 'interval', minutes: Number(draft.minutes), timezone: draft.timezone };
    else if (draft.kind === 'once') timing = { kind: 'once', at: draft.at, timezone: draft.timezone };
    else if (draft.kind === 'provider') timing = { kind: 'provider', timezone: draft.timezone, provider: draft.eventProvider, connectionId: draft.connectionId, event: draft.event, source: draft.source.trim() };
    else timing = { kind: 'webhook', timezone: draft.timezone };
    let matches: unknown; try { matches = JSON.parse(draft.matches); } catch { throw new Error('Payload filters must be valid JSON.'); }
    const payload = { name: draft.name, prompt: draft.prompt, sessionId: target, enabled: draft.enabled, ...(selected && JSON.stringify(selected.schedule) === JSON.stringify(timing) ? {} : { schedule: timing }), eventFilter: { provider: draft.kind === 'provider' ? draft.eventProvider : draft.provider, types: commaList(draft.types), senders: commaList(draft.senders), matches } };
    const data = await request<{ routine: Routine }>(editing ? `/api/routines/${editing}` : '/api/routines', editing ? 'PATCH' : 'POST', payload);
    await load(); select(data.routine); setNotice(draft.kind === 'provider' ? '루틴을 저장했습니다. 이벤트는 My-bot이 켜져 있는 동안 로컬에서 수신·확인됩니다. 활성화 이후의 이벤트만 실행합니다.' : 'Routine saved. Scheduling works only while this local server is awake.');
  });
  const sourceOptions: { id: string; label: string; provider: EventProvider; state: string; grants: { id: string; name: string }[]; truncated: boolean }[] = [
    ...connections.map(connection => ({ id: connection.id, label: connection.label, provider: connection.provider, state: listenerStateLabel[connection.state], grants: connection.grants, truncated: connection.grantsTruncated })),
    ...(slack?.configured && slack.teamId ? [{ id: 'slack', label: `Slack · ${slack.teamName ?? slack.teamId}`, provider: 'slack' as const, state: listenerStateLabel[slack.state], grants: slack.channels, truncated: false }] : []),
  ];
  const chosen = sourceOptions.find(option => option.id === draft.connectionId);
  const eventKind = providerEvents[draft.eventProvider].find(item => item.id === draft.event);
  const testOrRun = (test: boolean) => act(async () => {
    if (!editing) return;
    const data = await request<AutomationPreview & { run: RoutineRun }>(`/api/routines/${editing}/run`, 'POST', { test });
    if (test) { setPreview(data.preview); setNotice(data.notice); }
    else setNotice('Run created. Approval, queue and completion are separate states; follow run history below.');
    await loadRuns(editing);
  });
  return <section className="automation-panel routine-panel" aria-label="루틴">
    {error && <p className="automation-message" role="alert">{error}</p>}{notice && <p className="automation-message" role="status">{notice}</p>}
    {!creating && !selected ? <>
      <div className="routine-list-head"><h3>루틴</h3><span className="gk-spacer" /><button type="button" className="gk-icon-button" disabled={busy} aria-label="루틴 새로고침" title="새로고침" onClick={() => void act(load)}><Icon name="refresh" size={16} /></button><button type="button" className="gk-primary" disabled={busy || !sessionId} onClick={() => { reset(); setCreating(true); }}><Icon name="plus" size={14} />새 루틴</button></div>
      {!routines.length ? <div className="gk-empty"><Icon name="calendar-clock" size={24} /><p>아직 루틴이 없습니다. 정해진 시간이나 이벤트에 이 봇이 할 일을 만들어 보세요.</p></div> : <ul className="routine-list" aria-label="저장된 루틴">{routines.map(routine => <li key={routine.id}><button type="button" className="routine-row" disabled={busy} onClick={() => select(routine)}>
        <Icon name="clock" size={16} className={`routine-dot ${routine.enabled ? 'on' : 'off'}`} />
        <span><strong>{routine.name}</strong><small>{routine.enabled ? '' : '일시정지 · '}{routine.schedule.kind === 'provider' ? `${triggerLabel(routine.schedule)} 이벤트 수신 시` : `다음 실행 ${dateLabel(routine.nextRunAt, routine.schedule.timezone)}`}{routine.owner ? ` · ${routine.owner}` : ''}</small></span>
        <Icon name="chevron-right" size={14} />
      </button></li>)}</ul>}
      <p className="automation-help">이 컴퓨터와 My-bot 서버가 켜져 있어야 실행됩니다. 재시작 후에는 루틴마다 밀린 실행을 최대 한 번만 제출하며, 실행 중인 회차는 겹치지 않습니다.</p>
      <EventSourcesPanel connections={connections} slack={slack} onChanged={loadSources} />
    </> : <div className="routine-editor">
    <div className="routine-toolbar">
      <button type="button" className="gk-icon-button" disabled={busy} aria-label="루틴 목록으로" title="루틴 목록" onClick={reset}><Icon name="chevron-left" size={16} /></button>
      <label className="routine-active"><input type="checkbox" disabled={busy} checked={selected ? selected.enabled : draft.enabled} onChange={event => { if (!selected) { setDraft({ ...draft, enabled: event.target.checked }); return; } void act(async () => { const data = await request<{ routine: Routine }>(`/api/routines/${selected.id}`, 'PATCH', { enabled: !selected.enabled }); await load(); select(data.routine); }); }} />활성</label>
      <span className="gk-spacer" />
      {selected && <>
        <button type="button" disabled={busy} onClick={() => { if (window.confirm('Delete this routine? Active or queued turns must be stopped first.')) void act(async () => { await request(`/api/routines/${selected.id}`, 'DELETE'); await load(); reset(); }); }}>삭제</button>
        <button type="button" className="gk-primary" disabled={busy} onClick={() => void testOrRun(true)} title="Safe test: 저장된 지시를 펼쳐 미리 보기만 하고 동작은 실행하지 않습니다">테스트 실행</button>
      </>}
    </div>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>이름<input value={draft.name} required maxLength={120} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
      <label>지시 (또는 /스킬 명령)<textarea rows={6} required maxLength={24000} value={draft.prompt} onChange={event => setDraft({ ...draft, prompt: event.target.value })} /></label>
      <div className="gk-section-label">실행 시점</div>
      <div className="gk-card routine-when">
      <div className="automation-row"><label>Schedule<select value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value as RoutineSchedule['kind'] })}><option value="cron">Cron calendar schedule</option><option value="interval">Fixed interval</option><option value="once">One-shot</option><option value="provider">연결된 서비스 이벤트 (GitHub · Linear · Slack)</option><option value="webhook">Webhook/event only</option></select></label><label>IANA timezone<input required value={draft.timezone} placeholder="Asia/Seoul" onChange={event => setDraft({ ...draft, timezone: event.target.value })} /></label></div>
      {draft.kind === 'provider' && <fieldset className="automation-trigger"><legend>이벤트 트리거</legend>
        {!sourceOptions.length && <p>연결된 계정이 없습니다. 아래 “이벤트 소스 연결”에서 GitHub·Linear를 연결하거나 Slack 봇 화면에서 Slack을 연결하세요.</p>}
        <div className="automation-row">
          <label>계정<select value={draft.connectionId} onChange={event => { const option = sourceOptions.find(item => item.id === event.target.value); const provider = option?.provider ?? draft.eventProvider; setDraft({ ...draft, connectionId: event.target.value, eventProvider: provider, event: provider === draft.eventProvider ? draft.event : providerEvents[provider][0]!.id, source: provider === draft.eventProvider ? draft.source : '' }); }}><option value="">계정 선택…</option>{sourceOptions.map(option => <option key={option.id} value={option.id}>{option.label} ({option.state})</option>)}</select></label>
          <label>이벤트<select value={draft.event} onChange={event => setDraft({ ...draft, event: event.target.value, source: providerEvents[draft.eventProvider].find(item => item.id === event.target.value)?.source === 'none' ? '' : draft.source })}>{providerEvents[draft.eventProvider].map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        </div>
        {eventKind && eventKind.source !== 'none' && <label>{draft.eventProvider === 'github' ? '저장소 (owner/name)' : draft.eventProvider === 'linear' ? '팀' : `채널${eventKind.source === 'optional' ? ' (비우면 모든 채널)' : ''}`}<input list="automation-trigger-sources" value={draft.source} required={eventKind.source === 'required'} placeholder={draft.eventProvider === 'github' ? 'owner/repository' : draft.eventProvider === 'linear' ? '팀 ID' : 'C0123456789'} onChange={event => setDraft({ ...draft, source: event.target.value })} /><datalist id="automation-trigger-sources">{(chosen?.grants ?? []).map(grant => <option key={grant.id} value={grant.id}>{grant.name}</option>)}</datalist><small>{chosen ? `접근 가능한 항목 ${chosen.grants.length}${chosen.truncated ? '+' : ''}개에서 선택하거나 입력하세요.` : '먼저 계정을 선택하세요.'}</small></label>}
        {eventKind && <small>정규화된 이벤트 형식 — {eventKind.description}. 아래 필터의 유형·보낸 사람은 이 type/sender 값과 비교합니다.</small>}
        {chosen && <small>연결 상태: {chosen.state}. 처음 활성화하거나 다시 켠 시점 이후의 이벤트만 실행합니다(과거 이벤트 재생 없음). 실행 중인 루틴 실행이 끝날 때까지 다음 이벤트는 대기합니다.</small>}
      </fieldset>}
      {draft.kind === 'cron' && <label>Cron: minute hour day month weekday<input required value={draft.expression} placeholder="0 9 * * 1-5" onChange={event => setDraft({ ...draft, expression: event.target.value })} /><small>Five fields; evaluated in the timezone above, including daylight-saving transitions.</small></label>}
      {draft.kind === 'interval' && <label>Interval in minutes<input required type="number" min={1} max={525600} step={1} value={draft.minutes} onChange={event => setDraft({ ...draft, minutes: event.target.value })} /><small>Elapsed time, independent of daylight-saving transitions. The timezone documents your local schedule context.</small></label>}
      {draft.kind === 'once' && <label>One-shot date with explicit offset<input required value={draft.at} placeholder="2026-12-01T09:00:00+09:00" onChange={event => setDraft({ ...draft, at: event.target.value })} /><small>Include Z or ±HH:MM; the offset fixes the instant, avoiding ambiguous daylight-saving times.</small></label>}
      </div>
      <details className="automation-details"><summary>{draft.kind === 'provider' ? '이벤트 필터 (선택)' : 'Incoming webhook event filters'}</summary>{draft.kind === 'provider' ? <p>이벤트 유형(예: issue.opened), 보낸 사람(GitHub 로그인, Linear 이름, Slack member ID)과 payload 경로 값으로 걸러냅니다. 맞지 않는 이벤트는 실행 없이 기록만 됩니다.</p> : <><p>Optional filters for authenticated incoming JSON. Slack/GitHub labels only select payload fields; this does not install or authorize a provider subscription. Configure your own trusted relay to authenticate requests.</p><label>Payload format<select value={draft.provider} onChange={event => setDraft({ ...draft, provider: event.target.value as RoutineEventFilter['provider'] })}><option value="generic">Generic JSON (type / sender)</option><option value="slack">Slack (event.type / event.user)</option><option value="github">GitHub (X-GitHub-Event / sender.login)</option></select></label></>}<label>Allowed event types (comma-separated; blank = any)<input value={draft.types} placeholder={draft.kind === 'provider' ? 'issue.opened, pull_request.merged' : 'message, app_mention'} onChange={event => setDraft({ ...draft, types: event.target.value })} /></label><label>Allowed senders (comma-separated; blank = any)<input value={draft.senders} onChange={event => setDraft({ ...draft, senders: event.target.value })} /></label><label>Exact payload filters (JSON array)<textarea rows={4} value={draft.matches} onChange={event => setDraft({ ...draft, matches: event.target.value })} /><small>Example: [{draft.kind === 'provider' ? '{"path":"issue.state","equals":"open"}' : '{"path":"action","equals":"opened"}'}]. Dot paths and primitive equality only.</small></label></details>
      <div className="automation-actions"><button type="submit" disabled={busy || (!sessionId && !editing)}><Icon name="save" size={16} />{editing ? '변경 저장' : '루틴 만들기'}</button></div>
      {!sessionId && !editing && <p>Select a bot before creating a routine.</p>}
    </form>
    {selected && <>
      {preview && <section className="automation-use"><h3>테스트 미리보기</h3><pre className="automation-preview">{preview}</pre></section>}
      <section className="automation-use"><h3>저장된 루틴</h3><p>Bot: <code>{selected.sessionId}</code>{selected.owner && <><br />Installed by: <code>{selected.owner}</code></>}<br />{selected.schedule.kind === 'provider' ? <>Trigger: {triggerLabel(selected.schedule)} · {sourceOptions.find(option => option.id === (selected.schedule.kind === 'provider' ? selected.schedule.connectionId : ''))?.state ?? '연결 없음'}</> : <>Next run: {dateLabel(selected.nextRunAt, selected.schedule.timezone)} · {selected.schedule.timezone}</>}</p><p>Save changes before testing or running. Pause blocks future scheduling and new webhook runs; Run now can explicitly run a paused routine without enabling its schedule. Pausing does not cancel already queued or running conversation turns. Stop those in the conversation.</p><div className="automation-actions"><button type="button" disabled={busy} onClick={() => void testOrRun(false)}><Icon name="play" size={16} />지금 실행</button></div></section>
      {selected.schedule.kind !== 'provider' && <section className="automation-use"><h3>Webhook authentication</h3><p>64 KiB maximum JSON payload. Tokens are stored only as hashes; rotation invalidates the previous token immediately. Senders and event fields are filters, not provider signature verification. A trusted relay with this token is required.</p><div className="automation-actions"><button type="button" disabled={busy} onClick={() => { if (!selected.webhookEnabled || window.confirm('Rotate the webhook token? Existing callers will stop working.')) void act(async () => { const data = await request<{ token: string; path: string; notice: string }>(`/api/routines/${selected.id}/token`, 'POST', {}); setSecret({ token: data.token, path: data.path }); setNotice(data.notice); await load(); }); }}><Icon name="key" size={16} />{selected.webhookEnabled ? 'Rotate token' : 'Enable webhook / issue token'}</button>{selected.webhookEnabled && <button type="button" disabled={busy} onClick={() => void act(async () => { await request(`/api/routines/${selected.id}/token`, 'DELETE'); setSecret(null); await load(); setNotice('Webhook disabled and token revoked.'); })}>Revoke token</button>}</div>{secret && <div className="automation-secret"><p>Copy now. The token will not be shown again after leaving this routine.</p><label>Endpoint<input readOnly value={`${window.location.origin}${secret.path}`} onFocus={event => event.target.select()} /></label><label>Authorization header<input readOnly value={`Bearer ${secret.token}`} onFocus={event => event.target.select()} /></label><button type="button" onClick={() => setSecret(null)}>Hide token</button></div>}{!secret && selected.webhookEnabled && <p>Endpoint: <code>/api/routines/{selected.id}/webhook</code></p>}</section>}
      <section className="automation-use"><h3>실행 기록</h3>{!runs.length ? <p>아직 실행 기록이 없습니다.</p> : <ol className="automation-history">{runs.map(run => <li key={run.id}><div><span>{dateLabel(run.startedAt, defaultZone)}</span><span className={`gk-badge${run.status === 'succeeded' || run.status === 'tested' ? ' ok' : run.status === 'failed' || run.status === 'interrupted' ? ' danger' : ''}`}>{run.status === 'succeeded' && <Icon name="check" size={12} />}{run.status}</span></div><small>{run.trigger}{run.completedAt ? ` · Finished: ${dateLabel(run.completedAt, defaultZone)}` : ''}{run.turnId ? ` · Turn: ${run.turnId}` : ''}</small>{run.error && <p role="status">{run.error}</p>}</li>)}</ol>}<p className="automation-help">Awaiting approval and queued are not successful completion. A test records expansion only, not action execution.</p><div className="automation-actions"><button type="button" disabled={busy || runOffset === 0} onClick={() => void act(() => loadRuns(selected.id, Math.max(0, runOffset - 30)))}>Newer</button><span>Runs {runs.length ? runOffset + 1 : 0}–{runOffset + runs.length}</span><button type="button" disabled={busy || runs.length < 30} onClick={() => void act(() => loadRuns(selected.id, runOffset + 30))}>Older</button></div></section>
    </>}
    </div>}
  </section>;
}
