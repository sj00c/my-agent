import { useCallback, useEffect, useRef, useState } from 'react';
import { watchFeatures } from './activity';
import { Icon } from './Icon';
import { THIS_COMPUTER, isWindows } from './platform';
import type { HostCommandPolicy } from '../../shared/host-command';
import { HostCommandModeField } from './HostCommandModeField';
import type { Translate } from './shell-locale';
import './approval-panel.css';

export type DraftValue = string | string[];
export interface DraftEntry { key: string; label: string; kind: 'text' | 'textarea' | 'list'; value: DraftValue; editable: boolean }
export interface DraftState { fields: DraftEntry[]; revision: number; previousId: string | null; changedFields: string[] }
export interface RuleProposal { rule: string; replaces?: string; source: 'reviewer' | 'derived' }
export interface ApprovalRequest { id: string; turnId: string; tool: string; title: string | null; risk: 'read' | 'write' | 'external' | 'host'; preview: string; status: 'pending' | 'allowed' | 'denied' | 'expired' | 'cancelled'; reason: string; createdAt: string; expiresAt: string; resolvedAt: string | null; draft: DraftState | null; edited: string[]; proposal: RuleProposal | null }
interface Rule { id: string; tool: string; risk: string; preview: string; decision: 'allow' | 'deny' | 'ask' }
interface Policy { askFirst: boolean; allowReads: boolean; autoReview: boolean; reviewProvider: 'claude' | 'codex'; allowInstructions: string[]; askFirstInstructions: string[] }
interface Snapshot { requests: ApprovalRequest[]; rules: Rule[]; policy: Policy; allowAll: boolean; botName: string; reviewing: { turnId: string; tool: string; provider: string }[] }
const riskLabels: Record<ApprovalRequest['risk'], [string, string]> = { read: ['읽기 전용', 'Read only'], write: ['파일·실행 변경', 'Changes files or runs code'], external: ['외부 서비스', 'External service'], host: ['이 컴퓨터 접근', 'Accesses this computer'] };
const statusLabels: Record<ApprovalRequest['status'], [string, string]> = { pending: ['승인 대기', 'Awaiting approval'], allowed: ['허용됨', 'Allowed'], denied: ['거절됨', 'Denied'], expired: ['시간 만료', 'Expired'], cancelled: ['취소됨', 'Cancelled'] };
const fieldLabels: Record<string, [string, string]> = {
  to: ['받는 사람', 'To'], cc: ['참조', 'Cc'], bcc: ['숨은 참조', 'Bcc'], recipients: ['받는 사람', 'Recipients'], attendees: ['참석자', 'Attendees'], channel: ['채널', 'Channel'],
  subject: ['제목', 'Subject'], title: ['제목', 'Title'], summary: ['제목', 'Title'], start: ['시작', 'Start'], end: ['종료', 'End'], startTime: ['시작', 'Start'], endTime: ['종료', 'End'],
  location: ['장소', 'Location'], body: ['본문', 'Body'], text: ['내용', 'Text'], message: ['메시지', 'Message'], description: ['설명', 'Description'], content: ['내용', 'Content'],
};
const korean: Translate = ko => ko;
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '승인 요청을 처리하지 못했습니다.');
  return data as T;
}
const fieldText = (value: DraftValue) => Array.isArray(value) ? value.join('\n') : value;

