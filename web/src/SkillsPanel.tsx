import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from './Icon';
import type { AutomationPreview, Skill } from '../../shared/automation';
import type { BrowserRecording } from '../../shared/computer';
import type { Translate } from './shell-locale';
import { watchFeatures } from './activity';
import { refreshSkillCandidates, useSkillCandidates } from './skill-candidates';
import './automation-panel.css';

async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}
interface SkillInventory { skills: Skill[]; builtinIds: string[] }
type Draft = Pick<Skill, 'name' | 'instructions' | 'requirements' | 'approvalBoundaries' | 'enabled' | 'sessionIds' | 'steps'> & { updatedAt?: string };
const blank = (t: Translate): Draft => ({ name: '', instructions: '', requirements: '', approvalBoundaries: t('외부 메시지 발송·구매·삭제 등 되돌릴 수 없는 변경·컴퓨터 작업 전에는 승인 요청', 'Ask for approval before external messages, purchases, destructive changes, or host actions.'), enabled: true, sessionIds: null, steps: [] });
interface SkillFileItem {
  name: string;
  digest: string;
  instructions: string;
  requirements: string;
  approvalBoundaries: string;
  steps: Skill['steps'];
  sessionIds: string[] | null;
  enabled: boolean;
  conflict?: string;
  updatedAt?: string;
}
interface SkillFilesScan { directory: string; items: SkillFileItem[]; errors: string[] }
type ImportScope = 'source' | 'global' | 'current';
const isAbsoluteDirectory = (value: string) => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
const draftFromSkill = (skill: Skill): Draft => ({ updatedAt: skill.updatedAt, name: skill.name, instructions: skill.instructions, requirements: skill.requirements, approvalBoundaries: skill.approvalBoundaries, enabled: skill.enabled, sessionIds: skill.sessionIds, steps: skill.steps.map(step => ({ ...step })) });
type SkillTab = 'builtin' | 'personal';

