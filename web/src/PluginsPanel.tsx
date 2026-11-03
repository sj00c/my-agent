import { useCallback, useEffect, useState } from 'react';
import type { PluginPackage, PluginPreview, PluginPreviewItem, PluginRemovalPreview, PluginSource } from '../../shared/plugins';
import { pluginManifestFile } from '../../shared/plugins';
import { api } from './use-session';
import './connectors.css';

const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const actionLabels: Record<PluginPreviewItem['action'], string> = { create: '추가', update: '변경', unchanged: '변경 없음', remove: '삭제' };
const sourceText = (source: PluginSource) => source.type === 'git' ? `${source.url} @ ${source.ref}` : source.path;

function PreviewView({ preview, busy, onApply, onCancel }: { preview: PluginPreview; busy: boolean; onApply(consent: boolean): void; onCancel(): void }) {
  const [consent, setConsent] = useState(false);
  const changes = preview.items.filter(item => item.action !== 'unchanged').length;
  return <article className="connector-card">
    <div className="connector-title"><h3>{preview.name} {preview.version}</h3><span>{preview.packageId ? '업데이트 미리보기' : '설치 미리보기'}</span></div>
    {preview.description && <p>{preview.description}</p>}
    <p className="connector-address">소스: {sourceText(preview.source)}<br />리비전: {preview.previousRevision && preview.previousRevision !== preview.revision ? `${preview.previousRevision} → ` : ''}{preview.revision}</p>
    <table className="connector-import"><thead><tr><th>종류</th><th>이름</th><th>변경</th><th>내용</th></tr></thead><tbody>
      {preview.items.map(item => <tr key={`${item.kind}-${item.key}`}><td>{item.kind === 'connector' ? '커넥터' : '스킬'}</td><td>{item.name}</td><td>{actionLabels[item.action]}</td><td>{item.detail}{item.conflict && <strong role="alert"> — {item.conflict}</strong>}</td></tr>)}
    </tbody></table>
    {preview.blocked.length > 0 && <p className="connector-error" role="alert">충돌 때문에 설치할 수 없습니다. 기존 항목은 패키지가 덮어쓰거나 삭제하지 않습니다.</p>}
    {preview.containerConnectors > 0 && <label className="connector-check"><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />이 패키지의 컨테이너 이미지 {preview.containerConnectors}개를 신뢰하며 격리 컨테이너 실행을 승인합니다.</label>}
    <small>커넥터는 계정 인증 없이 설치됩니다. 설치 후 "설치됨" 탭에서 계정을 연결하세요. 미리보기는 {new Date(preview.expiresAt).toLocaleTimeString()}까지 유효합니다.</small>
    <div className="connector-actions">
      <button disabled={busy || preview.blocked.length > 0 || (preview.containerConnectors > 0 && !consent) || (Boolean(preview.packageId) && changes === 0 && preview.previousRevision === preview.revision)} onClick={() => onApply(consent)}>{preview.packageId ? '업데이트 적용' : '설치'}</button>
      <button disabled={busy} onClick={onCancel}>취소</button>
    </div>
  </article>;
}

