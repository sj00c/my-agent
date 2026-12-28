import { openActivity } from './activity';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './Icon';
import { connectorCatalog, type ConnectorInfo } from '../../shared/connectors';
import { templateCategories, type BotSection, type MemoryFact, type MemoryImport, type ProductBot, type ReferenceLibrary, type TemplateCategory, type TemplateDraft, type TemplateInstall, type TemplateSummary, type ToolGroupInfo } from '../../shared/product';
import { BotAvatarEditor } from './BotAvatarEditor';
import { BotAvatar } from './BotAvatar';
import { BotConnectedFolders } from './ConnectedFoldersField';
import { categoryLabels } from './TemplateGallery';
import type { BotDetailTab } from './panel-targets';
import './product-panels.css';
import './bot-management.css';

async function request<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}

const formatBytes = (value: number) => value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KiB` : value < 1024 * 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(1)} MiB` : `${(value / 1024 / 1024 / 1024).toFixed(2)} GiB`;
const installStates: Record<TemplateInstall['state'], string> = { installed: '봇 만들기 완료', 'setup-queued': '시작 프롬프트 대기 중', 'setup-running': '시작 프롬프트 실행 중', 'setup-completed': '시작 설정 완료', 'setup-failed': '시작 설정 실패', 'setup-cancelled': '시작 설정 취소됨' };

function ReferenceSection({ base, onError }: { base: string; onError: (message: string) => void }) {
  const [library, setLibrary] = useState<ReferenceLibrary | null>(null); const [busy, setBusy] = useState(false);
  const load = useCallback(async () => setLibrary(await request<ReferenceLibrary>(`${base}/references`)), [base]);
  useEffect(() => { setLibrary(null); void load().catch(reason => onError(reason.message)); }, [load, onError]);
  async function upload(files: File[]) {
    setBusy(true);
    try {
      for (const file of files) {
        if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name}: 참고 자료는 파일당 25 MiB 이하여야 합니다.`);
        const response = await fetch(`${base}/references?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
        const data = await response.json(); if (!response.ok) throw new Error(`${file.name}: ${data.error || '업로드 실패'}`);
        setLibrary(data);
      }
    } catch (reason) { onError(reason instanceof Error ? reason.message : '업로드 실패'); } finally { setBusy(false); }
  }
  return <section><h3>참고 자료 라이브러리</h3>
    <p className="product-hint">작업 파일과 분리된 원본 자료<br />봇은 읽기만 가능 (수정·덮어쓰기 불가)<br />한도: 파일당 25 MiB, 최대 200개, 합계 1 GiB</p>
    {library && <p className="product-hint">{library.files.length}/{library.limits.files}개 · {formatBytes(library.totalBytes)} / 1 GiB</p>}
    <label><Icon name="cloud-upload" size={14} />자료 추가<input type="file" multiple disabled={busy || !library} onChange={event => { const files = [...(event.target.files ?? [])]; event.target.value = ''; if (files.length) void upload(files); }} /></label>
    <ul className="product-list">{library?.files.map(file => <li key={file.name}><span><Icon name="file" size={13} />{file.name}</span><small>{formatBytes(file.size)} · {new Date(file.modifiedAt).toLocaleString('ko-KR')}</small><div className="product-actions">
      <a className="product-download" href={`${base}/references/${encodeURIComponent(file.name)}`} download><Icon name="cloud-download" size={13} />받기</a>
      <button disabled={busy} aria-label={`${file.name} 삭제`} onClick={() => { if (!window.confirm(`참고 자료 '${file.name}'을 삭제합니까?`)) return; setBusy(true); void request<ReferenceLibrary>(`${base}/references/${encodeURIComponent(file.name)}`, 'DELETE').then(setLibrary).catch(reason => onError(reason.message)).finally(() => setBusy(false)); }}><Icon name="trash" size={13} /></button>
    </div></li>)}</ul>
  </section>;
}

