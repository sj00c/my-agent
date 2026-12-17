import { memo, useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, CircleAlert, Layers, LoaderCircle, Square, Terminal } from 'lucide-react';
import type { SessionStatus } from '../../shared/types';
import { artifactContentUrl } from '../../shared/artifacts';
import type { ToolActivity } from './session-state';
import type { Translate } from './shell-locale';
import { CabinetOpenButtons } from './CabinetPanel';
import { PageCard } from './PageView';
import { api } from './use-session';
import './cabinet.css';

interface Props {
  tool: ToolActivity;
  turnStatus?: SessionStatus;
  activeTurnId?: string;
  t: Translate;
  locale: string;
  /** When set, images the server saved from this tool's result are shown as thumbnails under the card. */
  sessionId?: string;
  onArtifact?: (path: string) => void;
  /** Inside a group the group shows all thumbnails once, below its collapsed row. */
  showImages?: boolean;
}

/** Internal lookup of deferred tool schemas: plumbing, not an action the user needs to see. */
export const hiddenTool = (tool: ToolActivity) => tool.name === 'ToolSearch';

/** Workspace paths the tool bridge saved from image results (marker written by server/tool-bridge.ts saveImages). */
function savedImages(tool: ToolActivity): string[] {
  if (!tool.output?.includes('[mybot-image: ')) return [];
  return [...tool.output.matchAll(/\[mybot-image: (screenshots\/[\w.-]+\.(?:png|jpg|webp|gif))\]/g)].map(match => match[1]!);
}

function state(tool: ToolActivity, turnStatus: SessionStatus | undefined, activeTurnId: string | undefined) {
  const running = tool.status === 'running' && turnStatus === 'running' && activeTurnId === tool.turnId;
  const interrupted = tool.status === 'running' && turnStatus === 'cancelled';
  const failed = tool.status === 'failed' || (tool.status === 'running' && turnStatus === 'failed');
  return { running, interrupted, failed };
}

function Thumbnails({ paths, sessionId, onArtifact, t }: { paths: string[]; sessionId: string; onArtifact?: (path: string) => void; t: Translate }) {
  if (!paths.length) return null;
  return <div className="inline-tool-images">
    {paths.map(path => <button key={path} type="button" className="artifact-image" onClick={() => onArtifact?.(path)} title={path}>
      <img src={artifactContentUrl(sessionId, path)} alt={t('도구 화면 캡처', 'Tool screenshot')} loading="lazy" />
    </button>)}
  </div>;
}

/** `path` is the tool JSON's absolute 서류함 path when it has one; `workFolderPath`/`workFolderError` report the copy into the first connected folder. */
interface Deliverable { fileId: string; name?: string; folder?: string; path?: string; workFolderPath?: string; workFolderError?: string }
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Deliverables a tool result filed in the 서류함: JSON from office_fill / hwp_report / deliver, or `deliverable:<uuid>` refs in text (kordoc patch_document). */
function deliverables(tool: ToolActivity): Deliverable[] {
  const output = tool.output;
  if (tool.status !== 'completed' || !output || !output.includes('deliverable')) return [];
  const found = new Map<string, Deliverable>();
  const add = (value: unknown, outer: Record<string, unknown> = {}) => {
    if (!value || typeof value !== 'object') return;
    const item = value as Record<string, unknown>;
    // The copy result sits on the filed file or, for `deliver`, beside it.
    const text = (key: string) => typeof item[key] === 'string' ? item[key] : typeof outer[key] === 'string' ? outer[key] : undefined;
    const ref = typeof item.ref === 'string' ? /^deliverable:([0-9a-f-]{36})$/i.exec(item.ref)?.[1] : undefined;
    const fileId = typeof item.fileId === 'string' ? item.fileId : ref;
    if (!fileId || !UUID.test(fileId)) return;
    found.set(fileId, { fileId, name: typeof item.name === 'string' ? item.name : undefined, folder: typeof item.folder === 'string' ? item.folder : undefined, path: typeof item.path === 'string' && ABSOLUTE.test(item.path) ? item.path : undefined, workFolderPath: text('workFolderPath'), workFolderError: text('workFolderError') });
  };
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    add(record.deliverable, record);
    if (Array.isArray(record.deliverables)) record.deliverables.forEach(item => add(item, record));
    if (typeof record.ref === 'string') add(record);
  };
  const candidates = [output.trim()];
  const start = output.indexOf('{'), end = output.lastIndexOf('}');
  if (start > 0 && end > start) candidates.push(output.slice(start, end + 1));
  for (const text of candidates) {
    try { walk(JSON.parse(text)); if (found.size) break; } catch { /* Not JSON; fall back to refs. */ }
  }
  for (const match of output.matchAll(/deliverable:([0-9a-f-]{36})/gi)) {
    const fileId = match[1]!;
    if (UUID.test(fileId) && !found.has(fileId)) found.set(fileId, { fileId });
  }
  return [...found.values()];
}