export function PluginsPanel({ onChanged }: { onChanged(): void }) {
  const [packages, setPackages] = useState<PluginPackage[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<PluginSource['type']>('git');
  const [location, setLocation] = useState('');
  const [ref, setRef] = useState('');
  const [preview, setPreview] = useState<PluginPreview | null>(null);
  const [removal, setRemoval] = useState<{ item: PluginPackage; owned: PluginRemovalPreview } | null>(null);
  const [updateRefs, setUpdateRefs] = useState<Record<string, string>>({});
  const load = useCallback(async () => setPackages((await api<{ packages: PluginPackage[] }>('/api/plugins')).packages), []);
  useEffect(() => { void load().catch(reason => setError(reason instanceof Error ? reason.message : '불러오지 못했습니다.')); }, [load]);
  async function act(action: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await action(); await load(); } catch (reason) { setError(reason instanceof Error ? reason.message : '작업에 실패했습니다.'); }
    finally { setBusy(false); }
  }
  return <div>
    <p className="connector-help">플러그인 패키지는 커넥터와 스킬 묶음입니다. 저장소 루트의 <code>{pluginManifestFile}</code>에 name, version, connectors[], skills[]를 적습니다. 설치·업데이트 전에 내용을 미리 보여 주며, 제거하면 이 패키지가 만든 항목만 삭제합니다. 원격 저장소는 기존 git 자격 증명(credential helper, SSH 키)으로 가져오며 패키지 코드나 훅은 실행하지 않습니다.</p>
    <details><summary>매니페스트 예시</summary><pre className="connector-json">{JSON.stringify({
      name: 'team-kit', version: '1.0.0', description: '팀 공용 연결과 스킬',
      connectors: [
        { key: 'tracker', catalogId: 'linear', recipeId: 'oauth', instructions: '기본 팀은 Platform을 사용' },
        { key: 'internal', name: 'Internal API', transport: 'http', url: 'https://mcp.example.com/mcp', auth: 'headers' },
      ],
      skills: [{ name: 'triage', path: 'skills/triage/SKILL.md', approvalBoundaries: '이슈 상태 변경 전 확인' }, { name: 'standup', instructions: '어제 한 일을 요약하세요.' }],
    }, null, 2)}</pre><small>connectors 항목은 카탈로그 ID(catalogId·recipeId) 또는 transport·url·auth(컨테이너는 image·command)로 정의합니다. 자격 증명은 넣지 않으며 설치 후 계정을 연결합니다. 스킬은 path(패키지 안 UTF-8 파일, 심볼릭 링크 불가, YAML 머리말은 제거) 또는 instructions 중 하나를 씁니다.</small></details>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {preview ? <PreviewView preview={preview} busy={busy} onCancel={() => setPreview(null)} onApply={consent => void act(async () => { await api('/api/plugins/apply', json({ previewId: preview.previewId, containerConsent: consent })); setPreview(null); onChanged(); })} /> : <details className="connector-card" open={!packages.length}><summary>패키지 설치</summary>
      <form onSubmit={event => { event.preventDefault(); void act(async () => {
        const source = kind === 'git' ? { type: 'git', url: location.trim(), ref: ref.trim() || undefined } : { type: 'local', path: location.trim() };
        setPreview(await api<PluginPreview>('/api/plugins/preview', json({ source })));
      }); }}>
        <label>소스<select value={kind} onChange={event => setKind(event.target.value as PluginSource['type'])}><option value="git">Git 저장소</option><option value="local">로컬 폴더</option></select></label>
        <label>{kind === 'git' ? '저장소 URL (https://, ssh:// 또는 git@host:path)' : '폴더 절대 경로'}<input required value={location} onChange={event => setLocation(event.target.value)} placeholder={kind === 'git' ? 'https://github.com/org/my-bot-kit.git' : '/Users/me/my-bot-kit'} /></label>
        {kind === 'git' && <label>브랜치·태그·커밋 (비우면 기본 브랜치)<input value={ref} onChange={event => setRef(event.target.value)} placeholder="main 또는 v1.2.0" /></label>}
        <button disabled={busy} type="submit">{busy ? '가져오는 중…' : '미리보기'}</button>
      </form>
    </details>}
    {removal && <article className="connector-card" role="alertdialog" aria-label="패키지 제거 확인">
      <h3>{removal.item.name} 제거</h3>
      <p>다음 패키지 소유 항목만 삭제됩니다. 커넥터의 저장된 자격 증명도 함께 삭제됩니다.</p>
      <ul>{removal.owned.connectors.map(item => <li key={item.id}>커넥터: {item.name}</li>)}{removal.owned.skills.map(name => <li key={name}>스킬: /{name}</li>)}{!removal.owned.connectors.length && !removal.owned.skills.length && <li>남은 항목 없음</li>}</ul>
      <div className="connector-actions"><button disabled={busy} onClick={() => void act(async () => { await api(`/api/plugins/${removal.item.id}`, { method: 'DELETE' }); setRemoval(null); onChanged(); })}>제거</button><button disabled={busy} onClick={() => setRemoval(null)}>취소</button></div>
    </article>}
    {!packages.length && <p>설치된 패키지가 없습니다.</p>}
    {packages.map(item => <article key={item.id} className="connector-card">
      <div className="connector-title"><h3>{item.name} {item.version}</h3><span>{item.source.type === 'git' ? 'Git' : '로컬'}</span></div>
      {item.description && <p>{item.description}</p>}
      <p className="connector-address">소스: {sourceText(item.source)}<br />리비전: {item.revision === 'incomplete' ? '설치가 중간에 실패함 — 업데이트하거나 제거하세요' : item.revision}</p>
      <small>커넥터 {item.connectors.length}개: {item.connectors.map(connector => connector.name).join(', ') || '없음'} · 스킬 {item.skills.length}개: {item.skills.map(name => `/${name}`).join(', ') || '없음'} · 업데이트 {new Date(item.updatedAt).toLocaleString()}</small>
      <div className="connector-actions">
        {item.source.type === 'git' && <label>업데이트할 ref<input value={updateRefs[item.id] ?? item.source.ref} onChange={event => setUpdateRefs({ ...updateRefs, [item.id]: event.target.value })} /></label>}
        <button disabled={busy} onClick={() => void act(async () => setPreview(await api<PluginPreview>(`/api/plugins/${item.id}/preview-update`, json(item.source.type === 'git' ? { ref: updateRefs[item.id] ?? item.source.ref } : {}))))}>업데이트 확인</button>
        <button disabled={busy} onClick={() => void act(async () => setRemoval({ item, owned: await api<PluginRemovalPreview>(`/api/plugins/${item.id}/removal`) }))}>제거…</button>
      </div>
    </article>)}
  </div>;
}
