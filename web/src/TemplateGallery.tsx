import { openActivity } from './activity';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { BotAvatar } from './BotAvatar';
import { Icon } from './Icon';
import type { ProductBot, StagedTemplateImport, TemplateCategory, TemplateInstall, TemplatePreview, TemplateSummary } from '../../shared/product';
import './product-panels.css';

async function api<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `요청 실패 (${response.status})`);
  return data as T;
}
export const categoryLabels: Record<TemplateCategory, string> = { productivity: '생산성', research: '리서치', development: '개발', writing: '글쓰기', learning: '학습', other: '기타' };
const originLabels: Record<TemplateSummary['origin'], string> = { saved: '내가 저장', imported: '가져옴' };
const formatBytes = (value: number) => value < 1024 ? `${value} B` : value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KiB` : `${(value / 1024 / 1024).toFixed(1)} MiB`;
type ConnectorStatus = { catalogId: string; installed: number; connected: number };
type CreateResult = { bot: ProductBot; install: TemplateInstall; warning?: string; gettingStarted?: { turnId: string; queued: boolean } };

/** Connection state of the apps a template needs; fetched only while a preview that lists them is shown. */
function useConnectorStatus(enabled: boolean) {
  const [status, setStatus] = useState<ConnectorStatus[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void api<{ status: ConnectorStatus[] }>('/api/connectors/catalog').then(result => { if (live) setStatus(result.status); }).catch(() => { if (live) setStatus(null); });
    return () => { live = false; };
  }, [enabled]);
  return status;
}

/** Exact contents used to create a bot; shared by the gallery and the deep-link confirmation. */
export function TemplatePreviewView({ preview, connectors }: { preview: TemplatePreview; connectors: ConnectorStatus[] | null }) {
  return <div className="template-preview">
    <p className="product-hint">{preview.provider === 'claude' ? 'Claude' : 'Codex'}{preview.model ? ` · ${preview.model}` : ' · 기본 모델'} · {categoryLabels[preview.category]}</p>
    {preview.warnings.length > 0 && <ul className="notice danger">{preview.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
    <h4>필요한 연결 ({preview.connectors.length})</h4>
    {!preview.connectors.length ? <p className="product-hint">필요한 연결 없음</p> : <ul className="product-list">{preview.connectors.map(connector => {
      const state = connectors?.find(item => item.catalogId === connector.id);
      return <li key={connector.id}><strong>{connector.name ?? connector.id}</strong>{connector.reason && <small>{connector.reason}</small>}
        <small>{!connector.name ? '앱 목록에 없음 · 먼저 추가 필요' : connectors === null ? '연결 상태 확인 불가' : state?.connected ? '연결됨' : state?.installed ? '등록됨 · 연결 필요' : '연결 필요'}</small></li>;
    })}</ul>}
    <p className="product-hint">로그인 정보는 포함되지 않습니다. 필요한 서비스는 봇을 만든 뒤 연결에서 설정하세요.</p>
    <h4>기억 {preview.memories.length}개</h4>
    <p className="product-hint">공통 {preview.memoryCapacity.globalEntries}개 + 설정 {preview.memories.length}개 / 최대 {preview.memoryCapacity.limit}개{preview.memoryCapacity.fits ? '' : ' → 한도 초과로 만들 수 없음'}</p>
    {preview.memories.length > 0 && <details><summary>기억 보기</summary><ul className="product-list">{preview.memories.map((memory, index) => <li key={index}><p>{memory.text}</p><small>{memory.kind === 'instruction' ? '지침' : '사실'} · {memory.tier === 'log' ? '로그' : '프로필'} · 이 봇 전용</small></li>)}</ul></details>}
    <h4>스킬 {preview.skills.length}개 · 이 봇 전용</h4>
    {preview.skills.length > 0 && <ul className="product-list">{preview.skills.map(skill => <li key={skill.installName}><strong>/{skill.installName}{skill.installName !== skill.name ? ` (원래 /${skill.name})` : ''}</strong><details><summary>지침{skill.steps ? ` · 단계 ${skill.steps}개` : ''}</summary><pre>{skill.instructions}</pre>{skill.requirements && <small>필요 조건: {skill.requirements}</small>}{skill.approvalBoundaries && <small>승인 경계: {skill.approvalBoundaries}</small>}</details></li>)}</ul>}
    <h4>자동화 {preview.routines.length}개 · 새 봇에서는 일시정지</h4>
    {preview.routines.length > 0 && <ul className="product-list">{preview.routines.map((routine, index) => <li key={index}><strong>{routine.name}</strong><small>{routine.schedule} · 일시정지</small>{routine.needsSetup && <small>설정 필요: {routine.needsSetup}</small>}<details><summary>프롬프트</summary><pre>{routine.prompt}</pre></details></li>)}</ul>}
    <p className="product-hint">자동화는 꺼진 상태로 시작합니다. 자동화에서 직접 켜세요.</p>
    <h4>참고 자료 {preview.references.length}개</h4>
    {preview.references.length > 0 && <ul className="product-list">{preview.references.map(file => <li key={file.name}><span>{file.name}</span><small>{formatBytes(file.size)}</small></li>)}</ul>}
    {preview.gettingStarted && <><h4>시작 프롬프트</h4><pre className="template-prompt">{preview.gettingStarted.prompt}</pre></>}
  </div>;
}

function CreateFromTemplate({ id, revision, preview, onCreated, onError }: { id: string; revision: number; preview: TemplatePreview; onCreated: (result: CreateResult) => void; onError: (message: string) => void }) {
  const [title, setTitle] = useState(preview.title); const [start, setStart] = useState(false); const [busy, setBusy] = useState(false);
  useEffect(() => { setTitle(preview.title); setStart(false); }, [preview]);
  return <form className="template-create" onSubmit={event => {
    event.preventDefault(); setBusy(true);
    void api<CreateResult>(`/api/product/templates/${encodeURIComponent(id)}/revisions/${revision}/create`, 'POST', { title, startGettingStarted: start, expected: { skills: preview.skills.map(skill => skill.installName) } })
      .then(onCreated).catch(reason => onError(reason instanceof Error ? reason.message : '봇을 만들지 못했습니다.')).finally(() => setBusy(false));
  }}>
    <label>새 봇 이름<input required maxLength={120} value={title} onChange={event => setTitle(event.target.value)} /></label>
    {preview.gettingStarted && <label><input type="checkbox" checked={start} onChange={event => setStart(event.target.checked)} />만든 뒤 시작 프롬프트를 바로 보내기</label>}
    <button disabled={busy || !preview.memoryCapacity.fits}><Icon name="robot" size={14} />위 내용으로 봇 만들기</button>
  </form>;
}

export function TemplateGallery({ onCreated }: { onCreated?: (botId: string) => void }) {
  const [templates, setTemplates] = useState<TemplateSummary[]>([]);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState(''); const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<TemplatePreview | null>(null);
  const [withReferences, setWithReferences] = useState(false);
  const [error, setError] = useState(''); const [notice, setNotice] = useState(''); const [busy, setBusy] = useState(false);
  const connectors = useConnectorStatus(Boolean(preview));
  const load = useCallback(async () => { const result = await api<{ templates: TemplateSummary[] }>('/api/product/templates'); setTemplates(result.templates); }, []);
  useEffect(() => { void load().catch(reason => setError(reason.message)); }, [load]);
  useEffect(() => {
    const events = openActivity();
    const listener = (event: MessageEvent) => { try { if (JSON.parse(event.data).topic !== 'product-templates') return; } catch { return; } void load().catch(() => undefined); };
    events.addEventListener('feature', listener); return () => events.close();
  }, [load]);
  const selected = templates.find(item => item.id === selectedId);
  useEffect(() => { if (selected && !selected.revisions.some(item => item.revision === revision)) setRevision(selected.currentRevision); }, [selected, revision]);
  useEffect(() => {
    setPreview(null); setWithReferences(false);
    if (!selectedId || !revision) return;
    let current = true;
    void api<{ preview: TemplatePreview }>(`/api/product/templates/${encodeURIComponent(selectedId)}/revisions/${revision}/preview`)
      .then(result => { if (current) setPreview(result.preview); }).catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [selectedId, revision]);
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return templates.filter(item => !needle || [item.title, item.description, item.profile.label, categoryLabels[item.category]].some(value => value.toLocaleLowerCase().includes(needle)));
  }, [templates, query]);
  async function act(work: () => Promise<void>) { setBusy(true); setError(''); setNotice(''); try { await work(); } catch (reason) { setError(reason instanceof Error ? reason.message : '요청 실패'); } finally { setBusy(false); } }
  const revisionInfo = selected?.revisions.find(item => item.revision === revision);
  return <section className="product-panel template-gallery" aria-label="저장한 봇 설정">
    <h2>저장한 봇 설정</h2>
    <p className="product-hint">기존 봇의 설정으로 새 봇을 만듭니다. 대화 기록은 복사하지 않습니다.<br />봇 설정 → 관리에서 설정을 저장하거나 파일로 가져오세요.</p>
    {error && <p className="notice danger" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="template-toolbar">
      <label className="template-search"><Icon name="search" size={14} /><input type="search" aria-label="저장한 봇 설정 검색" placeholder="이름·설명 검색" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label className="product-download"><Icon name="cloud-upload" size={14} />설정 파일 가져오기<input type="file" accept="application/json,.json" disabled={busy} onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
        void act(async () => {
          if (file.size > 64 * 1024 * 1024) throw new Error('설정 파일은 64 MiB 이하여야 합니다.');
          const response = await fetch(`/api/product/templates/import?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
          const data = await response.json(); if (!response.ok) throw new Error(data.error || '가져오지 못했습니다.');
          await load(); setSelectedId(data.template.id); setNotice('저장한 봇 설정에 추가됨 → 내용 확인 후 봇 만들기');
        });
      }} /></label>
    </div>
    {!visible.length ? <p className="product-hint">{templates.length ? '검색 결과 없음' : '저장한 봇 설정 없음'}</p> : <ul className="template-cards">{visible.map(item => <li key={item.id}>
      <button type="button" className={item.id === selectedId ? 'selected' : ''} onClick={() => { setSelectedId(item.id); setRevision(item.currentRevision); setNotice(''); setError(''); }}>
        <BotAvatar profile={item.profile} title={item.title} size={36} />
        <span><strong>{item.title}</strong><small>{categoryLabels[item.category]} · {originLabels[item.origin]} · 버전 {item.currentRevision}</small><small className="template-description">{item.description || '설명 없음'}</small>
          <small>기억 {item.counts.memories} · 스킬 {item.counts.skills} · 자동화 {item.counts.routines} · 연결 {item.counts.connectors} · 참고 자료 {item.counts.references}</small></span>
      </button></li>)}</ul>}
    {selected && <article className="template-details" aria-label={`${selected.title} 상세`}>
      <header><BotAvatar profile={selected.profile} title={selected.title} size={36} /><div><h3>{selected.title}</h3><small>{originLabels[selected.origin]} · 현재 버전 {selected.currentRevision}{selected.sourceSessionId ? ` · 저장 원본 봇 ${selected.sourceSessionId}` : ''}</small></div>
        <button type="button" aria-label="상세 닫기" onClick={() => setSelectedId('')}><Icon name="close" size={14} /></button></header>
      <p>{selected.description}</p>
      <label>버전<select value={revision} onChange={event => setRevision(Number(event.target.value))}>{selected.revisions.map(item => <option key={item.revision} value={item.revision}>버전 {item.revision}{item.revision === selected.currentRevision ? ' (현재)' : ''} · {new Date(item.createdAt).toLocaleString('ko-KR')}{item.note ? ` · ${item.note}` : ''}</option>)}</select></label>
      <p className="product-hint">저장한 버전은 바뀌지 않습니다. 다시 저장하면 새 버전이 추가됩니다.</p>
      <div className="product-actions">
        {revisionInfo && revisionInfo.referenceCount > 0 && <label><input type="checkbox" checked={withReferences} onChange={event => setWithReferences(event.target.checked)} />참고 자료 {revisionInfo.referenceCount}개 ({formatBytes(revisionInfo.referenceBytes)}) 포함</label>}
        <a className="product-download" href={`/api/product/templates/${encodeURIComponent(selected.id)}/revisions/${revision}/export${withReferences ? '?references=1' : ''}`} download><Icon name="cloud-download" size={14} />버전 {revision} 파일 내보내기</a>
        <button type="button" disabled={busy} onClick={() => { if (window.confirm(`'${selected.title}' 설정과 모든 버전을 삭제합니까?\n※ 이미 만든 봇·내보낸 파일은 유지됩니다.`)) void act(async () => { await api(`/api/product/templates/${encodeURIComponent(selected.id)}`, 'DELETE'); setSelectedId(''); await load(); setNotice('저장한 봇 설정을 삭제했습니다.'); }); }}><Icon name="trash" size={14} />갤러리에서 삭제</button>
      </div>
      <h4>봇 만들기 미리보기 (버전 {revision})</h4>
      {!preview ? <p className="product-hint">봇 만들기 내용을 확인하는 중…</p> : <>
        <TemplatePreviewView preview={preview} connectors={connectors} />
        <CreateFromTemplate id={selected.id} revision={revision} preview={preview} onError={setError} onCreated={result => {
          setNotice(`'${result.bot.title}' 봇을 만들었습니다.${result.gettingStarted ? ' 시작 프롬프트를 보냈습니다.' : ''}${result.warning ? ` ${result.warning}` : ''}`);
          onCreated?.(result.bot.id);
        }} />
      </>}
    </article>}
  </section>;
}