/** Viewer-localized schedule lines; the organizer's zone is shown too when it differs. */
function scheduleLines(start: string, end: string | undefined, sourceZone: string | undefined, locale: string, tr: Translate): string[] {
  const from = new Date(start), to = end ? new Date(end) : undefined;
  if (Number.isNaN(from.getTime())) return [end ? `${start} – ${end}` : start];
  const until = to && !Number.isNaN(to.getTime()) ? to : undefined;
  const viewerZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const line = (timeZone: string) => {
    const day = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone }), time = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone });
    const zone = new Intl.DateTimeFormat(locale, { timeZoneName: 'short', timeZone }).formatToParts(from).find(part => part.type === 'timeZoneName')?.value ?? timeZone;
    if (!until) return `${day.format(from)} ${time.format(from)} (${zone})`;
    return day.format(from) === day.format(until) ? `${day.format(from)} ${time.format(from)} – ${time.format(until)} (${zone})` : `${day.format(from)} ${time.format(from)} – ${day.format(until)} ${time.format(until)} (${zone})`;
  };
  const minutes = Math.round((from.getTime() - Date.now()) / 60_000), relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const lines = [`${line(viewerZone)} · ${Math.abs(minutes) < 60 ? relative.format(minutes, 'minute') : Math.abs(minutes) < 2880 ? relative.format(Math.round(minutes / 60), 'hour') : relative.format(Math.round(minutes / 1440), 'day')}`];
  if (sourceZone && sourceZone !== viewerZone) {
    try { lines.push(`${tr('요청된 시간대', 'Requested time zone')}: ${line(sourceZone)}`); } catch { lines.push(`${tr('요청된 시간대', 'Requested time zone')}: ${sourceZone}`); }
  }
  return lines;
}
/** Meeting/schedule summary from the masked input (top-level or nested `meeting`/`schedule` objects). */
function meetingSummary(values: Record<string, unknown>, locale: string, tr: Translate): { target: string; when: string[]; location: string } | null {
  const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const source = { ...values, ...(isObject(values.meeting) ? values.meeting : {}) };
  const schedule = source.schedule;
  const fromSchedule = isObject(schedule) ? schedule : {};
  const text = (...keys: string[]) => [...keys.map(key => source[key]), ...keys.map(key => fromSchedule[key])].find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim();
  const site = text('site'), meetingId = text('meetingId', 'meeting_id'), link = text('meetingUrl', 'meeting_url', 'joinUrl', 'join_url') ?? (typeof source.meeting === 'string' ? source.meeting : undefined);
  const start = text('start', 'startTime', 'start_time'), end = text('end', 'endTime', 'end_time');
  if (!site && !meetingId && !link && schedule === undefined && !start) return null;
  const target = site && meetingId ? `${site} · ${meetingId}` : link ?? meetingId ?? site ?? text('title', 'summary') ?? tr('일정', 'Event');
  const when = start ? scheduleLines(start, end, text('timeZone', 'timezone', 'time_zone'), locale, tr) : typeof schedule === 'string' ? [schedule] : [];
  return { target, when, location: text('location') ?? '' };
}

