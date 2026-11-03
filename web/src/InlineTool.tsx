import { Check, ChevronDown, CircleAlert, Layers, LoaderCircle, Square, Terminal } from 'lucide-react';
import type { SessionStatus } from '../../shared/types';
import { artifactContentUrl } from '../../shared/artifacts';
import type { ToolActivity } from './session-state';
import type { Translate } from './shell-locale';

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
  return [...(tool.output ?? '').matchAll(/\[mybot-image: (screenshots\/[\w.-]+\.(?:png|jpg|webp|gif))\]/g)].map(match => match[1]!);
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

export default function InlineTool({ tool, turnStatus, activeTurnId, t, locale, sessionId, onArtifact, showImages = true }: Props) {
  const { running, interrupted, failed } = state(tool, turnStatus, activeTurnId);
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
  {showImages && sessionId && <Thumbnails paths={[...new Set(savedImages(tool))]} sessionId={sessionId} onArtifact={onArtifact} t={t} />}
  </>;
}

/**
 * Consecutive tool calls between two messages collapse into one row (Grok Bot / Claude "steps" style): while running it
 * names the current step, afterwards it reads "n단계 진행". Opening it lists every call. A step that did not work is
 * shown only inside, without alarm colours, because the bot usually recovers on its own.
 */
export function ToolGroup({ tools, turnStatuses, activeTurnId, t, locale, sessionId, onArtifact }: {
  tools: ToolActivity[]; turnStatuses: Record<string, SessionStatus>; activeTurnId?: string;
  t: Translate; locale: string; sessionId?: string; onArtifact?: (path: string) => void;
}) {
  const states = tools.map(tool => state(tool, turnStatuses[tool.turnId], activeTurnId));
  const current = tools.findLast((_, index) => states[index]!.running);
  const unfinished = states.filter(item => item.failed || item.interrupted).length;
  const names = [...new Set(tools.map(tool => tool.name))];
  const trail = names.length > 3 ? t(`${names.slice(0, 3).join(', ')} 외 ${names.length - 3}개`, `${names.slice(0, 3).join(', ')} +${names.length - 3}`) : names.join(', ');
  const images = sessionId ? [...new Set(tools.flatMap(savedImages))] : [];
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
}
