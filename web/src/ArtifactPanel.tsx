import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Braces, ChevronLeft, ChevronRight, Download, FilePenLine, FileCode2, LoaderCircle, Maximize2, Minimize2, RefreshCw, Save, Search, X } from 'lucide-react';
import { Icon } from './Icon';
import type * as Pdfjs from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { WorkspaceFile } from '../../shared/types';
import { artifactContentUrl, artifactDownloadUrl, type ArtifactListing, type ArtifactPreview } from '../../shared/artifacts';
import { FindBar, FindEditor, findInText, useDomFind } from './ArtifactFind';
import { JsonTree, SheetGrid, VisualFrame } from './ArtifactViews';
import { CodeBlock, languageForPath } from './CodeBlock';
import MessageMarkdown from './MessageMarkdown';
import { useEscapeLayer } from './escapeStack';
import './artifact-panel.css';

/** pdf.js is large and only needed once a PDF preview opens, so it stays out of the startup bundle. */
let pdfjs: Promise<typeof Pdfjs> | undefined;
const loadPdfjs = () => pdfjs ??= import('pdfjs-dist').then(module => { module.GlobalWorkerOptions.workerSrc = pdfWorkerUrl; return module; });

async function jsonResponse<T>(response: Response): Promise<T> {
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `요청 실패 (${response.status})`);
  return body as T;
}

export function ArtifactCard({ sessionId, file, onOpen }: { sessionId: string; file: WorkspaceFile; onOpen: (path: string) => void }) {
  return <li className="artifact-card"><button className="artifact-open" onClick={() => onOpen(file.path)}><Icon name="file" size={18} /><span><strong>{file.path}</strong><small>{new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 1 }).format(file.size / 1024)} KB · {new Date(file.modifiedAt).toLocaleString('ko-KR')}</small></span></button><a className="icon-button small" href={artifactDownloadUrl(sessionId, file.path)} download title="원본 다운로드" aria-label={`${file.path} 다운로드`}><Icon name="cloud-download" size={16} /></a></li>;
}

export function ArtifactBrowser({ sessionId, onOpen }: { sessionId: string; onOpen: (path: string) => void }) {
  const [listing, setListing] = useState<ArtifactListing | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let disposed = false;
    let pending = false;
    const controller = new AbortController();
    setListing(null);
    const load = async () => {
      if (pending) return;
      pending = true; setLoading(true);
      try {
        const data = await jsonResponse<ArtifactListing>(await fetch(`/api/artifacts/${encodeURIComponent(sessionId)}`, { signal: controller.signal }));
        if (!disposed) { setListing(data); setError(''); }
      } catch (failure) { if (!disposed) setError(failure instanceof Error ? failure.message : '파일 목록을 불러올 수 없습니다.'); }
      finally { pending = false; if (!disposed) setLoading(false); }
    };
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 4000);
    return () => { disposed = true; controller.abort(); window.clearInterval(timer); };
  }, [sessionId, refresh]);
  return <div className="artifact-browser"><div className="panel-section-heading"><h3><Icon name="folder" size={15} /> 작업 파일</h3><button className="icon-button small" onClick={() => setRefresh(value => value + 1)} disabled={loading} aria-label="파일 목록 새로고침"><Icon name={loading ? 'loading' : 'refresh'} size={15} /></button></div>{error && <p className="notice danger" role="alert">{error}</p>}{listing?.busy && <p className="panel-hint">실행 중 · 읽기 전용 목록을 4초마다 갱신합니다. 다운로드와 저장은 작업 완료 후 가능합니다.</p>}<ul className="artifact-file-list">{listing?.files.map(file => <ArtifactCard key={file.path} sessionId={sessionId} file={file} onOpen={onOpen} />)}</ul>{listing?.files.length === 0 && <p className="panel-hint">아직 작업 파일이 없습니다.</p>}{!listing && loading && <p role="status"><Icon name="loading" size={16} /> 파일 목록 불러오는 중</p>}<p className="file-footnote">{listing?.consistency || '파일은 대화의 작업 공간 안에서만 읽습니다.'}</p></div>;
}