/** The page a completed `page_save` call saved (its JSON result carries `pageId` and `version`). */
function savedPage(tool: ToolActivity): { pageId: string; version: number } | undefined {
  if (tool.name !== 'page_save' || tool.status !== 'completed' || !tool.output) return undefined;
  try {
    const result = JSON.parse(tool.output) as { pageId?: unknown; version?: unknown };
    return typeof result.pageId === 'string' && UUID.test(result.pageId) && typeof result.version === 'number' ? { pageId: result.pageId, version: result.version } : undefined;
  } catch { return undefined; }
}

function DeliverableCard({ fileId, name: given, folder: givenFolder, path: givenPath, workFolderPath, workFolderError, t }: Deliverable & { t: Translate }) {
  const [located, setLocated] = useState<{ name?: string; path?: string }>({});
  useEffect(() => {
    if (given && givenPath) return;
    let alive = true;
    void api<{ path?: string }>(`/api/cabinet/files/${fileId}/location`).then(result => { if (alive) setLocated({ name: result.path?.split(/[\\/]/).pop(), path: result.path }); }).catch(() => undefined);
    return () => { alive = false; };
  }, [fileId, given, givenPath]);
  const name = given ?? located.name;
  const where = givenPath ?? located.path ?? givenFolder;
  return <div className="deliverable-card">
    <strong>{name ?? t('결과물', 'Deliverable')}</strong>
    {where && <small>{t('서류함', 'Cabinet')} · {where}</small>}
    {workFolderPath && <small>{t('연결된 폴더 사본', 'Connected folder copy')} · {workFolderPath}</small>}
    {workFolderError && <small>{t('연결된 폴더 사본을 만들지 못함', 'Could not copy to the connected folder')} · {workFolderError}</small>}
    <CabinetOpenButtons fileId={fileId} name={name} withFolder />
  </div>;
}