/** The server-made list of files a send tool attaches and where each came from (read-only on the card). */
function attachmentSources(values: Record<string, unknown>): { name: string; source: string }[] {
  const list = values.attachmentSources;
  return Array.isArray(list) ? list.filter((item): item is { name: string; source: string } => !!item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string' && typeof (item as { source?: unknown }).source === 'string') : [];
}

/**
 * One approval card: typed draft editors, revision highlights, meeting/schedule summary, exact input,
 * allow/deny actions, and an optional allow-instruction suggestion that is saved only by its own button.
 * Mount with key={request.id}.
 */
export function InlineApprovalCard({ sessionId, request: item, botName, autoReview, onChange, t }: { sessionId: string; request: ApprovalRequest; botName?: string; autoReview?: boolean; onChange: () => void; t?: Translate }) {
  const tr = t ?? korean;
  const locale = tr('ko-KR', 'en-US');
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [ruleText, setRuleText] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const fields = item.draft?.fields ?? [];
  const changed = new Set(item.draft && item.draft.revision > 1 ? item.draft.changedFields : []);
  const label = (field: DraftEntry) => fieldLabels[field.key] ? tr(...fieldLabels[field.key]) : field.label;
  const dirty = fields.filter(field => field.editable && edits[field.key] !== undefined && edits[field.key] !== fieldText(field.value));
  const finalInput = Object.fromEntries(dirty.map(field => [field.key, field.kind === 'list' ? edits[field.key].split(/[\n,]/).map(value => value.trim()).filter(Boolean) : edits[field.key]]));
  let values: Record<string, unknown> = {};
  try { const parsed: unknown = JSON.parse(item.preview); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) values = { ...parsed as Record<string, unknown>, ...finalInput }; } catch { /* Preview is always JSON from the server; fall back to raw text. */ }
  const exact = dirty.length ? JSON.stringify(values, null, 2) : item.preview;
  const meeting = meetingSummary(values, locale, tr);
  const sources = attachmentSources(values);
  const proposal = item.proposal;
  const resolve = async (decision: 'allow-once' | 'deny' | 'always') => {
    setBusy(decision); setError('');
    try {
      await request(`/api/approvals/${encodeURIComponent(item.id)}/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, decision, ...(decision !== 'deny' && dirty.length ? { input: finalInput } : {}) }) });
      onChange();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(''); }
  };
  const saveRule = async () => {
    if (!proposal) return;
    setBusy('rule'); setError(''); setNotice('');
    try {
      const result = await request<{ saved: 'added' | 'replaced' | 'unchanged' }>(`/api/approvals/${encodeURIComponent(item.id)}/allow-instruction`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, rule: ruleText ?? proposal.rule, ...(proposal.replaces === undefined ? {} : { replaces: proposal.replaces }) }) });
      setNotice(result.saved === 'replaced' ? tr('자동 허용 지침 교체됨 · 이 작업은 승인 대기 중', 'Allow instruction replaced · this action still awaits approval') : result.saved === 'added' ? tr('자동 허용 지침 추가됨 · 이 작업은 승인 대기 중', 'Allow instruction added · this action still awaits approval') : tr('같은 지침이 이미 저장됨', 'The same instruction is already saved'));
      setRuleText(null); onChange();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(''); }
  };
  return <article className="gk approval-card" aria-label={tr(`${item.title ?? item.tool} 승인 요청`, `${item.title ?? item.tool} approval request`)}>
    <div className="approval-card-title"><h3 title={item.title ? item.tool : undefined}>{item.title ?? item.tool}</h3><span>{tr(...riskLabels[item.risk])}</span></div>
    <p><Icon name="clock" size={13} /> {new Date(item.expiresAt).toLocaleTimeString(locale)}{tr('까지 응답', ' response deadline')} · {tr(...statusLabels[item.status])}{botName ? ` · ${tr('요청한 봇', 'Requested by')}: ${botName}` : ''}</p>
    <small>{item.reason}</small>
    {meeting && <section className="approval-meeting" aria-label={tr('회의·일정', 'Meeting and schedule')}>
      <Icon name="calendar-clock" size={16} />
      <div><strong>{meeting.target}</strong>{meeting.when.map(line => <span key={line}>{line}</span>)}{meeting.location && <span>{tr('장소', 'Location')}: {meeting.location}</span>}</div>
    </section>}
    {sources.length > 0 && <section className="approval-sources" aria-label={tr('보내는 파일과 출처', 'Files sent and where they came from')}>
      <strong><Icon name="paperclip" size={13} /> {tr('보내는 파일', 'Files sent')}</strong>
      <ul>{sources.map(file => <li key={file.name}><span>{file.name}</span><small>{file.source}</small></li>)}</ul>
    </section>}
    {fields.length > 0 && <fieldset className="approval-draft" disabled={Boolean(busy)}>
      <legend><Icon name="pencil" size={13} /> {tr('실행 전에 편집할 수 있는 항목', 'Editable before running')}{item.draft && item.draft.revision > 1 && <span className="approval-revision">{tr(`수정본 ${item.draft.revision}`, `Revision ${item.draft.revision}`)}{changed.size > 0 ? ` · ${tr('에이전트가 바꾼 항목', 'Changed by the agent')}: ${fields.filter(field => changed.has(field.key)).map(label).join(', ')}` : ` · ${tr('이전 초안과 같음', 'Same as previous draft')}`}</span>}</legend>
      {fields.map(field => {
        const value = edits[field.key] ?? fieldText(field.value);
        const update = (next: string) => setEdits(current => ({ ...current, [field.key]: next }));
        return <label key={field.key} className={`approval-field${changed.has(field.key) ? ' changed' : ''}${dirty.includes(field) ? ' edited' : ''}`}>
          <span>{label(field)}{changed.has(field.key) && <em>{tr('변경됨', 'Changed')}</em>}{dirty.includes(field) && <em>{tr('내가 편집함', 'Edited by you')}</em>}</span>
          {!field.editable ? <><pre>{value}</pre><small>{tr('편집 불가 (가려진 비밀 값 또는 미지원 형식 포함)', 'Not editable (hidden secrets or unsupported format)')}</small></>
            : field.kind === 'text' ? <input type="text" value={value} onChange={event => update(event.target.value)} />
            : <textarea rows={field.kind === 'list' ? Math.min(6, Math.max(2, value.split('\n').length)) : Math.min(14, Math.max(4, value.split('\n').length + 1))} value={value} onChange={event => update(event.target.value)} />}
          {field.editable && field.kind === 'list' && <small>{tr('한 줄에 하나씩 (쉼표로도 구분)', 'One per line (commas also separate)')}</small>}
        </label>;
      })}
      {dirty.length > 0 && <button type="button" className="text-button" onClick={() => setEdits({})}>{tr('편집 되돌리기', 'Revert edits')}</button>}
    </fieldset>}
    <details open={fields.length === 0}><summary>{dirty.length ? tr('편집이 반영된 정확한 실행 입력 (비밀 값 마스킹)', 'Exact input with your edits (secrets masked)') : tr('정확한 실행 입력 (비밀 값 마스킹)', 'Exact input (secrets masked)')}</summary><pre>{exact}</pre></details>
    <div className="approval-actions">
      <button disabled={Boolean(busy)} onClick={() => void resolve('deny')}><Icon name="shield" size={15} /> {tr('거절', 'Deny')}</button>
      <button disabled={Boolean(busy)} onClick={() => void resolve('allow-once')}><Icon name="check" size={15} /> {dirty.length ? tr('편집한 내용으로 한 번 허용', 'Allow once with edits') : tr('한 번 허용', 'Allow once')}</button>
      <button disabled={Boolean(busy)} onClick={() => void resolve('always')}>{dirty.length ? tr('편집한 입력 항상 허용', 'Always allow edited input') : tr('동일한 입력 항상 허용', 'Always allow exact input')}</button>
    </div>
    <small>{tr('편집 시 최종 입력만 실행·기록됨 / 항상 허용: 대화·도구·위험도·입력이 모두 같을 때만 적용', 'Edited input is what runs and is logged / Always allow: only when conversation, tool, risk and input all match')}</small>
    {proposal && <details className="approval-proposal">
      <summary><Icon name="sparkles" size={13} /> {proposal.replaces === undefined ? tr('비슷한 작업을 위한 자동 허용 지침 추가 제안', 'Suggested allow instruction for similar actions') : tr('기존 자동 허용 지침을 넓히는 대체 제안', 'Suggested replacement for an existing allow instruction')}</summary>
      <p className="approval-proposal-source">{proposal.source === 'reviewer' ? tr('독립 검토 모델의 제안', 'Suggested by the independent reviewer') : tr('도구와 대상에서 만든 제안', 'Derived from the tool and target')} · {proposal.replaces === undefined ? tr('새 지침 추가', 'Adds a new instruction') : tr('기존 지침 1개 대체', 'Replaces one instruction')}</p>
      {proposal.replaces !== undefined && <p className="approval-proposal-replaces"><span>{tr('현재 지침', 'Current')}</span><del>{proposal.replaces}</del></p>}
      <textarea rows={3} maxLength={1000} aria-label={tr('저장할 자동 허용 지침', 'Allow instruction to save')} value={ruleText ?? proposal.rule} onChange={event => setRuleText(event.target.value)} />
      <small>{tr('허용해도 지침은 저장 안 됨 → 아래 버튼으로만 저장 / 자동 검토가 비슷한 작업 판단에 사용 / 최대 20개·1,000자, 비밀 값 가림', 'Allowing does not save the instruction → only the button below saves it / used by auto review for similar actions / max 20 items, 1,000 characters, secrets masked')}</small>
      {autoReview === false && <small>{tr('※ 자동 검토 꺼짐 → 켜기 전까지 저장해도 적용 안 됨', '※ Auto review is off → saved instructions do not apply until you turn it on')}</small>}
      <button type="button" disabled={Boolean(busy) || !(ruleText ?? proposal.rule).trim()} onClick={() => void saveRule()}>{proposal.replaces === undefined ? tr('지침으로 저장', 'Save instruction') : tr('기존 지침 바꾸기', 'Replace instruction')}</button>
    </details>}
    {notice && <p className="approval-notice" role="status">{notice}</p>}
    {error && <p className="notice danger" role="alert">{error}</p>}
  </article>;
}
export function ApprovalPanel({ sessionId }: { sessionId: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [instructionDraft, setInstructionDraft] = useState<{ allow: string; askFirst: string } | null>(null);
  const [hostPolicy, setHostPolicy] = useState<HostCommandPolicy | null>(null);
  const [folderDraft, setFolderDraft] = useState<string | null>(null);
  const currentSession = useRef(sessionId);
  currentSession.current = sessionId;
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      // host_command runs /bin/sh, so Windows has no host-command setting.
      const [value, host] = await Promise.all([request<Snapshot>(`/api/approvals?sessionId=${encodeURIComponent(sessionId)}`, { signal }), isWindows ? null : request<HostCommandPolicy>(`/api/host/${encodeURIComponent(sessionId)}/policy`, { signal })]);
      if (!signal?.aborted && currentSession.current === sessionId) { setSnapshot(value); setHostPolicy(host); setError(''); }
    }
    catch (cause) { if (!signal?.aborted && currentSession.current === sessionId) setError(cause instanceof Error ? cause.message : String(cause)); }
  }, [sessionId]);
  useEffect(() => {
    setSnapshot(null); setHostPolicy(null); setFolderDraft(null); setError(''); setBusy(''); setInstructionDraft(null);
    const controller = new AbortController();
    void refresh(controller.signal);
    // Requests, decisions, rules and the independent review all announce themselves as 'approvals' changes.
    const stop = watchFeatures((topic, id) => { if (topic === 'approvals' && (id === undefined || id === sessionId)) void refresh(controller.signal); }, () => void refresh(controller.signal));
    return () => { controller.abort(); stop(); };
  }, [refresh]);
  const mutate = async (key: string, url: string, method: string, body?: unknown) => {
    setBusy(key); setError('');
    try { await request(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined }); await refresh(); return true; }
    catch (cause) { if (currentSession.current === sessionId) setError(cause instanceof Error ? cause.message : String(cause)); return false; }
    finally { if (currentSession.current === sessionId) setBusy(''); }
  };
  const pending = snapshot?.requests.filter(item => item.status === 'pending') ?? [];
  const history = snapshot?.requests.filter(item => item.status !== 'pending') ?? [];
  return <section className="approval-panel" aria-label="실행 승인">
    <header className="approval-heading"><div><Icon name="shield-check" size={20} /><h2>실행 승인</h2>{pending.length > 0 && <span className="approval-count">{pending.length}</span>}</div><button className="icon-button" aria-label="승인 새로고침" onClick={() => void refresh()}><Icon name="refresh" size={16} /></button></header>
    <p className="approval-help">실제 입력 확인 후 허용 / 브라우저 조작·외부 전송은 실행 전 대기, 명령 실행은 아래 명령 실행 설정을 따름 / 비밀 값은 가림</p>
    {error && <p className="notice danger" role="alert">{error}</p>}
    {!snapshot ? <p role="status">승인 정보를 불러오는 중…</p> : <>
      <fieldset className="approval-policy" disabled={Boolean(busy)}><legend>모든 봇</legend>
        <label><input type="checkbox" checked={snapshot.allowAll} onChange={event => void mutate('global','/api/approvals/global','PUT',{ sessionId, allowAll: event.target.checked })} /> 모든 작업 승인 없이 실행</label>
        <small>켜면 메일 발송·일정 변경·삭제도 묻지 않고 실행 / ※ 컴퓨터 명령은 아래 봇별 명령 실행 설정을 따름 / 파일 전송·카드·비밀번호 입력·{THIS_COMPUTER}에서 실행하는 외부 연동 추가는 계속 직접 승인 / 직접 만든 거절 규칙은 유지, 실행 기록 남음</small>
      </fieldset>
      {hostPolicy && <HostCommandModeField name={`host-mode-${sessionId}`} mode={hostPolicy.mode} sandboxAvailable={hostPolicy.sandboxAvailable} disabled={Boolean(busy)} t={korean}
        onChange={mode => void mutate('host', `/api/host/${encodeURIComponent(sessionId)}/policy`, 'PUT', { mode })}
        folders={folderDraft ?? hostPolicy.folders.join('\n')} onFoldersChange={setFolderDraft} foldersDirty={folderDraft !== null}
        onFoldersSave={() => { if (folderDraft === null) return; void mutate('host', `/api/host/${encodeURIComponent(sessionId)}/policy`, 'PUT', { folders: folderDraft.split('\n') }).then(saved => { if (saved && currentSession.current === sessionId) setFolderDraft(null); }); }} />}
      <fieldset className="approval-policy" disabled={Boolean(busy) || snapshot.allowAll}><legend>이 대화의 정책{snapshot.allowAll ? ' (모든 작업 자동 허용 중)' : ''}</legend>
        <label><input type="checkbox" checked={snapshot.policy.askFirst} onChange={event => void mutate('policy','/api/approvals/policy','PUT',{ sessionId, ...snapshot.policy, askFirst: event.target.checked })} /> 항상 먼저 묻기</label>
        <small>저장한 허용 규칙·읽기 자동 허용보다 우선 / 거절 규칙은 계속 적용</small>
        <label><input type="checkbox" checked={snapshot.policy.allowReads} onChange={event => void mutate('policy','/api/approvals/policy','PUT',{ sessionId, ...snapshot.policy, allowReads: event.target.checked })} /> 명시적으로 읽기 전용인 도구 자동 허용</label>
        <small>명령 실행은 읽기처럼 보여도 자동 허용 제외</small>
        <label><input type="checkbox" checked={snapshot.policy.autoReview} onChange={event => void mutate('policy','/api/approvals/policy','PUT',{ sessionId, ...snapshot.policy, autoReview: event.target.checked })} /> 독립 모델 자동 검토</label>
        <label>검토 계정 <select aria-label="독립 검토 제공자" value={snapshot.policy.reviewProvider} onChange={event => void mutate('policy','/api/approvals/policy','PUT',{ sessionId, ...snapshot.policy, reviewProvider: event.target.value })}><option value="claude">Claude</option><option value="codex">Codex</option></select></label>
        <small>별도 모델이 비밀 값을 가린 입력만 검토 (대화·작업 파일·도구 권한 없음) / 결과: 허용·질문·거절 / 계정 사용량 발생 / 오류·불확실·가려진 입력은 사용자에게 질문 / 먼저 묻기·거절 규칙이 우선</small>
        <label className="approval-instruction-label">자동 허용 지침 (한 줄에 하나)
          <textarea rows={5} maxLength={21000} value={instructionDraft?.allow ?? snapshot.policy.allowInstructions.join('\n')} placeholder="예: 작업 공간의 임시 초안 파일 생성은 허용" onChange={event => setInstructionDraft({ allow: event.target.value, askFirst: instructionDraft?.askFirst ?? snapshot.policy.askFirstInstructions.join('\n') })} />
        </label>
        <label className="approval-instruction-label">먼저 묻기 지침 (한 줄에 하나)
          <textarea rows={5} maxLength={21000} value={instructionDraft?.askFirst ?? snapshot.policy.askFirstInstructions.join('\n')} placeholder="예: 외부로 메시지를 보내기 전에는 나에게 묻기" onChange={event => setInstructionDraft({ allow: instructionDraft?.allow ?? snapshot.policy.allowInstructions.join('\n'), askFirst: event.target.value })} />
        </label>
        <small>목록당 최대 20개, 지침당 1,000자 / 저장 시 공백·중복 정리, 비밀 값 가림 / 먼저 묻기: 거절이 아니라 사용자 결정 요청, 허용 지침보다 우선 / 자동 검토 꺼짐 + 먼저 묻기 지침 있음 → 사용자에게 직접 질문 / 모델은 지침 수정 불가</small>
        <button type="button" disabled={!instructionDraft || Boolean(busy)} onClick={() => {
          if (!instructionDraft) return;
          void mutate('instructions', '/api/approvals/policy', 'PUT', { sessionId, ...snapshot.policy, allowInstructions: instructionDraft.allow.split('\n'), askFirstInstructions: instructionDraft.askFirst.split('\n') }).then(saved => { if (saved && currentSession.current === sessionId) setInstructionDraft(null); });
        }}>내 지침 저장</button>
      </fieldset>
      <div className="approval-pending" aria-live="polite">
        {snapshot.reviewing.map((active, index) => <p role="status" key={`${active.turnId}:${index}`}><Icon name="clock" size={14} /> {active.provider} 독립 검토 중 · {active.tool} (최대 90초)</p>)}
        {pending.length === 0 && snapshot.reviewing.length === 0 && <p className="approval-empty"><Icon name="check" size={17} /> 대기 중인 승인 없음</p>}
        {pending.map(item => <InlineApprovalCard key={item.id} sessionId={sessionId} request={item} botName={snapshot.botName} autoReview={snapshot.policy.autoReview} onChange={() => void refresh()} />)}
      </div>
      <section className="approval-rules"><h3>정확한 입력 규칙</h3>{snapshot.rules.length === 0 ? <p>저장된 규칙 없음</p> : snapshot.rules.map(rule => <article key={rule.id} className="approval-rule"><div><strong>{rule.tool}</strong><select aria-label={`${rule.tool} 규칙`} value={rule.decision} disabled={Boolean(busy)} onChange={event => void mutate(rule.id,`/api/approvals/rules/${encodeURIComponent(rule.id)}`,'PUT',{sessionId,decision:event.target.value})}><option value="allow">허용</option><option value="ask">항상 묻기</option><option value="deny">항상 거절</option></select><button className="icon-button" aria-label={`${rule.tool} 규칙 삭제`} disabled={Boolean(busy)} onClick={() => void mutate(rule.id,`/api/approvals/rules/${encodeURIComponent(rule.id)}?sessionId=${encodeURIComponent(sessionId)}`,'DELETE')}><Icon name="trash" size={14} /></button></div><details><summary>규칙의 전체 입력</summary><pre>{rule.preview}</pre></details></article>)}</section>
      <section className="approval-history">
        <button className="text-button" aria-expanded={showHistory} onClick={() => setShowHistory(value => !value)}>최근 승인 기록 ({history.length})</button>
        {showHistory && <ul>{history.map(item => <li key={item.id}>
          <div><strong title={item.title ? item.tool : undefined}>{item.title ?? item.tool}</strong><span>{statusLabels[item.status][0]}{item.edited.length > 0 ? ' · 편집 후 결정' : ''}</span></div>
          <small>{new Date(item.createdAt).toLocaleString('ko-KR')} · {item.reason}</small>
          <details><summary>{item.edited.length > 0 ? '최종(편집된) 입력 및 규칙 만들기' : '입력 및 규칙 만들기'}</summary><pre>{item.preview}</pre>
            <div className="approval-actions">
              <button disabled={Boolean(busy)} onClick={() => void mutate(item.id, '/api/approvals/rules', 'POST', { sessionId, requestId: item.id, decision: 'ask' })}>이 입력은 항상 묻기</button>
              <button disabled={Boolean(busy)} onClick={() => void mutate(item.id, '/api/approvals/rules', 'POST', { sessionId, requestId: item.id, decision: 'deny' })}>이 입력은 항상 거절</button>
            </div>
          </details>
        </li>)}</ul>}
      </section>
    </>}
  </section>;
}
