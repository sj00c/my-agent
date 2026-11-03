import { useEffect, useState } from 'react';
import { Code2, Network } from 'lucide-react';
import type { Mermaid } from 'mermaid';
import type { VisualTheme } from '../../shared/artifacts';
import { CodeBlock, CopyButton, korean } from './CodeBlock';
import { useColorTheme } from './color-theme';
import type { Translate } from './shell-locale';

/** Diagram sources above this size are shown as code instead of being laid out. */
const sourceLimit = 20_000;
let loader: Promise<Mermaid> | undefined;
let configuredTheme: VisualTheme | undefined;
let sequence = 0;

/**
 * Renders under `securityLevel: 'strict'` (sanitized labels, no click bindings) and then
 * displays the SVG only as an <img>, where scripts and external loads can never run.
 */
async function renderMermaid(source: string, theme: VisualTheme): Promise<{ url: string; width?: number; height?: number }> {
  // Dynamic import: mermaid is several MB and only loads once a diagram is present.
  loader ??= import('mermaid').then(module => module.default);
  const mermaid = await loader;
  if (configuredTheme !== theme) {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: theme === 'dark' ? 'dark' : 'neutral', htmlLabels: false, maxTextSize: sourceLimit, maxEdges: 500, suppressErrorRendering: true, fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' });
    configuredTheme = theme;
  }
  const id = `my-bot-mermaid-${++sequence}`;
  try {
    await mermaid.parse(source);
    const { svg } = await mermaid.render(id, source);
    const box = /viewBox="[-\d.e]+ [-\d.e]+ ([\d.e]+) ([\d.e]+)"/.exec(svg);
    return { url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, width: box ? Math.ceil(Number(box[1])) : undefined, height: box ? Math.ceil(Number(box[2])) : undefined };
  } finally {
    // Mermaid measures in temporary nodes; failed renders can leave them behind.
    document.getElementById(id)?.remove();
    document.getElementById(`d${id}`)?.remove();
  }
}

/** Mermaid fence: renders only complete sources; falls back to readable source on size limits or errors. */
export function MermaidDiagram({ source, complete, t = korean }: { source: string; complete: boolean; t?: Translate }) {
  const theme = useColorTheme();
  const [result, setResult] = useState<{ key: string; url?: string; width?: number; height?: number; error?: string } | null>(null);
  const [showSource, setShowSource] = useState(false);
  const tooLarge = source.length > sourceLimit;
  const key = `${theme}\u0000${source}`;
  useEffect(() => {
    if (!complete || tooLarge) return;
    let cancelled = false;
    renderMermaid(source, theme).then(
      rendered => { if (!cancelled) setResult({ key, ...rendered }); },
      (error: unknown) => { if (!cancelled) setResult({ key, error: (error instanceof Error ? error.message : String(error)).split('\n').slice(0, 4).join('\n').slice(0, 600) }); });
    return () => { cancelled = true; };
  }, [key, source, theme, complete, tooLarge]);
  const current = result?.key === key ? result : null;
  const notice = !complete ? t('다이어그램 작성 중… 코드 블록이 끝나면 그립니다.', 'Diagram in progress… it renders once the block is complete.')
    : tooLarge ? t('다이어그램 소스가 20,000자를 넘어 코드로 표시합니다.', 'Diagram source exceeds 20,000 characters; showing code.')
      : current?.error ? `${t('다이어그램을 그릴 수 없습니다', 'Could not render diagram')}: ${current.error}` : '';
  if (notice || showSource) return <div className="md-mermaid">
    {notice ? <p className={`md-mermaid-notice${current?.error ? ' is-error' : ''}`} role={current?.error ? 'alert' : undefined}>{notice}</p>
      : <div className="md-mermaid-bar" data-find-skip><button type="button" className="md-code-action" onClick={() => setShowSource(false)}><Network size={13} />{t('다이어그램', 'Diagram')}</button></div>}
    <CodeBlock code={source} language="mermaid" highlight={complete} t={t} />
  </div>;
  return <figure className="md-mermaid">
    <div className="md-mermaid-bar" data-find-skip>
      <span className="md-code-language">mermaid</span>
      <span className="md-code-actions">
        <button type="button" className="md-code-action" onClick={() => setShowSource(true)}><Code2 size={13} />{t('소스', 'Source')}</button>
        <CopyButton text={source} t={t} label={t('다이어그램 소스 복사', 'Copy diagram source')} />
      </span>
    </div>
    {current?.url ? <img className="md-mermaid-image" src={current.url} width={current.width} height={current.height} alt={t('Mermaid 다이어그램', 'Mermaid diagram')} />
      : <p className="md-mermaid-notice" role="status">{t('다이어그램 그리는 중…', 'Rendering diagram…')}</p>}
  </figure>;
}
