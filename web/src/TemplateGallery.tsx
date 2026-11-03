import { openActivity } from './activity';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { BotAvatar } from './BotAvatar';
import { Icon } from './Icon';
import { templateCategories, type ProductBot, type StagedTemplateImport, type TemplateCategory, type TemplateInstall, type TemplatePreview, type TemplateSummary } from '../../shared/product';
import './product-panels.css';

async function api<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `요청 실패 (${response.status})`);
  return data as T;
}
export const categoryLabels: Record<TemplateCategory, string> = { productivity: '생산성', research: '리서치', development: '개발', writing: '글쓰기', learning: '학습', other: '기타' };
const originLabels: Record<TemplateSummary['origin'], string> = { bundled: '기본 제공', saved: '내가 저장', imported: '가져옴' };
const formatBytes = (value: number) => value < 1024 ? `${value} B` : value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KiB` : `${(value / 1024 / 1024).toFixed(1)} MiB`;
type ConnectorStatus = { catalogId: string; installed: number; connected: number };
type CreateResult = { bot: ProductBot; install: TemplateInstall; warning?: string; gettingStarted?: { turnId: string; queued: boolean } };

function useConnectorStatus() {
  const [status, setStatus] = useState<ConnectorStatus[] | null>(null);
  useEffect(() => { void api<{ status: ConnectorStatus[] }>('/api/connectors/catalog').then(result => setStatus(result.status)).catch(() => setStatus(null)); }, []);
  return status;
}

/** Exactly what will be installed; shared by the gallery and the deep-link confirmation. */
export function TemplatePreviewView({ preview, connectors }: { preview: TemplatePreview; connectors: ConnectorStatus[] | null }) {
  return <div className="template-preview">
    <p className="product-hint">{preview.provider === 'claude' ? 'Claude' : 'Codex'}{preview.model ? ` · ${preview.model}` : ' · 기본 모델'} · {categoryLabels[preview.category]}</p>
    {preview.warnings.length > 0 && <ul className="notice danger">{preview.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
    <h4>필요한 연결 ({preview.connectors.length})</h4>
    {!preview.connectors.length ? <p className="product-hint">외부 계정 연결이 필요하지 않습니다.</p> : <ul className="product-list">{preview.connectors.map(connector => {
      const state = connectors?.find(item => item.catalogId === connector.id);
      return <li key={connector.id}><strong>{connector.name ?? connector.id}</strong>{connector.reason && <small>{connector.reason}</small>}
        <small>{!connector.name ? '이 앱의 커넥터 카탈로그에 없음 — 직접 추가 필요' : connectors === null ? '연결 상태 확인 불가' : state?.connected ? '연결됨' : state?.installed ? '설치됨 · 연결 필요' : '연결 필요 — 커넥터 패널에서 연결하세요'}</small></li>;
    })}</ul>}
    <p className="product-hint">템플릿에는 인증 정보가 없습니다. 연결은 봇을 만든 뒤 이 컴퓨터의 계정으로 직접 해야 합니다.</p>
    <h4>메모리 {preview.memories.length}개</h4>
    <p className="product-hint">사용자 공통 메모리 {preview.memoryCapacity.globalEntries}개 + 템플릿 메모리 {preview.memories.length}개 / 최대 {preview.memoryCapacity.limit}개{preview.memoryCapacity.fits ? '' : ' — 한도 초과로 만들 수 없습니다'}</p>
    {preview.memories.length > 0 && <details><summary>메모리 보기</summary><ul className="product-list">{preview.memories.map((memory, index) => <li key={index}><p>{memory.text}</p><small>{memory.kind === 'instruction' ? '지침' : '사실'} · {memory.tier === 'log' ? '로그' : '프로필'} · 이 봇 전용</small></li>)}</ul></details>}
    <h4>스킬 {preview.skills.length}개 · 이 봇 전용</h4>
    {preview.skills.length > 0 && <ul className="product-list">{preview.skills.map(skill => <li key={skill.installName}><strong>/{skill.installName}{skill.installName !== skill.name ? ` (원래 /${skill.name})` : ''}</strong><details><summary>지침{skill.steps ? ` · 단계 ${skill.steps}개` : ''}</summary><pre>{skill.instructions}</pre>{skill.requirements && <small>필요 조건: {skill.requirements}</small>}{skill.approvalBoundaries && <small>승인 경계: {skill.approvalBoundaries}</small>}</details></li>)}</ul>}
    <h4>루틴 {preview.routines.length}개 · 모두 일시정지 상태로 설치</h4>
    {preview.routines.length > 0 && <ul className="product-list">{preview.routines.map((routine, index) => <li key={index}><strong>{routine.name}</strong><small>{routine.schedule} · 일시정지</small>{routine.needsSetup && <small>설정 필요: {routine.needsSetup}</small>}<details><summary>프롬프트</summary><pre>{routine.prompt}</pre></details></li>)}</ul>}
    <p className="product-hint">루틴은 자동으로 실행되지 않습니다. 루틴 패널에서 직접 켜야 하며, 실행할 때도 일반 승인 정책이 적용됩니다.</p>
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
  const [query, setQuery] = useState(''); const [category, setCategory] = useState<TemplateCategory | ''>('');
  const [selectedId, setSelectedId] = useState(''); const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<TemplatePreview | null>(null);
  const [withReferences, setWithReferences] = useState(false);
  const [error, setError] = useState(''); const [notice, setNotice] = useState(''); const [busy, setBusy] = useState(false);
  const connectors = useConnectorStatus();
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
    return templates.filter(item => (!category || item.category === category) && (!needle || [item.title, item.description, item.profile.label, categoryLabels[item.category]].some(value => value.toLocaleLowerCase().includes(needle))));
  }, [templates, query, category]);
  async function act(work: () => Promise<void>) { setBusy(true); setError(''); setNotice(''); try { await work(); } catch (reason) { setError(reason instanceof Error ? reason.message : '요청 실패'); } finally { setBusy(false); } }
  const revisionInfo = selected?.revisions.find(item => item.revision === revision);
  return <section className="product-panel template-gallery" aria-label="템플릿 갤러리">
    <h2>템플릿 갤러리</h2>
    <p className="product-hint">로컬 템플릿으로 역할·메모리·스킬·루틴·참고 자료를 갖춘 봇을 만듭니다. 이 앱은 이 컴퓨터(127.0.0.1)에서만 동작하므로 공개 공유 링크는 만들 수 없습니다. 공유하려면 특정 리비전을 파일로 내보내 직접 전달하세요.</p>
    {error && <p className="notice danger" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="template-toolbar">
      <label className="template-search"><Icon name="search" size={14} /><input type="search" aria-label="템플릿 검색" placeholder="이름·설명 검색" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label className="product-download"><Icon name="cloud-upload" size={14} />파일 가져오기<input type="file" accept="application/json,.json" disabled={busy} onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
        void act(async () => {
          if (file.size > 64 * 1024 * 1024) throw new Error('템플릿 파일은 64 MiB 이하여야 합니다.');
          const response = await fetch(`/api/product/templates/import?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
          const data = await response.json(); if (!response.ok) throw new Error(data.error || '가져오지 못했습니다.');
          await load(); setSelectedId(data.template.id); setNotice('갤러리에 추가했습니다. 아래에서 설치 내용을 확인한 뒤 봇을 만드세요.');
        });
      }} /></label>
    </div>
    <div className="template-categories" role="group" aria-label="카테고리">
      <button type="button" aria-pressed={!category} onClick={() => setCategory('')}>전체</button>
      {templateCategories.map(item => <button type="button" key={item} aria-pressed={category === item} onClick={() => setCategory(item)}>{categoryLabels[item]}</button>)}
    </div>
    {!visible.length ? <p className="product-hint">조건에 맞는 템플릿이 없습니다.</p> : <ul className="template-cards">{visible.map(item => <li key={item.id}>
      <button type="button" className={item.id === selectedId ? 'selected' : ''} onClick={() => { setSelectedId(item.id); setRevision(item.currentRevision); setNotice(''); setError(''); }}>
        <BotAvatar profile={item.profile} title={item.title} size={36} />
        <span><strong>{item.title}</strong><small>{categoryLabels[item.category]} · {originLabels[item.origin]} · r{item.currentRevision}</small><small className="template-description">{item.description || '설명 없음'}</small>
          <small>메모리 {item.counts.memories} · 스킬 {item.counts.skills} · 루틴 {item.counts.routines} · 연결 {item.counts.connectors} · 참고 자료 {item.counts.references}</small></span>
      </button></li>)}</ul>}
    {selected && <article className="template-details" aria-label={`${selected.title} 상세`}>
      <header><BotAvatar profile={selected.profile} title={selected.title} size={36} /><div><h3>{selected.title}</h3><small>{originLabels[selected.origin]} · 현재 리비전 r{selected.currentRevision}{selected.sourceSessionId ? ` · 원본 봇 ${selected.sourceSessionId}` : ''}</small></div>
        <button type="button" aria-label="상세 닫기" onClick={() => setSelectedId('')}><Icon name="close" size={14} /></button></header>
      <p>{selected.description}</p>
      <label>리비전<select value={revision} onChange={event => setRevision(Number(event.target.value))}>{selected.revisions.map(item => <option key={item.revision} value={item.revision}>r{item.revision}{item.revision === selected.currentRevision ? ' (현재)' : ''} · {new Date(item.createdAt).toLocaleString('ko-KR')}{item.note ? ` · ${item.note}` : ''}</option>)}</select></label>
      <p className="product-hint">저장된 리비전은 바뀌지 않습니다. 다시 저장하면 새 리비전이 추가됩니다.</p>
      <div className="product-actions">
        {revisionInfo && revisionInfo.referenceCount > 0 && <label><input type="checkbox" checked={withReferences} onChange={event => setWithReferences(event.target.checked)} />참고 자료 {revisionInfo.referenceCount}개 ({formatBytes(revisionInfo.referenceBytes)}) 포함</label>}
        <a className="product-download" href={`/api/product/templates/${encodeURIComponent(selected.id)}/revisions/${revision}/export${withReferences ? '?references=1' : ''}`} download><Icon name="cloud-download" size={14} />r{revision} 파일로 내보내기</a>
        {selected.origin !== 'bundled' && <button type="button" disabled={busy} onClick={() => { if (window.confirm(`'${selected.title}' 템플릿과 모든 리비전을 갤러리에서 삭제할까요? 이미 만든 봇과 내보낸 파일은 그대로입니다.`)) void act(async () => { await api(`/api/product/templates/${encodeURIComponent(selected.id)}`, 'DELETE'); setSelectedId(''); await load(); setNotice('템플릿을 삭제했습니다.'); }); }}><Icon name="trash" size={14} />갤러리에서 삭제</button>}
      </div>
      <h4>설치 미리보기 (r{revision})</h4>
      {!preview ? <p className="product-hint">설치 내용을 확인하는 중…</p> : <>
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
  const connectors = useConnectorStatus();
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
    <section className="gk product-panel template-import-dialog" role="dialog" aria-modal="true" aria-label="템플릿 가져오기 확인">
      {!current ? <><p role="status">{notice}</p><button type="button" onClick={() => setNotice('')}>닫기</button></> : <>
        <h2>템플릿 가져오기 확인</h2>
        <p className="product-hint">다른 앱에서 연 파일 '{current.sourceName}'입니다. 아직 아무것도 설치되지 않았습니다. 출처를 신뢰할 때만 추가하세요.{staged.length > 1 ? ` 대기 중 ${staged.length - 1}개 더 있음.` : ''}</p>
        {error && <p className="notice danger" role="alert">{error}</p>}
        <header className="template-details-header"><BotAvatar profile={current.preview.profile} title={current.preview.title} size={36} /><div><h3>{current.preview.title}</h3><p>{current.preview.description}</p></div></header>
        <TemplatePreviewView preview={current.preview} connectors={connectors} />
        <div className="product-actions">
          <button type="button" disabled={busy} onClick={() => void act(async () => { await accept(); setNotice('갤러리에 추가했습니다. 템플릿 갤러리에서 확인하세요.'); })}>갤러리에 추가</button>
          <button type="button" disabled={busy || !current.preview.memoryCapacity.fits} onClick={() => void act(async () => {
            const template = await accept();
            const result = await api<CreateResult>(`/api/product/templates/${encodeURIComponent(template.id)}/revisions/${template.currentRevision}/create`, 'POST', { expected: { skills: current.preview.skills.map(skill => skill.installName) } });
            setNotice(`갤러리에 추가하고 '${result.bot.title}' 봇을 만들었습니다.`); onCreated?.(result.bot.id);
          })}><Icon name="robot" size={14} />추가하고 봇 만들기</button>
          <button type="button" disabled={busy} onClick={() => void act(async () => { await api(`/api/product/templates/staged/${current.id}`, 'DELETE'); await load(); })}><Icon name="close" size={14} />버리기</button>
        </div>
      </>}
    </section>
  </div>;
}
export default TemplateGallery;