function SaveTemplateSection({ base, sessionId, onError, onNotice }: { base: string; sessionId: string; onError: (message: string) => void; onNotice: (message: string) => void }) {
  const [draft, setDraft] = useState<TemplateDraft | null>(null); const [install, setInstall] = useState<TemplateInstall | null>(null);
  const [targets, setTargets] = useState<TemplateSummary[]>([]); const [target, setTarget] = useState('');
  const [title, setTitle] = useState(''); const [description, setDescription] = useState(''); const [category, setCategory] = useState<TemplateCategory>('other');
  const [connectors, setConnectors] = useState<string[]>([]); const [gettingStarted, setGettingStarted] = useState('');
  const [references, setReferences] = useState<string[]>([]); const [note, setNote] = useState(''); const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<TemplateSummary | null>(null);
  const load = useCallback(async () => {
    const [nextDraft, installed, gallery] = await Promise.all([request<TemplateDraft>(`${base}/template`), request<{ install: TemplateInstall | null; savedTemplates: string[] }>(`${base}/template-install`), request<{ templates: TemplateSummary[] }>('/api/product/templates')]);
    setDraft(nextDraft); setInstall(installed.install);
    const own = gallery.templates;
    setTargets(own); setTarget(installed.savedTemplates.find(id => own.some(item => item.id === id)) ?? '');
    setTitle(nextDraft.recipe.title); setDescription(nextDraft.recipe.description); setCategory(nextDraft.recipe.category);
    setConnectors(nextDraft.recipe.connectors.map(item => item.id)); setGettingStarted(nextDraft.recipe.gettingStarted?.prompt ?? ''); setReferences([]); setNote('');
  }, [base]);
  useEffect(() => { setDraft(null); setSaved(null); void load().catch(reason => onError(reason.message)); }, [load, onError]);
  if (!draft) return <section><h3>봇 설정 저장</h3><p className="product-hint">저장할 봇 설정을 불러오는 중…</p></section>;
  const reasons = new Map(draft.recipe.connectors.map(item => [item.id, item.reason]));
  const referenceBytes = draft.references.filter(file => references.includes(file.name)).reduce((sum, file) => sum + file.size, 0);
  return <section><h3>봇 설정 저장</h3>
    {install && <p className="product-hint">저장한 봇 설정 '{install.title}'{install.revision ? ` · 버전 ${install.revision}` : ''}으로 만든 봇 · {installStates[install.state]}{install.turnId ? ` · 작업 ${install.turnId}` : ''}</p>}
    <p className="product-hint">현재 봇 설정을 저장해 새 봇에서 재사용합니다 (기존 봇 복제 아님)<br />같은 설정에 다시 저장 → 새 버전 추가 (기존 버전 유지)<br />제외: 인증 정보·대화 기록·작업 파일·사용자 공통 기억<br />파일로 내보내 공유할 수 있습니다.</p>
    <form onSubmit={event => { event.preventDefault(); setBusy(true); void request<{ template: TemplateSummary }>('/api/product/templates', 'POST', {
      sessionId, templateId: target || null, title, description, category, note,
      connectors: connectors.map(id => ({ id, ...(reasons.get(id) ? { reason: reasons.get(id) } : {}) })),
      gettingStarted: gettingStarted.trim() ? { prompt: gettingStarted } : null, references,
    }).then(result => { setSaved(result.template); onNotice(`저장한 봇 설정 '${result.template.title}' · 버전 ${result.template.currentRevision}을 저장했습니다.`); return load(); }).catch(reason => onError(reason.message)).finally(() => setBusy(false)); }}>
      <label>저장 위치<select value={target} onChange={event => setTarget(event.target.value)}><option value="">새 설정</option>{targets.map(item => <option key={item.id} value={item.id}>{item.title} — 새 버전 {item.currentRevision + 1}</option>)}</select></label>
      <label>설정 이름<input required maxLength={120} value={title} onChange={event => setTitle(event.target.value)} /></label>
      <label>설명<textarea maxLength={2000} value={description} onChange={event => setDescription(event.target.value)} placeholder="예: 이 봇이 돕는 일 · 필요한 준비" /></label>
      <label>카테고리<select value={category} onChange={event => setCategory(event.target.value as TemplateCategory)}>{templateCategories.map(item => <option key={item} value={item}>{categoryLabels[item]}</option>)}</select></label>
      <fieldset><legend>필요한 연결 (계정 정보는 포함되지 않음)</legend>{connectorCatalog.map(entry => <label key={entry.id}><input type="checkbox" checked={connectors.includes(entry.id)} disabled={!connectors.includes(entry.id) && connectors.length >= 20} onChange={event => setConnectors(event.target.checked ? [...connectors, entry.id] : connectors.filter(id => id !== entry.id))} />{entry.name}</label>)}</fieldset>
      <label>시작 프롬프트 (선택)<textarea maxLength={8000} value={gettingStarted} onChange={event => setGettingStarted(event.target.value)} placeholder="봇을 만든 사용자가 원할 때 보낼 첫 요청" /></label>
      <fieldset><legend>포함할 참고 자료 (명시적으로 선택한 파일만, 합계 48 MiB 이하)</legend>{!draft.references.length ? <p className="product-hint">참고 자료가 없습니다.</p> : draft.references.map(file => <label key={file.name}><input type="checkbox" checked={references.includes(file.name)} onChange={event => setReferences(event.target.checked ? [...references, file.name] : references.filter(name => name !== file.name))} />{file.name} · {formatBytes(file.size)}</label>)}
        {referenceBytes > 48 * 1024 * 1024 && <p className="notice danger">선택한 자료가 48 MiB를 넘습니다.</p>}</fieldset>
      <label>버전 메모 (선택)<input maxLength={200} value={note} onChange={event => setNote(event.target.value)} /></label>
      <details open><summary>저장될 내용 미리보기</summary><ul className="product-list">
        <li><small>{draft.recipe.provider === 'claude' ? 'Claude' : 'Codex'}{draft.recipe.model ? ` · ${draft.recipe.model}` : ''} · 프로필 '{draft.recipe.profile.label || draft.recipe.title}'</small></li>
        <li><small>이 봇 전용 기억 {draft.recipe.memories.length}개</small></li>
        <li><small>이 봇 전용 스킬 {draft.recipe.skills.length}개{draft.recipe.skills.length ? `: ${draft.recipe.skills.map(skill => `/${skill.name}`).join(', ')}` : ''}</small></li>
        <li><small>자동화 {draft.recipe.routines.length}개{draft.recipe.routines.length ? `: ${draft.recipe.routines.map(routine => routine.name).join(', ')}` : ''} (새 봇에서는 일시정지)</small></li>
        <li><small>필요한 연결 {connectors.length}개 · 참고 자료 {references.length}개 ({formatBytes(referenceBytes)})</small></li>
      </ul>{draft.warnings.length > 0 && <ul className="notice danger">{draft.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}</details>
      <button disabled={busy || referenceBytes > 48 * 1024 * 1024}><Icon name="save" size={14} />{target ? '새 버전으로 저장' : '새 설정으로 저장'}</button>
    </form>
    {saved && <a className="product-download" href={`/api/product/templates/${encodeURIComponent(saved.id)}/revisions/${saved.currentRevision}/export${saved.counts.references ? '?references=1' : ''}`} download><Icon name="cloud-download" size={14} />방금 저장한 버전 {saved.currentRevision} 파일 내보내기{saved.counts.references ? ' (참고 자료 포함)' : ''}</a>}
  </section>;
}

/** "이 봇이 쓰는 기능": built-in feature groups plus one switch per MCP connector (the connector's own per-bot switch). */
function BotFeaturesSection({ base, sessionId, onError, onNotice }: { base: string; sessionId: string; onError: (message: string) => void; onNotice: (message: string) => void }) {
  const [groups, setGroups] = useState<ToolGroupInfo[] | null>(null);
  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const [features, connected] = await Promise.all([request<{ groups: ToolGroupInfo[] }>(`${base}/tool-groups`), request<{ connectors: ConnectorInfo[] }>(`/api/connectors?sessionId=${encodeURIComponent(sessionId)}`)]);
    setGroups(features.groups); setConnectors(connected.connectors.filter(item => item.enabled));
  }, [base, sessionId]);
  useEffect(() => { setGroups(null); setConnectors([]); void load().catch(reason => onError(reason.message)); }, [load, onError]);
  async function save(work: () => Promise<void>) {
    setBusy(true);
    try { await work(); onNotice('다음 메시지부터 적용됩니다.'); } catch (reason) { onError(reason instanceof Error ? reason.message : '저장하지 못했습니다.'); } finally { setBusy(false); }
  }
  const toggleGroup = (group: ToolGroupInfo, on: boolean) => void save(async () => {
    const enabled = groups!.filter(item => item.id === group.id ? on : item.enabled).map(item => item.id);
    setGroups((await request<{ groups: ToolGroupInfo[] }>(`${base}/tool-groups`, 'PUT', { enabled })).groups);
  });
  const toggleConnector = (connector: ConnectorInfo, on: boolean) => void save(async () => {
    const updated = await request<ConnectorInfo>(`/api/connectors/${encodeURIComponent(connector.id)}`, 'PATCH', { sessionId, enabled: on });
    setConnectors(current => current.map(item => item.id === updated.id ? updated : item));
  });
  return <section><h3>이 봇이 쓰는 기능</h3>
    <p className="product-hint">이 봇에 허용할 도구를 선택하세요. 다른 봇의 권한은 바뀌지 않습니다.</p>
    {!groups ? <p className="product-hint">불러오는 중…</p> : <div className="gk-card product-toggles">
      {groups.map(group => <label key={group.id}><span><strong>{group.label}{group.toggleable ? '' : ' · 항상 켜짐'}</strong><small>{group.description} 도구 {group.toolCount}개</small></span><input type="checkbox" checked={group.enabled} disabled={busy || !group.toggleable} onChange={event => toggleGroup(group, event.target.checked)} /></label>)}
      {connectors.map(connector => <label key={connector.id}><span><strong>{connector.name}</strong><small>연결한 서비스 · 도구 {connector.tools.filter(tool => tool.enabled).length}개</small></span><input type="checkbox" checked={connector.sessionEnabled !== false} disabled={busy} onChange={event => toggleConnector(connector, event.target.checked)} /></label>)}
    </div>}
  </section>;
}
export type BotDetailsView = 'settings' | 'memory' | 'references';
export type BotManagementCategory = 'basic' | 'knowledge' | 'features' | 'management';
const managementCategories: { id: BotManagementCategory; label: string; icon: 'settings-gear' | 'brain' | 'skills' | 'wrench' }[] = [
  { id: 'basic', label: '기본', icon: 'settings-gear' },
  { id: 'knowledge', label: '지식', icon: 'brain' },
  { id: 'features', label: '기능', icon: 'skills' },
  { id: 'management', label: '관리', icon: 'wrench' },
];
const INBOX_KEPT = '받은 요청 봇은 들어오는 메일을 받아 처리하는 기본 봇이라 지울 수 없습니다.';
const profileToggles = [
  { key: 'notifications', name: '알림', hint: '작업을 마치거나 승인이 필요할 때 알려 줍니다' },
  { key: 'pinned', name: '고정', hint: '봇 목록 맨 위에 둡니다' },
  { key: 'hidden', name: '목록에서 숨기기', hint: '숨긴 봇은 검색으로 찾을 수 있습니다' },
] as const;
/** Bot profile, memory and reference library; each view is one tab of the bot detail pane. */
export function BotDetailsPanel({ sessionId, view, initialCategory = 'basic', onChange, onNavigate }: { sessionId: string; view: BotDetailsView; initialCategory?: BotManagementCategory; onChange?: () => void; onNavigate: (tab: BotDetailTab | 'skills') => void }) {
  const [category, setCategory] = useState<BotManagementCategory>('basic');
  const [knowledgePage, setKnowledgePage] = useState<'memory' | 'references'>('memory');
  const [bot, setBot] = useState<ProductBot | null>(null);
  const [sections, setSections] = useState<BotSection[]>([]);
  const [memories, setMemories] = useState<MemoryFact[]>([]);
  const [imports, setImports] = useState<MemoryImport[]>([]);
  const [importText, setImportText] = useState(''); const [importSource, setImportSource] = useState('붙여넣은 텍스트');
  const [importScope, setImportScope] = useState<'bot' | 'global'>('bot'); const [importTier, setImportTier] = useState<'auto' | MemoryFact['tier']>('auto');
  const [error, setError] = useState(''); const [notice, setNotice] = useState(''); const [busy, setBusy] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [memoryText, setMemoryText] = useState(''); const [kind, setKind] = useState<'fact' | 'instruction'>('fact');
  const [scope, setScope] = useState<'bot' | 'global'>('bot'); const [editing, setEditing] = useState<string | null>(null);
  const [tier, setTier] = useState<MemoryFact['tier']>('profile');
  const [sectionName, setSectionName] = useState(''); const [confirmation, setConfirmation] = useState(''); const [deleteFiles, setDeleteFiles] = useState(false);
  const [handoffs, setHandoffs] = useState<{ turnId: string; sourceSessionId: string; sessionId: string; state: string; depth: number }[]>([]);
  const base = `/api/product/bots/${encodeURIComponent(sessionId)}`;
  const currentBase = useRef(base);
  currentBase.current = base;
  useEffect(() => {
    setCategory(view === 'settings' ? initialCategory : 'knowledge');
    setKnowledgePage(view === 'references' ? 'references' : 'memory');
  }, [initialCategory, view]);
  const load = useCallback(async () => {
    const [identity, organization, memory, lineage, imported] = await Promise.all([
      request<{ bot: ProductBot }>(base), request<{ sections: BotSection[] }>('/api/product/sections'),
      request<{ memories: MemoryFact[] }>(`${base}/memories`), request<{ handoffs: typeof handoffs }>(`${base}/handoffs`),
      request<{ imports: MemoryImport[] }>(`${base}/memories/imports`),
    ]);
    if (currentBase.current !== base) return;
    setBot(identity.bot); setSections(organization.sections); setMemories(memory.memories); setHandoffs(lineage.handoffs);
    setImports(imported.imports);
  }, [base]);
  useEffect(() => { setBot(null); setDeleted(false); setError(''); setNotice(''); setConfirmation(''); setEditing(null); setMemoryText(''); setImportText(''); setImports([]); setImportSource('붙여넣은 텍스트'); void load().catch(reason => setError(String(reason.message))); }, [load]);
  useEffect(() => {
    if (deleted) return;
    const events = openActivity();
    const listener = (event: MessageEvent) => {
      try { if (JSON.parse(event.data).topic !== 'product') return; } catch { return; }
      void Promise.all([request<{ memories: MemoryFact[] }>(`${base}/memories`), request<{ imports: MemoryImport[] }>(`${base}/memories/imports`)]).then(([memory, imported]) => {
        if (currentBase.current === base) { setMemories(memory.memories); setImports(imported.imports); }
      }).catch(() => { /* Explicit form actions surface errors; an unrelated metadata event may race deletion. */ });
    };
    events.addEventListener('feature', listener); return () => events.close();
  }, [base, deleted]);
  async function act(work: () => Promise<void>, message = '') {
    setBusy(true); setError(''); setNotice('');
    try { await work(); if (message) setNotice(message); onChange?.(); } catch (reason) { setError(reason instanceof Error ? reason.message : 'Request failed'); } finally { setBusy(false); }
  }
  const editProfile = (patch: Partial<ProductBot['profile']>) => setBot(current => current && ({ ...current, profile: { ...current.profile, ...patch } }));
  return <section className={`product-panel bot-management-settings bot-details-${view}`} aria-label="봇 설정">
    {error && <p className="notice danger" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {!bot ? <p>{deleted ? '삭제됨 → 다른 봇 선택' : error ? '봇 정보를 불러오지 못했습니다.' : '봇 정보를 불러오는 중…'}</p> : <>
      <nav className="bot-management-tabs" role="tablist" aria-label="봇 설정 분류">
        {managementCategories.map((item, index) => <button key={item.id} type="button" role="tab" id={`bot-management-tab-${item.id}`} aria-selected={category === item.id} aria-controls="bot-management-panel" tabIndex={category === item.id ? 0 : -1} onClick={() => setCategory(item.id)} onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
          event.preventDefault();
          const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? managementCategories.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + managementCategories.length) % managementCategories.length;
          const next = managementCategories[nextIndex];
          setCategory(next.id);
          document.getElementById(`bot-management-tab-${next.id}`)?.focus();
        }}>
          <Icon name={item.icon} size={16} />{item.label}
        </button>)}
      </nav>
      <div className="bot-management-content" role="tabpanel" id="bot-management-panel" aria-labelledby={`bot-management-tab-${category}`}>
      {category === 'basic' && <>
      <form className="bot-profile-form" onSubmit={event => { event.preventDefault(); void act(async () => { await request(base, 'PATCH', { title: bot.title, ...bot.profile }); await load(); }, '설정을 저장했습니다.'); }}>
        <details className="bot-avatar-options">
          <summary><BotAvatar profile={bot.profile} title={bot.title} size={40} decorative />아바타 변경</summary>
          <BotAvatarEditor profile={bot.profile} title={bot.title} disabled={busy} onChange={editProfile} onError={setError} />
        </details>
        <label>이름<input maxLength={120} value={bot.title} onChange={event => setBot({ ...bot, title: event.target.value })} required /></label>
        <label>목록 표시 이름<input maxLength={120} value={bot.profile.label} onChange={event => editProfile({ label: event.target.value })} /></label>
        <label>섹션<select value={bot.profile.sectionId ?? ''} onChange={event => editProfile({ sectionId: event.target.value || null })}><option value="">없음</option>{sections.map(section => <option key={section.id} value={section.id}>{section.name}</option>)}</select></label>
        <div className="gk-card product-toggles">{profileToggles.map(({ key, name, hint }) => <label key={key}><span><strong>{name}</strong><small>{hint}</small></span><input type="checkbox" checked={bot.profile[key]} disabled={key === 'hidden' && bot.profile.inbox} onChange={event => editProfile({ [key]: event.target.checked })} /></label>)}</div>
        <button disabled={busy} type="submit"><Icon name="save" size={14} />설정 저장</button>
      </form>
      </>}
      {category === 'features' && <>
      <BotFeaturesSection base={base} sessionId={sessionId} onError={setError} onNotice={setNotice} />
      <section className="bot-management-routes" aria-label="자동화와 스킬">
        <h3>자동화와 스킬</h3>
        <button type="button" className="bot-management-link" onClick={() => onNavigate('routines')}><span><strong>자동화</strong><small>일정과 이벤트로 실행되는 봇 작업</small></span><Icon name="chevron-right" size={15} /></button>
        <button type="button" className="bot-management-link" onClick={() => onNavigate('skills')}><span><strong>스킬</strong><small>/명령으로 사용하는 재사용 지침</small></span><Icon name="chevron-right" size={15} /></button>
      </section>
      </>}
      {category === 'management' && <>
      <section><h3>대화 맥락 초기화</h3><p className="product-hint">다음 메시지부터 이전 대화를 잊고 새로 시작<br />유지: 대화 기록·기억·자동화·스킬·파일<br />쓸 때: 대화가 길어져 느려지거나 엉뚱한 맥락이 섞일 때</p>
        <button disabled={busy} onClick={() => { if (window.confirm('지금까지의 대화를 잊고 새로 시작합니까?\n유지: 화면의 대화 기록·기억·자동화·파일')) void act(async () => { await request(`/api/sessions/${encodeURIComponent(sessionId)}/reset-context`, 'POST', {}); }, '다음 메시지부터 새 맥락으로 시작합니다.'); }}><Icon name="refresh" size={14} />대화 맥락 초기화</button>
      </section>
      <details className="product-share"><summary><Icon name="share" size={15} />봇 설정 저장·공유</summary><SaveTemplateSection base={base} sessionId={sessionId} onError={setError} onNotice={setNotice} /></details>
      <section><h3>목록과 읽음</h3><div className="product-actions"><button disabled={busy} onClick={() => void act(async () => { await request(`${base}/read`, 'POST', {}); await load(); }, '읽음으로 표시했습니다.')}>읽음 표시</button><button disabled={busy} onClick={() => void act(async () => { await request(`${base}/read`, 'POST', { unread: true }); await load(); }, '안 읽음으로 표시했습니다.')}>안 읽음 표시</button></div>
        <form onSubmit={event => { event.preventDefault(); void act(async () => { await request('/api/product/sections', 'POST', { name: sectionName }); setSectionName(''); await load(); }); }}><label>새 섹션<input value={sectionName} maxLength={80} onChange={event => setSectionName(event.target.value)} required /></label><button disabled={busy}><Icon name="plus" size={14} />추가</button></form>
        {sections.map(section => <div key={section.id} className="product-section-row"><input aria-label="섹션 이름" value={section.name} maxLength={80} onChange={event => setSections(sections.map(item => item.id === section.id ? { ...item, name: event.target.value } : item))} /><button disabled={busy} onClick={() => void act(async () => { await request(`/api/product/sections/${section.id}`, 'PATCH', { name: section.name }); await load(); })}>저장</button><button disabled={busy} aria-label={`${section.name} 섹션 삭제`} onClick={() => void act(async () => { await request(`/api/product/sections/${section.id}`, 'DELETE'); await load(); })}><Icon name="trash" size={14} /></button></div>)}
      </section>
      <section><h3>봇 간 전달 기록</h3>{!handoffs.length ? <p className="product-hint">전달 기록이 없습니다.</p> : <ul className="product-list">{handoffs.map(item => <li key={item.turnId}><small>{item.sourceSessionId} → {item.sessionId}</small><p>{item.state} · 깊이 {item.depth}</p><code>{item.turnId}</code></li>)}</ul>}</section>
      <section className="product-delete"><h3>봇 삭제</h3><p>삭제 전 실행·대기 작업 중지<br />영구 삭제: 대화·설정·봇의 기억</p><label><input type="checkbox" checked={deleteFiles} onChange={event => setDeleteFiles(event.target.checked)} />이 봇 폴더의 작업 파일·참고 자료·모델 세션 상태도 삭제</label><p className="product-hint">미선택 시 작업 파일·참고 자료 보존<br />서류함 폴더는 항상 보존</p><label>확인: 아래 봇 ID 입력<code>{sessionId}</code><input value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" /></label><button className="gk-danger" disabled={busy || bot.profile.inbox || confirmation !== sessionId} title={bot.profile.inbox ? INBOX_KEPT : undefined} onClick={() => void act(async () => { const result = await request<{ warning?: string }>(base, 'DELETE', { confirm: confirmation, deleteFiles }); setDeleted(true); setNotice(result.warning ?? '봇을 삭제했습니다.'); }, '봇을 삭제했습니다.')}><Icon name="trash" size={14} />봇 삭제</button></section>
      </>}
      {category === 'knowledge' && <>
      <nav className="bot-management-subtabs" aria-label="지식">
        <button type="button" aria-current={knowledgePage === 'memory' ? 'page' : undefined} onClick={() => setKnowledgePage('memory')}><Icon name="brain" size={15} />기억</button>
        <button type="button" aria-current={knowledgePage === 'references' ? 'page' : undefined} onClick={() => setKnowledgePage('references')}><Icon name="library" size={15} />참고 자료</button>
      </nav>
      {knowledgePage === 'references' && <BotConnectedFolders sessionId={sessionId} />}
      {knowledgePage === 'memory' && <>
      <section><h3>저장한 기억</h3><p className="product-hint">직접 등록한 항목만 기억 (대화 자동 기억 아님)<br />프로필: 지속되는 선호·사실 / 로그: 날짜·상황별 기록<br />새 요청에는 프로필 우선, 최근 로그 순으로 약 60,000자까지 전달 (나머지는 봇이 검색해 조회)<br />사용자 공통: 이 컴퓨터의 모든 봇에 적용 (팀 공유 아님)</p>
        <form onSubmit={event => { event.preventDefault(); void act(async () => { await request(`${base}/memories${editing ? `/${editing}` : ''}`, editing ? 'PATCH' : 'POST', { text: memoryText, kind, tier, scope }); setEditing(null); setMemoryText(''); await load(); }, '기억을 저장했습니다.'); }}>
          <label>내용<textarea value={memoryText} onChange={event => setMemoryText(event.target.value)} maxLength={4000} required /></label>
          <div className="product-actions"><select aria-label="기억 종류" value={kind} onChange={event => setKind(event.target.value as typeof kind)}><option value="fact">사실</option><option value="instruction">지침 / 역할</option></select><select aria-label="기억 계층" value={tier} onChange={event => setTier(event.target.value as typeof tier)}><option value="profile">프로필 · 지속 정보</option><option value="log">로그 · 상황 기록</option></select><select aria-label="기억 범위" value={scope} onChange={event => setScope(event.target.value as typeof scope)}><option value="bot">이 봇만</option><option value="global">사용자 공통 · 모든 봇</option></select><button disabled={busy}>{editing ? '수정 저장' : '기억하기'}</button>{editing && <button type="button" onClick={() => { setEditing(null); setMemoryText(''); }}>취소</button>}</div>
        </form>
        <ul className="product-list">{memories.map(memory => <li key={memory.id}><p>{memory.text}</p><small>{memory.kind === 'instruction' ? '지침' : '사실'} · {memory.tier === 'log' ? '로그' : '프로필'} · {memory.sessionId ? '이 봇' : '사용자 공통'} · 출처: {memory.source}</small><div className="product-actions"><button onClick={() => { setEditing(memory.id); setMemoryText(memory.text); setKind(memory.kind); setTier(memory.tier); setScope(memory.sessionId ? 'bot' : 'global'); }}>수정</button><button disabled={busy} onClick={() => void act(async () => { await request(`${base}/memories/${memory.id}`, 'DELETE'); await load(); })}>잊기</button></div></li>)}</ul>
      </section>
      <section><h3>텍스트에서 기억 가져오기</h3>
        <p className="product-hint">원문은 대화에 표시되고 선택한 Claude/Codex로 전송됨<br />봇이 중복 확인 → 비밀정보 제외 → 항목별로 저장 요청 (원문 전체는 자동 저장 안 됨)<br />저장은 일반 승인 정책 적용<br />결과 요약은 대화에서, 저장 항목은 위 목록에서 확인·수정·삭제</p>
        <p className="product-hint">※ 보내기 전 암호·인증 토큰·키·금융정보 직접 삭제 (자동 제외는 완전하지 않음)</p>
        <form onSubmit={event => { event.preventDefault(); void act(async () => { const result = await request<{ importId: string; turnId: string; queued: boolean }>(`${base}/memories/import`, 'POST', { text: importText, sourceLabel: importSource, scope: importScope, tier: importTier }); setImportText(''); await load(); setNotice(`${result.queued ? '분석 요청을 대기열에 넣었습니다.' : '분석 요청을 접수했습니다.'} 대화에서 항목별 저장 승인·요약 확인. 작업: ${result.turnId}`); }); }}>
          <label>텍스트 파일 불러오기<input type="file" accept=".txt,.md,.json,.csv,.log,text/*,application/json" disabled={busy} onChange={event => { const file = event.target.files?.[0]; if (!file) return; void act(async () => { if (file.size > 240000) throw new Error('파일은 240 KB, 가져올 텍스트는 60,000자 이하여야 합니다.'); const content = await file.text(); if (content.length > 60000 || content.includes('\0')) throw new Error('60,000자 이하 텍스트 파일만 선택 가능'); setImportText(content); setImportSource(file.name.slice(0, 120)); }); event.target.value = ''; }} /></label>
          <label>출처 이름<input required maxLength={120} value={importSource} onChange={event => setImportSource(event.target.value)} /></label>
          <label>가져올 원문<textarea required maxLength={60000} value={importText} onChange={event => setImportText(event.target.value)} placeholder="가져올 선호·사실·역할·기록만 붙여넣기" /></label>
          <div className="product-actions"><select aria-label="가져오기 범위" value={importScope} onChange={event => setImportScope(event.target.value as typeof importScope)}><option value="bot">이 봇만</option><option value="global">사용자 공통 · 모든 봇</option></select><select aria-label="가져오기 계층" value={importTier} onChange={event => setImportTier(event.target.value as typeof importTier)}><option value="auto">프로필 / 로그 분류 요청</option><option value="profile">프로필 · 지속 정보</option><option value="log">로그 · 상황 기록</option></select></div>
          <button disabled={busy || !importText.trim()}><Icon name="cloud-upload" size={14} />봇에게 분석·항목별 저장 요청</button>
        </form>
        <ul className="product-list">{imports.map(item => <li key={item.id}><strong>{item.sourceLabel}</strong><small>{item.scope === 'global' ? '사용자 공통' : '이 봇'} · {item.tier === 'auto' ? '프로필/로그 분류' : item.tier} · {item.state} · 현재 저장 항목 {item.savedCount}개</small><small>{new Date(item.createdAt).toLocaleString('ko-KR')}</small>{item.turnId && <code>대화 작업: {item.turnId}</code>}</li>)}</ul>
      </section>
      </>}
      {knowledgePage === 'references' && <ReferenceSection base={base} onError={setError} />}
      </>}
      </div>
    </>}
  </section>;
}