function PdfPreview({ url }: { url: string }) {
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [rendering, setRendering] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    setDocument(null); setPage(1); setError('');
    let disposed = false;
    let task: PDFDocumentLoadingTask | undefined;
    void loadPdfjs().then(({ getDocument }) => {
      if (disposed) return;
      task = getDocument({ url, disableFontFace: true, useSystemFonts: true, maxImageSize: 16 * 1024 * 1024, stopAtErrors: true });
      return task.promise.then(pdf => { if (!disposed) setDocument(pdf); });
    }).catch(failure => { if (!disposed) setError(failure instanceof Error ? failure.message : 'PDF를 열 수 없습니다.'); });
    return () => { disposed = true; void task?.destroy(); };
  }, [url]);
  useEffect(() => {
    if (!document || !canvas.current) return;
    let disposed = false;
    let render: RenderTask | undefined;
    setRendering(true); setError('');
    void document.getPage(page).then(pdfPage => {
      if (disposed || !canvas.current) return;
      const base = pdfPage.getViewport({ scale: 1 });
      const scale = Math.min(1.5, 1600 / base.width, Math.sqrt(4_000_000 / (base.width * base.height)));
      const viewport = pdfPage.getViewport({ scale });
      const target = canvas.current;
      target.width = Math.max(1, Math.floor(viewport.width)); target.height = Math.max(1, Math.floor(viewport.height));
      render = pdfPage.render({ canvas: target, viewport });
      return render.promise;
    }).catch(failure => { if (!disposed) setError(failure instanceof Error ? failure.message : 'PDF 페이지를 표시할 수 없습니다.'); }).finally(() => { if (!disposed) setRendering(false); });
    return () => { disposed = true; render?.cancel(); };
  }, [document, page]);
  return <div className="artifact-pdf">{error && <p className="notice danger" role="alert">{error}</p>}{!document && !error && <p role="status">PDF 불러오는 중…</p>}{document && <><div className="artifact-pdf-controls"><button className="icon-button" disabled={page <= 1 || rendering} onClick={() => setPage(value => value - 1)} aria-label="이전 페이지"><ChevronLeft size={16} /></button><span>{page} / {document.numPages}</span><button className="icon-button" disabled={page >= document.numPages || rendering} onClick={() => setPage(value => value + 1)} aria-label="다음 페이지"><ChevronRight size={16} /></button>{rendering && <LoaderCircle size={16} className="spin" />}</div><canvas ref={canvas} aria-label={`PDF ${page}페이지`} /></>}</div>;
}

/** Kinds whose rendered text can be searched outside edit mode. */
const findableKinds: Record<string, true> = { text: true, code: true, markdown: true, json: true, csv: true, document: true, spreadsheet: true };