/** Results can be megabytes: what is extracted from one is computed once per result, not per render. */
const InlineTool = memo(function InlineTool({ tool, turnStatus, activeTurnId, t, locale, sessionId, onArtifact, showImages = true }: Props) {
  const { running, interrupted, failed } = state(tool, turnStatus, activeTurnId);
  const filed = useMemo(() => deliverables(tool), [tool.status, tool.output]);
  const page = useMemo(() => savedPage(tool), [tool.name, tool.status, tool.output]);
  const images = useMemo(() => [...new Set(savedImages(tool))], [tool.output]);
  const label = running ? t('실행 중', 'Running') : interrupted ? t('중단됨', 'Stopped') : failed ? t('안 됨', 'Did not work') : tool.status === 'completed' ? t('완료', 'Completed') : t('완료 보고 없음', 'No completion report');
  return <>
  <details className={`inline-tool ${running ? 'running' : interrupted ? 'cancelled' : failed ? 'failed' : tool.status === 'completed' ? 'completed' : 'idle'}`}>
    <summary>
      <span className="tool-status" aria-hidden="true">{running ? <LoaderCircle size={15} className="spin" /> : interrupted ? <Square size={13} /> : failed ? <CircleAlert size={15} /> : tool.status === 'completed' ? <Check size={15} /> : <Terminal size={15} />}</span>
      <span className="tool-name">{tool.name}</span>
      <span className="tool-label">{label}</span>
      <ChevronDown size={14} className="disclosure-icon" />
    </summary>
    <div className="tool-detail">
      {tool.input !== undefined && <><h4>{t('입력', 'Input')}</h4><pre>{tool.input || t('(비어 있음)', '(empty)')}</pre></>}
      {tool.output !== undefined && <><h4>{t('결과', 'Result')}</h4><pre>{tool.output || t('(출력 없음)', '(no output)')}</pre></>}
      {tool.input === undefined && tool.output === undefined && <p>{t('SDK에서 상세 내용을 제공하지 않았습니다.', 'The SDK did not provide details.')}</p>}
      <time dateTime={tool.at}>{new Date(tool.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
    </div>
  </details>
  {page ? <PageCard pageId={page.pageId} version={page.version} t={t} locale={locale} /> : filed.map(item => <DeliverableCard key={item.fileId} {...item} t={t} />)}
  {showImages && sessionId && <Thumbnails paths={images} sessionId={sessionId} onArtifact={onArtifact} t={t} />}
  </>;
});
export default InlineTool;

/**
 * Consecutive tool calls between two messages collapse into one row (Grok Bot / Claude "steps" style): while running it
 * names the current step, afterwards it reads "n단계 진행". Opening it lists every call. A step that did not work is
 * shown only inside, without alarm colours, because the bot usually recovers on its own.
 */
interface GroupProps {
  tools: ToolActivity[]; turnStatuses: Record<string, SessionStatus>; activeTurnId?: string;
  t: Translate; locale: string; sessionId?: string; onArtifact?: (path: string) => void;
}
/** The transcript rebuilds its groups' arrays on each event; a group only re-renders when its own tools or their turns' statuses change. */
const sameGroup = (a: GroupProps, b: GroupProps) => a.activeTurnId === b.activeTurnId && a.t === b.t && a.locale === b.locale && a.sessionId === b.sessionId && a.onArtifact === b.onArtifact
  && a.tools.length === b.tools.length && a.tools.every((tool, index) => tool === b.tools[index] && a.turnStatuses[tool.turnId] === b.turnStatuses[tool.turnId]);
export const ToolGroup = memo(function ToolGroup({ tools, turnStatuses, activeTurnId, t, locale, sessionId, onArtifact }: GroupProps) {
  const states = tools.map(tool => state(tool, turnStatuses[tool.turnId], activeTurnId));
  const current = tools.findLast((_, index) => states[index]!.running);
  const unfinished = states.filter(item => item.failed || item.interrupted).length;
  const names = [...new Set(tools.map(tool => tool.name))];
  const trail = names.length > 3 ? t(`${names.slice(0, 3).join(', ')} 외 ${names.length - 3}개`, `${names.slice(0, 3).join(', ')} +${names.length - 3}`) : names.join(', ');
  const images = useMemo(() => sessionId ? [...new Set(tools.flatMap(savedImages))] : [], [tools, sessionId]);
  return <>
    <details className={`inline-tool tool-group ${current ? 'running' : 'completed'}`}>
      <summary>
        <span className="tool-status" aria-hidden="true">{current ? <LoaderCircle size={15} className="spin" /> : <Layers size={14} />}</span>
        <span className="tool-name">{current ? t(`${current.name} 실행 중`, `Running ${current.name}`) : t(`${tools.length}단계 진행`, `${tools.length} steps`)}</span>
        <span className="tool-label">{current ? t(`${tools.length}단계째`, `step ${tools.length}`) : unfinished ? t(`${trail} · ${unfinished}개는 다른 방법으로 진행`, `${trail} · ${unfinished} retried another way`) : trail}</span>
        <ChevronDown size={14} className="disclosure-icon" />
      </summary>
      <div className="tool-group-list">
        {tools.map(tool => <InlineTool key={tool.key} tool={tool} turnStatus={turnStatuses[tool.turnId]} activeTurnId={activeTurnId} t={t} locale={locale} sessionId={sessionId} onArtifact={onArtifact} showImages={false} />)}
      </div>
    </details>
    {sessionId && <Thumbnails paths={images} sessionId={sessionId} onArtifact={onArtifact} t={t} />}
  </>;
}, sameGroup);