/** Mounted once app-wide: confirms template files handed over by the desktop deep link. Nothing installs without a click. */
export function TemplateImportConfirm({ onCreated }: { onCreated?: (botId: string) => void }) {
  const [staged, setStaged] = useState<StagedTemplateImport[]>([]);
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [notice, setNotice] = useState('');
  const connectors = useConnectorStatus(staged.length > 0);
  const load = useCallback(async () => { const result = await api<{ staged: StagedTemplateImport[] }>('/api/product/templates/staged'); setStaged(result.staged); }, []);
  useEffect(() => { void load().catch(() => undefined); }, [load]);
  useEffect(() => {
    const events = openActivity();
    const listener = (event: MessageEvent) => { try { if (JSON.parse(event.data).topic !== 'product-templates') return; } catch { return; } void load().catch(() => undefined); };
    events.addEventListener('feature', listener); return () => events.close();
  }, [load]);
  const current = staged[0];
  if (!current && !notice) return null;
  async function act(work: () => Promise<void>) { setBusy(true); setError(''); try { await work(); } catch (reason) { setError(reason instanceof Error ? reason.message : '요청 실패'); } finally { setBusy(false); } }
  const accept = async () => { const result = await api<{ template: TemplateSummary }>(`/api/product/templates/staged/${current!.id}/accept`, 'POST', {}); await load(); return result.template; };
  return <div className="template-import-backdrop" role="presentation">
    <section className="gk product-panel template-import-dialog" role="dialog" aria-modal="true" aria-label="저장한 봇 설정 가져오기 확인">
      {!current ? <><p role="status">{notice}</p><button type="button" onClick={() => setNotice('')}>닫기</button></> : <>
        <h2>저장한 봇 설정 가져오기</h2>
        <p className="product-hint">파일: '{current.sourceName}'{staged.length > 1 ? ` · 대기 ${staged.length - 1}개 더 있음` : ''}<br />아직 갤러리에 저장되지 않았습니다. 가져와도 봇은 만들어지지 않습니다.<br />※ 출처를 신뢰할 때만 추가</p>
        {error && <p className="notice danger" role="alert">{error}</p>}
        <header className="template-details-header"><BotAvatar profile={current.preview.profile} title={current.preview.title} size={36} /><div><h3>{current.preview.title}</h3><p>{current.preview.description}</p></div></header>
        <TemplatePreviewView preview={current.preview} connectors={connectors} />
        <div className="product-actions">
          <button type="button" disabled={busy} onClick={() => void act(async () => { await accept(); setNotice('저장한 봇 설정에 추가했습니다. 새 봇 → 저장한 설정 사용에서 만들 수 있습니다.'); })}>설정만 가져오기</button>
          <button type="button" disabled={busy || !current.preview.memoryCapacity.fits} onClick={() => void act(async () => {
            const template = await accept();
            const result = await api<CreateResult>(`/api/product/templates/${encodeURIComponent(template.id)}/revisions/${template.currentRevision}/create`, 'POST', { expected: { skills: current.preview.skills.map(skill => skill.installName) } });
            setNotice(`설정을 가져와 '${result.bot.title}' 봇을 만들었습니다.`); onCreated?.(result.bot.id);
          })}><Icon name="robot" size={14} />가져오고 봇 만들기</button>
          <button type="button" disabled={busy} onClick={() => void act(async () => { await api(`/api/product/templates/staged/${current.id}`, 'DELETE'); await load(); })}><Icon name="close" size={14} />버리기</button>
        </div>
      </>}
    </section>
  </div>;
}