/** `leaveGuard` lets the owner ask before replacing this artifact; it returns false when the user keeps the draft. */
export default function ArtifactPanel({ sessionId, path, onClose, leaveGuard }: { sessionId: string; path: string; onClose: () => void; leaveGuard?: { current: (() => boolean) | null } }) {
  const [preview, setPreview] = useState<ArtifactPreview | null>(null);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [editorMatch, setEditorMatch] = useState(0);
  const [jsonView, setJsonView] = useState<'tree' | 'source'>('tree');
  const body = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const dirty = preview !== null && draft !== (preview.text ?? '');
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(''); setPreview(null); setEditing(false); setSaved(false);
    void fetch(`/api/artifacts/${encodeURIComponent(sessionId)}/preview?path=${encodeURIComponent(path)}`, { signal: controller.signal }).then(jsonResponse<ArtifactPreview>).then(data => { if (!controller.signal.aborted) { setPreview(data); setDraft(data.text ?? ''); } }).catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '미리보기를 불러올 수 없습니다.'); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [sessionId, path, refresh]);
  useEffect(() => {
    if (!dirty) return;
    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [dirty]);
  useEffect(() => {
    if (!leaveGuard) return;
    leaveGuard.current = () => saving ? window.confirm('저장 중입니다. 결과를 확인하지 않고 다른 파일을 열까요?')
      : !dirty || window.confirm('저장하지 않은 편집 내용을 버리고 다른 파일을 열까요?');
    return () => { leaveGuard.current = null; };
  }, [leaveGuard, dirty, saving]);
  const save = async () => {
    if (!preview || saving) return;
    setSaving(true); setError(''); setSaved(false);
    try {
      const result = await jsonResponse<{ version: string; size: number; modifiedAt: string }>(await fetch(`/api/artifacts/${encodeURIComponent(sessionId)}/text?path=${encodeURIComponent(path)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': preview.version }, body: JSON.stringify({ text: draft }) }));
      setPreview({ ...preview, ...result, text: draft }); setSaved(true);
      const updated = await jsonResponse<ArtifactPreview>(await fetch(`/api/artifacts/${encodeURIComponent(sessionId)}/preview?path=${encodeURIComponent(path)}`));
      setPreview(updated); setDraft(updated.text ?? ''); setEditing(false);
    } catch (failure) { setError(failure instanceof Error ? failure.message : '저장할 수 없습니다. 편집 내용은 유지됩니다.'); }
    finally { setSaving(false); }
  };
  const parsedJson = useMemo(() => {
    if (preview?.kind !== 'json' || preview.text === undefined) return null;
    try { const value: unknown = JSON.parse(preview.text); return { value, formatted: JSON.stringify(value, null, 2) }; } catch { return null; }
  }, [preview]);
  const deferredDraft = useDeferredValue(draft);
  const draftJson = useMemo(() => {
    if (!editing || preview?.kind !== 'json') return null;
    try { return { value: JSON.parse(deferredDraft) as unknown }; } catch (failure) { return { error: failure instanceof Error ? failure.message : 'JSON 구문 오류' }; }
  }, [editing, preview?.kind, deferredDraft]);
  const findable = !loading && !!preview && (editing || !!findableKinds[preview.kind]);
  const editorMatches = useMemo(() => findOpen && editing ? findInText(draft, query) : [], [findOpen, editing, draft, query]);
  const domFind = useDomFind(body, query, findOpen && findable && !editing);
  const editorCurrent = Math.min(editorMatch, Math.max(0, editorMatches.length - 1));
  const find = editing ? { count: editorMatches.length, current: editorCurrent, step: (delta: number) => setEditorMatch(editorMatches.length ? (editorCurrent + delta + editorMatches.length) % editorMatches.length : 0) } : domFind;
  const openFind = () => {
    setFindOpen(true);
    window.requestAnimationFrame(() => { findInput.current?.focus(); findInput.current?.select(); });
  };
  const close = () => { if (!dirty || window.confirm('저장하지 않은 편집 내용을 버리고 닫을까요?')) onClose(); };
  // Opened in this order, the stack closes them find -> enlarged view -> panel.
  useEscapeLayer(true, close, 'artifact');
  useEscapeLayer(expanded, () => setExpanded(false), 'artifact');
  useEscapeLayer(findOpen && findable, () => setFindOpen(false), 'artifact');
  const content = preview ? artifactContentUrl(sessionId, path, preview.version) : '';
  const editor = <FindEditor value={draft} onChange={value => { setDraft(value); setSaved(false); }} disabled={saving} matches={editorMatches} length={query.length} current={editorCurrent} />;
  return <section className={`artifact-panel${expanded ? ' is-expanded' : ''}`} role="dialog" aria-label={`${path} 미리보기`}
    onKeyDown={event => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f' && findable) { event.preventDefault(); event.stopPropagation(); openFind(); }
    }}>
    <header className="artifact-heading"><h2 title={path}>{path}</h2><span className="artifact-heading-actions">
      <button className="icon-button" aria-pressed={expanded} aria-label={expanded ? '기본 크기로 보기 (Esc)' : '크게 보기'} title={expanded ? '기본 크기로 보기 (Esc)' : '크게 보기'} onClick={() => setExpanded(value => !value)}>{expanded ? <Minimize2 size={17} /> : <Maximize2 size={17} />}</button>
      <button className="icon-button" disabled={saving} aria-label="미리보기 닫기" onClick={close}><X size={18} /></button>
    </span></header>
    <div className="artifact-toolbar">
      <button className="text-button" disabled={loading || saving} onClick={() => { if (!dirty || window.confirm('편집 내용을 버리고 최신 파일을 불러올까요? 충돌한 편집 내용은 먼저 복사해 두세요.')) setRefresh(value => value + 1); }}><RefreshCw size={14} />새로고침</button>
      <a className="text-button" href={artifactDownloadUrl(sessionId, path)} download><Download size={14} />원본 다운로드</a>
      {preview?.editable && <button className="text-button" disabled={preview.busy || saving} onClick={() => setEditing(value => !value)}><FilePenLine size={14} />{editing ? '미리보기' : '편집'}</button>}
      {editing && <button className="text-button" disabled={!dirty || saving || preview?.busy} onClick={() => void save()}><Save size={14} />{saving ? '저장 중…' : '저장'}</button>}
      {parsedJson && !editing && <span className="artifact-segmented" role="group" aria-label="JSON 보기 방식">
        <button className="text-button" aria-pressed={jsonView === 'tree'} onClick={() => setJsonView('tree')}><Braces size={14} />트리</button>
        <button className="text-button" aria-pressed={jsonView === 'source'} onClick={() => setJsonView('source')}><FileCode2 size={14} />소스</button>
      </span>}
      {findable && <button className="text-button" aria-pressed={findOpen} onClick={openFind} title="⌘F / Ctrl+F"><Search size={14} />찾기</button>}
    </div>
    {findOpen && findable && <FindBar query={query} onQuery={value => { setQuery(value); setEditorMatch(0); }} count={find.count} current={find.current} onStep={find.step} onClose={() => setFindOpen(false)} inputRef={findInput}
      hint={editing ? '편집 중인 원본 텍스트에서 찾습니다.' : preview?.kind === 'json' && jsonView === 'tree' && parsedJson ? '트리에서는 펼친 항목만 검색합니다. 전체 검색은 소스 보기에서 하세요.' : undefined} />}
    {error && <div className="notice danger" role="alert">{error}</div>}{saved && <p className="panel-hint" role="status">파일을 저장했습니다.</p>}{preview?.busy && <p className="panel-hint">실행 중에는 읽기 전용입니다. 완료 후 새로고침하면 편집할 수 있습니다. 미리보기는 최종 결과가 아닐 수 있습니다.</p>}{preview?.message && <p className="panel-hint">{preview.message}</p>}
    <div className="artifact-body" ref={body}>
      {loading ? <p role="status"><LoaderCircle className="spin" size={18} /> 미리보기 불러오는 중</p>
        : editing ? (preview?.kind === 'json' ? <div className="artifact-json-split"><div className="artifact-editor-label">{editor}</div><div className="artifact-json-live" aria-label="편집 중인 JSON 트리">{draftJson && 'value' in draftJson ? <JsonTree value={draftJson.value} /> : <p className="notice danger">JSON 구문 오류: {draftJson?.error}</p>}</div></div> : <div className="artifact-editor-label">{editor}</div>)
        : preview && <>
          {preview.kind === 'image' && <img className="artifact-image" src={content} alt={path} />}
          {preview.kind === 'pdf' && <PdfPreview url={content} />}
          {(preview.kind === 'html' || preview.kind === 'svg') && <><p className="panel-hint">격리된 정적 미리보기: 스크립트·외부 리소스·양식은 실행되지 않습니다. 스크립트로 움직이는 차트·도표는 파일 이름을 <code>*.visual.html</code>로 저장하면 인터랙티브 시각 문서로 열립니다.</p><iframe className="artifact-frame" title={path} src={content} sandbox="" referrerPolicy="no-referrer" /></>}
          {preview.kind === 'visual' && <><p className="panel-hint">인터랙티브 시각 문서(<code>*.visual.html</code>): 스크립트는 앱과 분리된 샌드박스에서만 실행되며 네트워크·파일·앱 데이터에 접근할 수 없습니다. 이미지·글꼴은 data:/blob: 형식만 쓸 수 있고, 앱과는 크기·테마 정보만 주고받습니다. 원본 HTML은 ‘편집’에서 볼 수 있습니다.</p><VisualFrame sessionId={sessionId} path={path} version={preview.version} /></>}
          {preview.kind === 'markdown' && <MessageMarkdown className="artifact-markdown" text={preview.text ?? ''} sessionId={sessionId} />}
          {preview.sheets ? <SheetGrid sheets={preview.sheets} />
            : preview.kind === 'json' ? (parsedJson ? (jsonView === 'tree' ? <JsonTree value={parsedJson.value} /> : <CodeBlock code={parsedJson.formatted} language="json" />) : <CodeBlock code={preview.text ?? ''} language="json" />)
              : preview.kind === 'code' ? <CodeBlock code={preview.text ?? ''} language={languageForPath(path)} />
                : (preview.kind === 'text' || preview.kind === 'document') && <pre className="artifact-text"><code>{preview.text}</code></pre>}
        </>}
    </div>
    {dirty && <p className="artifact-unsaved">저장하지 않은 변경 사항이 있습니다. 저장 버튼으로 명시적으로 저장하세요.</p>}
  </section>;
}