export function SkillsPanel({ sessionId, t }: { sessionId: string | null; t: Translate }) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [builtinIds, setBuiltinIds] = useState<string[]>([]);
  const [draft, setDraft] = useState<Draft>(() => blank(t));
  const [draftBaseline, setDraftBaseline] = useState<Draft>(() => blank(t));
  const [editing, setEditing] = useState<string | null>(null);
  const [viewingBuiltinId, setViewingBuiltinId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<SkillTab>('builtin');
  const [error, setError] = useState('');
  const { error: candidateError, sessionId: candidateSessionId, loading: candidatesLoading, unavailable, probingIds, skills: candidates } = useSkillCandidates(sessionId);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [skillsLoading, setSkillsLoading] = useState(true);
  const [listRevision, setListRevision] = useState(0);
  const [input, setInput] = useState('');
  const [preview, setPreview] = useState('');
  const [previewSkillId, setPreviewSkillId] = useState<string | null>(null);
  const [recordings, setRecordings] = useState<BrowserRecording[]>([]);
  const [recordingId, setRecordingId] = useState('');
  const [recordingsLoaded, setRecordingsLoaded] = useState(false);
  const [skillFilesDirectory, setSkillFilesDirectory] = useState('');
  const [skillFilesDirectoryInput, setSkillFilesDirectoryInput] = useState('');
  const [skillFilesScanDirectory, setSkillFilesScanDirectory] = useState('');
  const [skillFilesExternalDirectory, setSkillFilesExternalDirectory] = useState('');
  const [skillFiles, setSkillFiles] = useState<SkillFileItem[]>([]);
  const [skillFilesErrors, setSkillFilesErrors] = useState<string[]>([]);
  const [selectedSkillFileKey, setSelectedSkillFileKey] = useState<string | null>(null);
  const [importScope, setImportScope] = useState<ImportScope>('source');
  const [skillFilesLoading, setSkillFilesLoading] = useState(true);
  const tabRefs = useRef<Partial<Record<SkillTab, HTMLButtonElement | null>>>({});
  const draftDirty = JSON.stringify(draft) !== JSON.stringify(draftBaseline);
  const load = async () => { const data = await request<SkillInventory>('/api/skills'); setSkills(data.skills); setBuiltinIds(data.builtinIds); };
  useEffect(() => {
    const controller = new AbortController();
    setSkillsLoading(true); setError('');
    void request<SkillInventory>('/api/skills', 'GET', undefined, controller.signal)
      .then(data => { if (!controller.signal.aborted) { setSkills(data.skills); setBuiltinIds(data.builtinIds); setError(''); } })
      .catch(reason => { if (!controller.signal.aborted) setError(String(reason)); })
      .finally(() => { if (!controller.signal.aborted) setSkillsLoading(false); });
    return () => controller.abort();
  }, [listRevision]);
  useEffect(() => {
    const controller = new AbortController();
    void request<{ directory: string }>('/api/skill-files', 'GET', undefined, controller.signal)
      .then(data => { if (!controller.signal.aborted) { setSkillFilesDirectory(data.directory); setSkillFilesDirectoryInput(data.directory); } })
      .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (!controller.signal.aborted) setSkillFilesLoading(false); });
    return () => controller.abort();
  }, []);
  useEffect(() => watchFeatures((topic, id) => {
    if (id !== undefined && id !== sessionId) return;
    if (topic === 'skills') setListRevision(value => value + 1);
  }, () => setListRevision(value => value + 1)), [sessionId]);
  useEffect(() => { setRecordings([]); setRecordingId(''); setRecordingsLoaded(false); setPreview(''); }, [sessionId]);
  const act = async (operation: () => Promise<void>) => { setBusy(true); setError(''); setNotice(''); try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); } };
  const clearPreview = () => { setPreview(''); setPreviewSkillId(null); };
  const select = (skill: Skill, force = false) => {
    if (!force && draftDirty && !window.confirm(t('저장하지 않은 초안이 있습니다. 버리고 저장된 스킬을 열까요?', 'You have an unsaved draft. Discard it and open the saved skill?'))) return;
    const nextDraft = draftFromSkill(skill);
    setActiveTab('personal'); setViewingBuiltinId(null); setEditing(skill.id); setDraft(nextDraft); setDraftBaseline(nextDraft); clearPreview(); setNotice('');
  };
  const selectBuiltin = (skill: Skill) => { setViewingBuiltinId(skill.id); clearPreview(); setNotice(''); };
  const reset = (force = false) => {
    if (!force && draftDirty && !window.confirm(t('저장하지 않은 초안이 있습니다. 버리고 새 스킬을 만들까요?', 'You have an unsaved draft. Discard it and create a new skill?'))) return;
    const nextDraft = blank(t);
    setActiveTab('personal'); setViewingBuiltinId(null); setEditing(null); setDraft(nextDraft); setDraftBaseline(nextDraft); clearPreview(); setNotice('');
  };
  const save = () => act(async () => {
    if (editing && builtinIds.includes(editing)) throw new Error(t('내장 스킬 원본은 수정할 수 없습니다.', 'Built-in skill source cannot be edited.'));
    const data = await request<{ skill: Skill }>(editing ? `/api/skills/${encodeURIComponent(editing)}` : '/api/skills', editing ? 'PATCH' : 'POST', draft);
    await load(); select(data.skill, true); setNotice(t(`스킬 저장됨 · 사용: 켜진 봇에서 /${data.skill.name}`, `Skill saved · use /${data.skill.name} in an enabled bot`));
  });
  const scanSkillFiles = (directory?: string) => act(async () => {
    if (directory !== undefined && !isAbsoluteDirectory(directory.trim())) throw new Error(t('미리 볼 절대 경로를 입력하세요.', 'Enter an absolute path to preview.'));
    setSkillFilesScanDirectory(''); setSkillFiles([]); setSkillFilesErrors([]); setSelectedSkillFileKey(null);
    const data = await request<SkillFilesScan>('/api/skill-files/scan', 'POST', directory === undefined ? {} : { directory: directory.trim() });
    setSkillFilesScanDirectory(data.directory);
    if (directory === undefined) { setSkillFilesDirectory(data.directory); setSkillFilesDirectoryInput(data.directory); }
    setSkillFiles(data.items); setSkillFilesErrors(data.errors); setSelectedSkillFileKey(null); setImportScope('source');
    setNotice(t(`${data.items.length}개 스킬 파일을 읽었습니다. 가져오기 전 각 항목을 검토하세요.`, `Read ${data.items.length} skill file(s). Review each item before importing.`));
  });
  const saveSkillFilesDirectory = () => act(async () => {
    const directory = skillFilesDirectoryInput.trim();
    if (!isAbsoluteDirectory(directory)) throw new Error(t('절대 경로를 입력하세요.', 'Enter an absolute path.'));
    const data = await request<{ directory: string }>('/api/skill-files', 'PUT', { directory });
    setSkillFilesDirectory(data.directory); setSkillFilesDirectoryInput(data.directory); setSkillFilesScanDirectory(''); setSkillFiles([]); setSkillFilesErrors([]); setSelectedSkillFileKey(null);
    setNotice(t('개인 스킬 폴더를 변경했습니다.', 'Personal skill folder updated.'));
  });
  const exportSkillFiles = () => {
    if (!window.confirm(t('저장된 개인 스킬을 현재 폴더로 내보냅니다. 외부에서 수정한 파일과 충돌하면 중단합니다. 계속할까요?', 'Export saved personal skills to the current folder? Export stops on conflicting edits.'))) return;
    void act(async () => {
      const data = await request<{ exported: number }>('/api/skill-files/export', 'POST', {});
      setNotice(t(`개인 스킬 ${data.exported}개를 현재 폴더로 내보냈습니다.`, `Exported ${data.exported} personal skill(s) to the current folder.`));
    });
  };
  const importSkillFile = (item: SkillFileItem) => {
    if (item.conflict) return;
    const existingSkill = skills.find(skill => skill.name === item.name);
    const sessionIds = importScope === 'global' ? null : importScope === 'current' && sessionId ? [sessionId] : item.sessionIds;
    const scopeLabel = sessionIds === null ? t('모든 봇', 'all bots') : sessionIds.length ? sessionIds.join(', ') : t('봇 없음', 'no bots');
    const overwriteNotice = existingSkill ? t('\n같은 이름의 저장된 개인 스킬을 가져온 파일로 갱신합니다.', '\nThe existing personal skill with this name will be replaced by the imported file.') : '';
    if (!window.confirm(t(`스킬 /${item.name}을(를) 검토한 내용 그대로 가져옵니까?\n적용 범위: ${scopeLabel}${overwriteNotice}\n가져오기는 파일 내용을 저장하지만 실행하지 않으며, 작성 중인 초안은 보존합니다.`, `Import /${item.name} exactly as reviewed?\nBot scope: ${scopeLabel}${overwriteNotice}\nImport saves the file but does not run it, and preserves your current draft.`))) return;
    void act(async () => {
      const { skill } = await request<{ skill: Skill }>('/api/skill-files/import', 'POST', { directory: skillFilesScanDirectory, name: item.name, digest: item.digest, confirmed: true, ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}), sessionIds });
      await load();
      setSelectedSkillFileKey(null);
      setSkillFiles(previous => previous.filter(file => file.name !== item.name));
      if (editing === skill.id && !draftDirty) select(skill, true);
      clearPreview();
      setNotice(t(`/${item.name}을(를) 가져왔습니다. 작성 중인 초안은 그대로 보존했습니다.`, `Imported /${item.name}. Your current draft was preserved.`));
    });
  };
  const run = (test: boolean, skillId = editing) => act(async () => {
    if (!skillId || !sessionId) throw new Error(t('스킬 저장 및 봇 선택 필요', 'Save the skill and select a bot first'));
    if (candidateSessionId !== sessionId || candidatesLoading || candidateError) throw new Error(candidateError || t('실행 가능 여부 확인 중', 'Checking skill availability'));
    if (unavailable[skillId]) throw new Error(unavailable[skillId]);
    const data = await request<AutomationPreview & { queued?: boolean; turnId?: string }>(`/api/skills/${encodeURIComponent(skillId)}/run`, 'POST', { sessionId, input, test });
    if (test) { setPreview(data.preview); setPreviewSkillId(skillId); setNotice(data.notice); }
    else setNotice(data.queued ? t('선택한 대화에 대기열 등록됨 · 아직 완료 전', 'Queued in the selected conversation · not completed yet') : t('선택한 대화로 전달됨 · 진행은 대화에서 확인', 'Sent to the selected conversation · follow progress there'));
  });
  const updateBuiltin = (skill: Skill, patch: Partial<Pick<Skill, 'enabled' | 'sessionIds'>>) => act(async () => {
    await request(`/api/skills/${encodeURIComponent(skill.id)}`, 'PATCH', patch);
    await load();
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
  const builtinSet = new Set(builtinIds);
  const builtinSkills = skills.filter(skill => builtinSet.has(skill.id));
  const personalSkills = skills.filter(skill => !builtinSet.has(skill.id));
  const viewedBuiltin = builtinSkills.find(skill => skill.id === viewingBuiltinId);
  useEffect(() => {
    if (activeTab !== 'builtin' || builtinSkills.some(skill => skill.id === viewingBuiltinId)) return;
    setViewingBuiltinId(builtinSkills[0]?.id ?? null);
  }, [activeTab, builtinIds, skills, viewingBuiltinId]);
  const editingIsBuiltin = editing !== null && builtinSet.has(editing);
  const currentCandidates = sessionId !== null && candidateSessionId === sessionId;
  const currentUnavailable = currentCandidates ? unavailable : {};
  const currentProbingIds = currentCandidates ? probingIds : [];
  const currentCandidateError = currentCandidates ? candidateError : '';
  const canUse = !editingIsBuiltin && candidates.some(skill => skill.id === editing);
  const canUseBuiltin = candidates.some(skill => skill.id === viewedBuiltin?.id);
  const editingOwner = editing ? skills.find(skill => skill.id === editing)?.owner : null;
  const tabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: SkillTab) => {
    const next = event.key === 'ArrowRight' || event.key === 'ArrowLeft' ? (current === 'builtin' ? 'personal' : 'builtin') : event.key === 'Home' ? 'builtin' : event.key === 'End' ? 'personal' : null;
    if (!next) return;
    event.preventDefault(); setActiveTab(next); tabRefs.current[next]?.focus();
  };
  return <section className="automation-panel" aria-label={t('확장 → 스킬', 'Extensions → Skills')}>
    <header className="automation-heading"><div><h2><Icon name="book-open" size={20} />{t('스킬', 'Skills')}</h2></div>{activeTab === 'personal' && <button type="button" onClick={() => reset()} disabled={busy}><Icon name="plus" size={16} />{t('새 개인 스킬', 'New personal skill')}</button>}<button type="button" onClick={() => { setListRevision(value => value + 1); refreshSkillCandidates(sessionId); }} disabled={busy} aria-label={t('스킬 새로고침', 'Refresh skills')}><Icon name="refresh" size={16} /></button></header>
    <div className="skill-management-tabs" role="tablist" aria-label={t('스킬 관리 탭', 'Skill management tabs')}>
      <button ref={node => { tabRefs.current.builtin = node; }} id="skill-tab-builtin" type="button" role="tab" aria-selected={activeTab === 'builtin'} aria-controls="skill-management-panel" tabIndex={activeTab === 'builtin' ? 0 : -1} onClick={() => setActiveTab('builtin')} onKeyDown={event => tabKeyDown(event, 'builtin')}>{t('내장 스킬', 'Built-in skills')} <span>{builtinSkills.length}</span></button>
      <button ref={node => { tabRefs.current.personal = node; }} id="skill-tab-personal" type="button" role="tab" aria-selected={activeTab === 'personal'} aria-controls="skill-management-panel" tabIndex={activeTab === 'personal' ? 0 : -1} onClick={() => setActiveTab('personal')} onKeyDown={event => tabKeyDown(event, 'personal')}>{t('개인 스킬', 'Personal skills')} <span>{personalSkills.length}</span></button>
    </div>
    {error && <p className="automation-message" role="alert">{error}</p>}{notice && <p className="automation-message" role="status">{notice}</p>}{currentCandidateError && <p className="automation-message" role="alert">{t('현재 봇의 실행 가능 여부를 확인할 수 없습니다: ', 'Could not check skill availability for this bot: ')}{currentCandidateError}</p>}
    <div className="automation-layout" role="tabpanel" id="skill-management-panel" aria-labelledby={activeTab === 'builtin' ? 'skill-tab-builtin' : 'skill-tab-personal'}>
      <aside className="automation-list" aria-label={activeTab === 'builtin' ? t('내장 스킬 목록', 'Built-in skills') : t('개인 스킬 목록', 'Personal skills')}>
        {skillsLoading && <p role="status">{t('스킬 불러오는 중…', 'Loading skills…')}</p>}
        {!skillsLoading && activeTab === 'builtin' && builtinSkills.length === 0 && <p>{t('내장 스킬 없음', 'No built-in skills')}</p>}
        {!skillsLoading && activeTab === 'personal' && personalSkills.length === 0 && <p>{t('개인 스킬 없음 · 새로 만들거나 브라우저 시연을 가져오세요', 'No personal skills · create one or import a browser demonstration')}</p>}
        {(activeTab === 'builtin' ? builtinSkills : personalSkills).map(skill =>
          <button type="button" key={skill.id} className={(activeTab === 'builtin' ? viewingBuiltinId : editing) === skill.id ? 'selected' : ''}
            onClick={() => activeTab === 'builtin' ? selectBuiltin(skill) : select(skill)} disabled={busy}>
            <strong>/{skill.name}</strong>
            <small>{skill.enabled ? t('켜짐', 'Enabled') : t('꺼짐', 'Disabled')} · {skill.sessionIds === null ? t('모든 봇', 'All bots') : t(`봇 ${skill.sessionIds.length}개`, `${skill.sessionIds.length} bot(s)`)}{skill.owner ? ` · ${skill.owner}` : ''}</small>
            {currentProbingIds.includes(skill.id) && <small className="skill-probing" role="status">{t('Python 탐색 중', 'Checking Python')}</small>}
            <span>{skill.instructions.split(/\n|(?<=[.!?。])\s/, 1)[0].slice(0, 100)}</span>
          </button>)}
      </aside>
      {activeTab === 'personal' ? <div className="automation-editor">
        <details className="skill-files-management">
          <summary>{t('개인 스킬 폴더 관리 · 가져오기/내보내기', 'Personal skill folder · import/export')}</summary>
          <div className="skill-files-controls">
            <p className="automation-help">{t('현재 폴더', 'Current folder')}: {skillFilesLoading ? t('불러오는 중…', 'Loading…') : <code>{skillFilesDirectory || t('확인할 수 없음', 'Unavailable')}</code>}</p>
            <label>{t('개인 스킬 폴더 절대 경로', 'Absolute personal skill folder path')}<input value={skillFilesDirectoryInput} spellCheck={false} autoComplete="off" onChange={event => setSkillFilesDirectoryInput(event.target.value)} /></label>
            <div className="automation-actions">
              <button type="button" disabled={busy || skillFilesLoading} onClick={() => void saveSkillFilesDirectory()}>{t('폴더 경로 저장', 'Save folder path')}</button>
              <button type="button" disabled={busy || skillFilesLoading} onClick={() => void exportSkillFiles()}>{t('개인 스킬 전체 내보내기', 'Export all personal skills')}</button>
              <button type="button" disabled={busy || skillFilesLoading || !skillFilesDirectory} onClick={() => void scanSkillFiles()}>{t('현재 폴더 다시 읽기', 'Re-read current folder')}</button>
            </div>
            <label>{t('미리 볼 외부 로컬 폴더 (예: 클론 경로)', 'External local folder to preview (for example, a clone path)')}<input value={skillFilesExternalDirectory} spellCheck={false} autoComplete="off" placeholder="/path/to/skills" onChange={event => setSkillFilesExternalDirectory(event.target.value)} /></label>
            <div className="automation-actions"><button type="button" disabled={busy || !skillFilesExternalDirectory.trim()} onClick={() => void scanSkillFiles(skillFilesExternalDirectory)}>{t('외부 폴더 미리보기', 'Preview external folder')}</button></div>
            {skillFilesScanDirectory && <p className="automation-help">{t('미리 본 폴더', 'Previewed folder')}: <code>{skillFilesScanDirectory}</code></p>}
            {draftDirty && <p className="skill-files-warning" role="status">{t('저장하지 않은 편집 초안이 있습니다. 폴더 작업과 가져오기는 초안을 바꾸지 않습니다. 다른 스킬을 열거나 새 스킬을 만들 때는 먼저 확인합니다.', 'You have unsaved edits. Folder actions and imports preserve the draft. Opening another skill or creating a new one asks before discarding it.')}</p>}
          </div>
          {skillFilesErrors.length > 0 && <div className="skill-files-errors" role="alert"><strong>{t('일부 파일을 읽지 못했습니다', 'Some files could not be read')}</strong><ul>{skillFilesErrors.map((message, index) => <li key={`${index}-${message}`}>{message}</li>)}</ul></div>}
          {skillFilesScanDirectory && skillFiles.length === 0 && skillFilesErrors.length === 0 && <p className="automation-help">{t('이 폴더에서 가져올 스킬을 찾지 못했습니다.', 'No importable skills were found in this folder.')}</p>}
          {skillFiles.length > 0 && <div className="skill-files-review">
            <div className="skill-files-list" aria-label={t('가져올 스킬 파일', 'Skill files to import')}>
              {skillFiles.map(item => {
                const key = `${item.name}:${item.digest}`;
                return <button type="button" key={key} aria-pressed={selectedSkillFileKey === key} className={selectedSkillFileKey === key ? 'selected' : ''} disabled={busy} onClick={() => { setSelectedSkillFileKey(key); setImportScope('source'); }}>
                  <strong>/{item.name}</strong><span>{item.conflict ? t(`충돌: ${item.conflict}`, `Conflict: ${item.conflict}`) : t('검토 필요', 'Review required')}</span>
                </button>;
              })}
            </div>
            {(() => {
              const selectedItem = skillFiles.find(item => `${item.name}:${item.digest}` === selectedSkillFileKey);
              if (!selectedItem) return <p className="automation-help">{t('목록에서 스킬을 선택해 전체 내용과 적용 범위를 검토하세요.', 'Select a skill to review its full contents and bot scope.')}</p>;
              const originalScope = selectedItem.sessionIds === null ? t('모든 봇', 'All bots') : selectedItem.sessionIds.length ? selectedItem.sessionIds.join(', ') : t('봇 없음', 'No bots');
              const existingSkill = skills.find(skill => skill.name === selectedItem.name);
              return <section className="skill-file-detail" aria-label={t('스킬 파일 검토', 'Review skill file')}>
                <h3>/{selectedItem.name}</h3>
                {selectedItem.updatedAt && <p className="automation-help">{t('기존 스킬 수정 시각', 'Saved skill updated')}: {new Date(selectedItem.updatedAt).toLocaleString()}</p>}
                <h4>{t('지침', 'Instructions')}</h4><pre>{selectedItem.instructions}</pre>
                <h4>{t('요구 사항', 'Requirements')}</h4><pre>{selectedItem.requirements || t('없음', 'None')}</pre>
                <h4>{t('승인 경계', 'Approval boundaries')}</h4><pre>{selectedItem.approvalBoundaries || t('없음', 'None')}</pre>
                <h4>{t('적용 범위', 'Bot scope')}</h4><p>{originalScope}</p>
                <label>{t('가져온 뒤 적용할 범위', 'Scope after import')}<select value={importScope} disabled={busy} onChange={event => setImportScope(event.target.value as ImportScope)}>
                  <option value="source">{t(`원본 범위 유지 (${originalScope})`, `Keep source scope (${originalScope})`)}</option>
                  <option value="global">{t('모든 봇', 'All bots')}</option>
                  <option value="current" disabled={!sessionId}>{t('현재 선택한 봇만', 'Selected bot only')}</option>
                </select></label>
                {!sessionId && <p className="automation-help">{t('선택된 봇이 없습니다. 모든 봇 또는 원본 범위를 선택할 수 있으며, 가져온 뒤 스킬 편집기에서 범위를 다시 지정할 수 있습니다.', 'No bot is selected. Choose all bots or keep the source scope; after import, you can reassign scope in the skill editor.')}</p>}
                <h4>{t('활성화', 'Enabled')}</h4><p>{selectedItem.enabled ? t('켜짐', 'Enabled') : t('꺼짐', 'Disabled')}</p>
                <h4>{t('시연 단계', 'Demonstration steps')}</h4>
                {selectedItem.steps.length ? <ol>{selectedItem.steps.map((step, index) => <li key={index}><strong>{step.action}</strong><pre>{step.detail}</pre></li>)}</ol> : <p>{t('시연 단계 없음', 'No demonstration steps')}</p>}
                {selectedItem.conflict && <p className="skill-files-warning" role="alert">{t('충돌이 있어 가져올 수 없습니다: ', 'Import is blocked because of a conflict: ')}{selectedItem.conflict}</p>}
                {existingSkill && !selectedItem.conflict && <p className="skill-files-warning" role="status">{t('같은 이름의 기존 개인 스킬이 가져온 내용으로 갱신됩니다.', 'The existing personal skill with this name will be replaced by the imported contents.')}</p>}
                <button type="button" disabled={busy || Boolean(selectedItem.conflict) || !skillFilesScanDirectory} onClick={() => importSkillFile(selectedItem)}>{t('검토한 스킬 가져오기…', 'Import reviewed skill…')}</button>
              </section>;
            })()}
          </div>}
        </details>
        {editingIsBuiltin && <p className="automation-message" role="alert">{t('선택한 ID가 내장 스킬로 분류되어 저장·삭제할 수 없습니다. 개인 초안은 보존됩니다.', 'This ID is now classified as built-in and cannot be saved or deleted here. The personal draft is preserved.')}</p>}<form onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>{t('슬래시 명령 이름', 'Slash command name')}<input required pattern="[a-z][a-z0-9-]*" maxLength={64} value={draft.name} placeholder="weekly-review" onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <label>{t('지침', 'Instructions')}<textarea required rows={6} maxLength={24000} value={draft.instructions} onChange={event => setDraft({ ...draft, instructions: event.target.value })} /></label>
        <label>{t('요구 사항', 'Requirements')}<textarea rows={3} maxLength={8000} value={draft.requirements} placeholder={t('필요한 계정·파일·입력·사전 준비', 'Required account, files, input, prerequisites…')} onChange={event => setDraft({ ...draft, requirements: event.target.value })} /></label>
        <label>{t('승인 경계', 'Approval boundaries')}<textarea rows={3} maxLength={8000} value={draft.approvalBoundaries} onChange={event => setDraft({ ...draft, approvalBoundaries: event.target.value })} /></label>
        <p className="automation-help">{t('지침은 작업 승인 절차를 우회하지 않음\n※ 스킬에 계정 정보 입력 금지', 'Instructions never bypass action approvals\n※ Do not put credentials in a skill').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p>
        {editingOwner && <p className="automation-help">{t('설치·관리: ', 'Installed and managed by: ')}<code>{editingOwner}</code><br />{t('직접 수정 가능 · 해당 패키지·봇 설정 업데이트 시 덮어쓰일 수 있음', 'You can edit it · a package or template update may overwrite your changes')}</p>}
        <div className="automation-row"><label className="automation-check"><input type="checkbox" checked={draft.enabled} onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />{t('켜짐', 'Enabled')}</label><label>{t('적용 봇', 'Bot scope')}<select value={draft.sessionIds === null ? 'global' : 'selected'} onChange={event => setDraft({ ...draft, sessionIds: event.target.value === 'global' ? null : sessionId ? [sessionId] : [] })}><option value="global">{t('모든 봇', 'All bots')}</option><option value="selected" disabled={!sessionId}>{t('선택한 봇만', 'Selected bot only')}</option></select></label></div>
        {draft.sessionIds !== null && <p className="automation-help">{t('켜진 봇 ID', 'Enabled bot IDs')}: {draft.sessionIds.join(', ') || t('없음', 'None')}<br />{t('선택한 봇만으로 바꾸면 이 목록이 교체됨', 'Switching to the selected bot replaces this list')}</p>}
        <details className="automation-details"><summary>{t('브라우저 시연으로 가르치기', 'Teach from a browser demonstration')}</summary><p>{t('① 작업 화면에서 기록 시작·중지 ② 여기서 기록 불러오기 ③ 단계를 가져와 직접 검토, 또는 봇에게 보내 스킬 저장 요청\n※ 보내기만으로 스킬이 저장되지는 않음 · 입력 텍스트는 가림', '① Record in the Workspace ② Load the recording here ③ Import steps to review yourself, or send it to the bot to save a skill\n※ Sending alone does not save a skill · typed input is redacted').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p><button type="button" onClick={() => void loadRecordings()} disabled={!sessionId || busy}>{t('기록 불러오기', 'Load recordings')}</button>{recordingsLoaded && !recordings.length && <p>{t('이 봇의 저장된 기록 없음', 'No recordings saved for this bot')}</p>}{recordings.length > 0 && <><label>{t('기록', 'Recording')}<select value={recordingId} onChange={event => setRecordingId(event.target.value)}>{recordings.map(item => <option key={item.id} value={item.id}>{new Date(item.startedAt).toLocaleString()} · {t(`${item.steps.length}단계`, `${item.steps.length} steps`)}{item.stoppedAt === null ? t(' · 기록 중', ' · recording') : ''}</option>)}</select></label><div className="automation-actions"><button type="button" disabled={!recordingId || busy} onClick={importRecording}>{t('단계 가져와 검토', 'Import steps for review')}</button><button type="button" disabled={busy || !sessionId || !recordings.some(item => item.id === recordingId && item.stoppedAt !== null && item.steps.length > 0)} onClick={sendForLearning}>{t('봇에게 보내 학습', 'Send recording to bot for learning')}</button></div><p className="automation-help">{t('진행 중인 기록은 작업 화면에서 먼저 중지\n학습은 실제 모델 작업 + 일반 저장 승인 필요\n실행 전 대화와 저장된 스킬 확인', 'Stop active recordings in the Workspace first\nLearning uses a real model turn and normal save approval\nCheck the conversation and saved skill before running').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p></>}</details>
        {draft.steps.length > 0 && <fieldset className="automation-steps"><legend>{t('시연 단계 검토', 'Review demonstration steps')}</legend>{draft.steps.map((step, index) => <div key={index}><label>{t(`단계 ${index + 1} 동작`, `Step ${index + 1} action`)}<input value={step.action} maxLength={100} onChange={event => setDraft({ ...draft, steps: draft.steps.map((item, itemIndex) => itemIndex === index ? { ...item, action: event.target.value } : item) })} /></label><label>{t('구체적 지침', 'Concrete instruction')}<textarea rows={3} value={step.detail} maxLength={4000} onChange={event => setDraft({ ...draft, steps: draft.steps.map((item, itemIndex) => itemIndex === index ? { ...item, detail: event.target.value } : item) })} /></label><button type="button" onClick={() => setDraft({ ...draft, steps: draft.steps.filter((_, itemIndex) => index !== itemIndex) })}>{t(`단계 ${index + 1} 삭제`, `Remove step ${index + 1}`)}</button></div>)}</fieldset>}
        <div className="automation-actions"><button type="submit" disabled={busy || editingIsBuiltin}><Icon name="save" size={16} />{editing ? t('변경 저장', 'Save changes') : t('스킬 저장', 'Save skill')}</button>{editing && !editingIsBuiltin && <button type="button" disabled={busy} onClick={() => { const message = draftDirty ? t('저장된 스킬과 저장하지 않은 초안을 모두 삭제합니까?', 'Delete the saved skill and discard the unsaved draft?') : t('저장된 스킬을 삭제합니까?', 'Delete this saved skill?'); if (window.confirm(message)) void act(async () => { await request(`/api/skills/${encodeURIComponent(editing)}`, 'DELETE'); await load(); reset(true); }); }}><Icon name="trash" size={16} />{t('삭제', 'Delete')}</button>}</div>
      </form>
      <section className="automation-use"><h3>{t('저장한 스킬 사용', 'Use saved skill')}</h3><p>{t('미리보기·실행 전 변경 저장 필요 (선택한 봇은 저장된 버전을 받음)', 'Save changes before previewing or running (the selected bot gets the saved version)')}</p>{editing && currentProbingIds.includes(editing) && <p className="skill-probing" role="status">{t('Python 탐색 중 · 사용 차단 상태는 아닙니다', 'Python probing · this does not block use')}</p>}{editing && currentUnavailable[editing] && <p className="automation-message" role="status">{t('현재 봇에서 사용할 수 없음: ', 'Unavailable for this bot: ')}{currentUnavailable[editing]}</p>}<label>{t('이번 실행 입력', 'Input for this run')}<textarea rows={3} maxLength={24000} value={input} onChange={event => setInput(event.target.value)} /></label><div className="automation-actions"><button type="button" disabled={busy || !canUse} onClick={() => void run(true)}>{t('안전 테스트: 미리보기', 'Safe test: preview')}</button><button type="button" disabled={busy || !canUse} onClick={() => void run(false)}><Icon name="play" size={16} />{t('선택한 봇에서 실행', 'Run in selected bot')}</button></div>{!sessionId && <p>{t('테스트·실행하려면 봇 선택', 'Select a bot to test or run')}</p>}{previewSkillId === editing && preview && <pre className="automation-preview">{preview}</pre>}</section>
      </div> : <div className="automation-editor">{viewedBuiltin ? <>
        <section className="automation-details skill-readonly">
          <h3>/{viewedBuiltin.name}</h3>
          <p className="automation-help">{t('내장 스킬 원본 · 지침은 읽기 전용이며 활성화와 봇 범위만 변경할 수 있습니다.', 'Built-in source · instructions are read-only; only activation and bot scope can be changed.')}</p>
          {currentProbingIds.includes(viewedBuiltin.id) && <p className="skill-probing" role="status">{t('Python 탐색 중 · 사용 차단 상태는 아닙니다', 'Python probing · this does not block use')}</p>}
          {currentUnavailable[viewedBuiltin.id] && <p className="automation-message" role="status">{t('현재 봇에서 사용할 수 없음: ', 'Unavailable for this bot: ')}{currentUnavailable[viewedBuiltin.id]}</p>}
          <h4>{t('지침', 'Instructions')}</h4><pre>{viewedBuiltin.instructions}</pre>
          {viewedBuiltin.requirements && <><h4>{t('요구 사항', 'Requirements')}</h4><pre>{viewedBuiltin.requirements}</pre></>}
          {viewedBuiltin.approvalBoundaries && <><h4>{t('승인 경계', 'Approval boundaries')}</h4><pre>{viewedBuiltin.approvalBoundaries}</pre></>}
          <div className="automation-row"><label className="automation-check"><input type="checkbox" checked={viewedBuiltin.enabled} disabled={busy} onChange={event => void updateBuiltin(viewedBuiltin, { enabled: event.target.checked })} />{t('켜짐', 'Enabled')}</label><label>{t('적용 봇', 'Bot scope')}<select value={viewedBuiltin.sessionIds === null ? 'global' : 'selected'} disabled={busy} onChange={event => void updateBuiltin(viewedBuiltin, { sessionIds: event.target.value === 'global' ? null : sessionId ? [sessionId] : [] })}><option value="global">{t('모든 봇', 'All bots')}</option><option value="selected" disabled={!sessionId}>{t('선택한 봇만', 'Selected bot only')}</option></select></label></div>
          {viewedBuiltin.sessionIds !== null && <p className="automation-help">{t('켜진 봇 ID', 'Enabled bot IDs')}: {viewedBuiltin.sessionIds.join(', ') || t('없음', 'None')}<br />{t('선택한 봇만으로 바꾸면 이 목록이 교체됨', 'Switching to the selected bot replaces this list')}</p>}
        </section>
        <section className="automation-use"><h3>{t('저장한 스킬 사용', 'Use saved skill')}</h3><p>{t('내장 스킬도 개인 스킬과 같은 미리보기·승인·실행 경로를 사용합니다.', 'Built-in skills use the same preview, approval and execution path as personal skills.')}</p><label>{t('이번 실행 입력', 'Input for this run')}<textarea rows={3} maxLength={24000} value={input} onChange={event => setInput(event.target.value)} /></label><div className="automation-actions"><button type="button" disabled={busy || !canUseBuiltin} onClick={() => void run(true, viewedBuiltin.id)}>{t('안전 테스트: 미리보기', 'Safe test: preview')}</button><button type="button" disabled={busy || !canUseBuiltin} onClick={() => void run(false, viewedBuiltin.id)}><Icon name="play" size={16} />{t('선택한 봇에서 실행', 'Run in selected bot')}</button></div>{!sessionId && <p>{t('테스트·실행하려면 봇 선택', 'Select a bot to test or run')}</p>}{previewSkillId === viewedBuiltin.id && preview && <pre className="automation-preview">{preview}</pre>}</section>
      </> : <p className="automation-help">{t('목록에서 내장 스킬을 선택하세요.', 'Select a built-in skill from the list.')}</p>}</div>}
    </div>
  </section>;
}
