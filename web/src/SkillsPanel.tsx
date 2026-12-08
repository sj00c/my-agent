import { useEffect, useState } from 'react';
import { Icon } from './Icon';
import type { AutomationPreview, Skill } from '../../shared/automation';
import type { BrowserRecording } from '../../shared/computer';
import type { Translate } from './shell-locale';
import './automation-panel.css';

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}
type Draft = Pick<Skill, 'name' | 'instructions' | 'requirements' | 'approvalBoundaries' | 'enabled' | 'sessionIds' | 'steps'>;
const blank = (t: Translate): Draft => ({ name: '', instructions: '', requirements: '', approvalBoundaries: t('외부 메시지 발송·구매·삭제 등 되돌릴 수 없는 변경·컴퓨터 작업 전에는 승인 요청', 'Ask for approval before external messages, purchases, destructive changes, or host actions.'), enabled: true, sessionIds: null, steps: [] });

export function SkillsPanel({ sessionId, t }: { sessionId: string | null; t: Translate }) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [draft, setDraft] = useState<Draft>(() => blank(t));
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const [preview, setPreview] = useState('');
  const [recordings, setRecordings] = useState<BrowserRecording[]>([]);
  const [recordingId, setRecordingId] = useState('');
  const [recordingsLoaded, setRecordingsLoaded] = useState(false);
  const load = async () => { const data = await request<{ skills: Skill[] }>('/api/skills'); setSkills(data.skills); };
  useEffect(() => { let alive = true; request<{ skills: Skill[] }>('/api/skills').then(data => { if (alive) setSkills(data.skills); }).catch(reason => { if (alive) setError(String(reason)); }); return () => { alive = false; }; }, []);
  useEffect(() => { setRecordings([]); setRecordingId(''); setRecordingsLoaded(false); setPreview(''); }, [sessionId]);
  const act = async (operation: () => Promise<void>) => { setBusy(true); setError(''); setNotice(''); try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); } };
  const select = (skill: Skill) => { setEditing(skill.id); setDraft({ name: skill.name, instructions: skill.instructions, requirements: skill.requirements, approvalBoundaries: skill.approvalBoundaries, enabled: skill.enabled, sessionIds: skill.sessionIds, steps: skill.steps.map(step => ({ ...step })) }); setPreview(''); setNotice(''); };
  const reset = () => { setEditing(null); setDraft(blank(t)); setPreview(''); setNotice(''); };
  const save = () => act(async () => {
    const data = await request<{ skill: Skill }>(editing ? `/api/skills/${editing}` : '/api/skills', editing ? 'PATCH' : 'POST', draft);
    await load(); select(data.skill); setNotice(t(`스킬 저장됨 · 사용: 켜진 봇에서 /${data.skill.name}`, `Skill saved · use /${data.skill.name} in an enabled bot`));
  });
  const run = (test: boolean) => act(async () => {
    if (!editing || !sessionId) throw new Error(t('스킬 저장 및 봇 선택 필요', 'Save the skill and select a bot first'));
    const data = await request<AutomationPreview & { queued?: boolean; turnId?: string }>(`/api/skills/${editing}/run`, 'POST', { sessionId, input, test });
    if (test) { setPreview(data.preview); setNotice(data.notice); }
    else setNotice(data.queued ? t('선택한 대화에 대기열 등록됨 · 아직 완료 전', 'Queued in the selected conversation · not completed yet') : t('선택한 대화로 전달됨 · 진행은 대화에서 확인', 'Sent to the selected conversation · follow progress there'));
  });
  const loadRecordings = () => act(async () => {
    if (!sessionId) throw new Error(t('봇을 먼저 선택', 'Select a bot first'));
    const data = await request<{ recordings: BrowserRecording[] }>(`/api/computer/${encodeURIComponent(sessionId)}/recordings`);
    setRecordings(data.recordings); setRecordingId(data.recordings[0]?.id ?? ''); setRecordingsLoaded(true);
  });
  const sendForLearning = () => {
    const recording = recordings.find(item => item.id === recordingId);
    if (!sessionId || !recording || recording.stoppedAt === null) return;
    if (!window.confirm(t('중지된 시연을 선택한 봇에 보내 학습시킵니다.\n실제 모델 작업이 시작됨\n스킬 저장은 일반 승인 필요 (시연 동작은 재실행하지 않음)\n계속합니까?', 'Send this stopped demonstration to the selected bot for learning?\nThis starts a real model turn\nSaving a skill still needs normal approval (no demonstrated actions are replayed)'))) return;
    void act(async () => {
      const data = await request<{ queued: boolean; turnId: string; notice: string }>('/api/skills/learn', 'POST', { sessionId, recordingId, confirmed: true });
      setNotice(`${data.queued ? t('학습 작업 대기열 등록됨. ', 'Learning turn queued. ') : ''}${data.notice} ${t('대화에서 진행 확인 → 스킬 새로고침 → 저장 결과 검토', 'Follow the conversation, refresh Skills, then review the saved result')}`);
    });
  };
  const importRecording = () => {
    const recording = recordings.find(item => item.id === recordingId);
    if (!recording) return;
    const steps = recording.steps.map(step => ({ action: step.action, detail: [step.operation ? `Tab operation: ${step.operation}` : '', step.url ? `URL: ${step.url}` : '', step.selector ? `Selector: ${step.selector}` : '', step.x !== undefined && step.y !== undefined ? `Recorded position: (${step.x}, ${step.y}); verify current target before acting.` : '', step.key ? `Key: ${step.key}` : '', step.deltaX !== undefined || step.deltaY !== undefined ? `Scroll: ${step.deltaX ?? 0}, ${step.deltaY ?? 0}` : '', step.redacted || step.action === 'type' ? 'User input was redacted. Ask the user to provide the required value securely; do not guess or store credentials.' : step.text ? `Text: ${step.text}` : '', `Recorded tab: ${step.tabId}`].filter(Boolean).join('\n') }));
    setDraft(previous => ({ ...previous, instructions: previous.instructions || 'Repeat the reviewed browser workflow below. Check each target against the live page. Stop on unexpected state or missing requirements. Ask before external or irreversible actions.', steps }));
    setNotice(t('기록된 동작을 그대로 가져옴 (추론 아님) · 저장 전 모든 단계·요구 사항·승인 경계 검토', 'Recorded actions imported as-is (not inferred) · review every step, requirement and approval boundary before saving'));
  };
  const canUse = editing !== null && sessionId !== null && draft.enabled && (draft.sessionIds === null || draft.sessionIds.includes(sessionId));
  const editingOwner = editing ? skills.find(skill => skill.id === editing)?.owner : null;
  return <section className="automation-panel" aria-label={t('재사용 스킬', 'Reusable skills')}>
    <header className="automation-heading"><div><h2><Icon name="book-open" size={20} />{t('스킬', 'Skills')}</h2><p>{t('재사용 지침·요구 사항·검토한 시연', 'Reusable instructions, requirements and reviewed demonstrations')}</p></div><button type="button" onClick={reset} disabled={busy}><Icon name="plus" size={16} />{t('새로 만들기', 'New')}</button><button type="button" onClick={() => void act(load)} disabled={busy} aria-label={t('스킬 새로고침', 'Refresh skills')}><Icon name="refresh" size={16} /></button></header>
    {error && <p className="automation-message" role="alert">{error}</p>}{notice && <p className="automation-message" role="status">{notice}</p>}
    <div className="automation-layout"><aside className="automation-list" aria-label={t('저장된 스킬', 'Saved skills')}>{skills.length === 0 && <p>{t('저장된 스킬 없음 · 지침 작성 또는 브라우저 시연 가져오기', 'No saved skills · write instructions or import a browser demonstration')}</p>}{skills.map(skill => <button type="button" key={skill.id} className={editing === skill.id ? 'selected' : ''} onClick={() => select(skill)} disabled={busy}><strong>/{skill.name}</strong><small>{skill.enabled ? t('켜짐', 'Enabled') : t('꺼짐', 'Disabled')} · {skill.sessionIds === null ? t('모든 봇', 'All bots') : t(`봇 ${skill.sessionIds.length}개`, `${skill.sessionIds.length} bot(s)`)}{skill.owner ? ` · ${skill.owner}` : ''}</small><span>{skill.instructions.slice(0, 100)}</span></button>)}</aside>
      <div className="automation-editor"><form onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>{t('슬래시 명령 이름', 'Slash command name')}<input required pattern="[a-z][a-z0-9-]*" maxLength={64} value={draft.name} placeholder="weekly-review" onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <label>{t('지침', 'Instructions')}<textarea required rows={6} maxLength={24000} value={draft.instructions} onChange={event => setDraft({ ...draft, instructions: event.target.value })} /></label>
        <label>{t('요구 사항', 'Requirements')}<textarea rows={3} maxLength={8000} value={draft.requirements} placeholder={t('필요한 계정·파일·입력·사전 준비', 'Required account, files, input, prerequisites…')} onChange={event => setDraft({ ...draft, requirements: event.target.value })} /></label>
        <label>{t('승인 경계', 'Approval boundaries')}<textarea rows={3} maxLength={8000} value={draft.approvalBoundaries} onChange={event => setDraft({ ...draft, approvalBoundaries: event.target.value })} /></label>
        <p className="automation-help">{t('지침은 작업 승인 절차를 우회하지 않음\n※ 스킬에 계정 정보 입력 금지', 'Instructions never bypass action approvals\n※ Do not put credentials in a skill').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p>
        {editingOwner && <p className="automation-help">{t('설치·관리: ', 'Installed and managed by: ')}<code>{editingOwner}</code><br />{t('직접 수정 가능 · 해당 패키지·템플릿 업데이트 시 덮어쓰일 수 있음', 'You can edit it · a package or template update may overwrite your changes')}</p>}
        <div className="automation-row"><label className="automation-check"><input type="checkbox" checked={draft.enabled} onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />{t('켜짐', 'Enabled')}</label><label>{t('적용 봇', 'Bot scope')}<select value={draft.sessionIds === null ? 'global' : 'selected'} onChange={event => setDraft({ ...draft, sessionIds: event.target.value === 'global' ? null : sessionId ? [sessionId] : [] })}><option value="global">{t('모든 봇', 'All bots')}</option><option value="selected" disabled={!sessionId}>{t('선택한 봇만', 'Selected bot only')}</option></select></label></div>
        {draft.sessionIds !== null && <p className="automation-help">{t('켜진 봇 ID', 'Enabled bot IDs')}: {draft.sessionIds.join(', ') || t('없음', 'None')}<br />{t('선택한 봇만으로 바꾸면 이 목록이 교체됨', 'Switching to the selected bot replaces this list')}</p>}
        <details className="automation-details"><summary>{t('브라우저 시연으로 가르치기', 'Teach from a browser demonstration')}</summary><p>{t('① 컴퓨터 화면에서 기록 시작·중지 ② 여기서 기록 불러오기 ③ 단계를 가져와 직접 검토, 또는 봇에게 보내 스킬 저장 요청\n※ 보내기만으로 스킬이 저장되지는 않음 · 입력 텍스트는 가림', '① Record in the Computer panel ② Load the recording here ③ Import steps to review yourself, or send it to the bot to save a skill\n※ Sending alone does not save a skill · typed input is redacted').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p><button type="button" onClick={() => void loadRecordings()} disabled={!sessionId || busy}>{t('기록 불러오기', 'Load recordings')}</button>{recordingsLoaded && !recordings.length && <p>{t('이 봇의 저장된 기록 없음', 'No recordings saved for this bot')}</p>}{recordings.length > 0 && <><label>{t('기록', 'Recording')}<select value={recordingId} onChange={event => setRecordingId(event.target.value)}>{recordings.map(item => <option key={item.id} value={item.id}>{new Date(item.startedAt).toLocaleString()} · {t(`${item.steps.length}단계`, `${item.steps.length} steps`)}{item.stoppedAt === null ? t(' · 기록 중', ' · recording') : ''}</option>)}</select></label><div className="automation-actions"><button type="button" disabled={!recordingId || busy} onClick={importRecording}>{t('단계 가져와 검토', 'Import steps for review')}</button><button type="button" disabled={busy || !sessionId || !recordings.some(item => item.id === recordingId && item.stoppedAt !== null && item.steps.length > 0)} onClick={sendForLearning}>{t('봇에게 보내 학습', 'Send recording to bot for learning')}</button></div><p className="automation-help">{t('진행 중인 기록은 컴퓨터 화면에서 먼저 중지\n학습은 실제 모델 작업 + 일반 저장 승인 필요\n실행 전 대화와 저장된 스킬 확인', 'Stop active recordings in the Computer panel first\nLearning uses a real model turn and normal save approval\nCheck the conversation and saved skill before running').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p></>}</details>
        {draft.steps.length > 0 && <fieldset className="automation-steps"><legend>{t('시연 단계 검토', 'Review demonstration steps')}</legend>{draft.steps.map((step, index) => <div key={index}><label>{t(`단계 ${index + 1} 동작`, `Step ${index + 1} action`)}<input value={step.action} maxLength={100} onChange={event => setDraft({ ...draft, steps: draft.steps.map((item, itemIndex) => itemIndex === index ? { ...item, action: event.target.value } : item) })} /></label><label>{t('구체적 지침', 'Concrete instruction')}<textarea rows={3} value={step.detail} maxLength={4000} onChange={event => setDraft({ ...draft, steps: draft.steps.map((item, itemIndex) => itemIndex === index ? { ...item, detail: event.target.value } : item) })} /></label><button type="button" onClick={() => setDraft({ ...draft, steps: draft.steps.filter((_, itemIndex) => index !== itemIndex) })}>{t(`단계 ${index + 1} 삭제`, `Remove step ${index + 1}`)}</button></div>)}</fieldset>}
        <div className="automation-actions"><button type="submit" disabled={busy}><Icon name="save" size={16} />{editing ? t('변경 저장', 'Save changes') : t('스킬 저장', 'Save skill')}</button>{editing && <button type="button" disabled={busy} onClick={() => { if (window.confirm(t('저장된 스킬을 삭제합니까?', 'Delete this saved skill?'))) void act(async () => { await request(`/api/skills/${editing}`, 'DELETE'); await load(); reset(); }); }}><Icon name="trash" size={16} />{t('삭제', 'Delete')}</button>}</div>
      </form>
      <section className="automation-use"><h3>{t('저장한 스킬 사용', 'Use saved skill')}</h3><p>{t('미리보기·실행 전 변경 저장 필요 (선택한 봇은 저장된 버전을 받음)', 'Save changes before previewing or running (the selected bot gets the saved version)')}</p><label>{t('이번 실행 입력', 'Input for this run')}<textarea rows={3} maxLength={24000} value={input} onChange={event => setInput(event.target.value)} /></label><div className="automation-actions"><button type="button" disabled={busy || !canUse} onClick={() => void run(true)}>{t('안전 테스트: 미리보기', 'Safe test: preview')}</button><button type="button" disabled={busy || !canUse} onClick={() => void run(false)}><Icon name="play" size={16} />{t('선택한 봇에서 실행', 'Run in selected bot')}</button></div>{!sessionId && <p>{t('테스트·실행하려면 봇 선택', 'Select a bot to test or run')}</p>}{preview && <pre className="automation-preview">{preview}</pre>}</section>
      </div></div>
  </section>;
}
