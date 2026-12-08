import { memo, useEffect, useMemo, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import type RehypeKatex from 'rehype-katex';
import type { Options as KatexOptions } from 'rehype-katex';
import type { Element } from 'hast';
import type { Nodes, Root } from 'mdast';
import 'katex/dist/katex.min.css';
import { artifactContentUrl, artifactDownloadUrl, artifactPathFromHref } from '../../shared/artifacts';
import { CodeBlock, korean } from './CodeBlock';
import { MermaidDiagram } from './MermaidDiagram';
import type { Translate } from './shell-locale';
import './message-markdown.css';
import { remarkInlineHtml } from './markdown-inline-html';

/** Per-expression and per-message bounds: larger or excess math is shown as LaTeX source. */
const mathSourceLimit = 4_000, mathNodeLimit = 300;
/** `trust: false` rejects \href, \url, \html* and similar; size/expansion bounds stop layout bombs. */
const katexOptions: KatexOptions = { trust: false, strict: 'ignore', maxSize: 20, maxExpand: 500, errorColor: '#b13d33', output: 'htmlAndMathml' };
/** KaTeX (~270 KB) loads on the first message that can contain math, not at startup. */
let rehypeKatex: typeof RehypeKatex | undefined;
let katexLoader: Promise<void> | undefined;
const loadKatex = () => katexLoader ??= import('rehype-katex').then(module => { rehypeKatex = module.default; });
/** `$` math (also normalized `\(`/`\[`) or a ```math fence. */
const mayContainMath = (source: string) => source.includes('$') || /(`{3,}|~{3,})[ \t]*math/.test(source);

/** A fence is complete when its last line closes it with the same marker; unfenced code always is. */
function fenceClosed(source: string, start: number | undefined, end: number | undefined, pattern: RegExp): boolean {
  if (start === undefined || end === undefined) return true;
  const firstBreak = source.indexOf('\n', start);
  const opener = pattern.exec(source.slice(start, firstBreak < 0 || firstBreak > end ? end : firstBreak))?.[1];
  if (!opener) return true;
  if (firstBreak < 0 || firstBreak >= end) return false;
  const lastLine = source.slice(source.lastIndexOf('\n', end - 1) + 1, end);
  const closer = /^[ \t>]*(`{3,}|~{3,}|\${2,})[ \t]*$/.exec(lastLine)?.[1];
  return !!closer && closer[0] === opener[0] && closer.length >= opener.length;
}

/**
 * Marks fence completeness for streaming and enforces math bounds before rehype-katex runs.
 * While streaming, unfinished code/math fences stay as plain source instead of flickering renders.
 */
function remarkBounds(options: { streaming: boolean }) {
  return (tree: Root, file: { value?: unknown }) => {
    const source = String(file.value ?? '');
    let math = 0;
    const walk = (parent: Extract<Nodes, { children: unknown }>) => {
      const children = parent.children as Nodes[];
      for (const [index, child] of children.entries()) {
        const position = child.position;
        if (child.type === 'math' || child.type === 'inlineMath' || (child.type === 'code' && child.lang === 'math')) {
          const unfinished = options.streaming && child.type !== 'inlineMath' && !fenceClosed(source, position?.start.offset, position?.end.offset, child.type === 'math' ? /^[ \t>]*(\${2,})/ : /^[ \t>]*(`{3,}|~{3,})/);
          if (unfinished || child.value.length > mathSourceLimit || ++math > mathNodeLimit) {
            children[index] = child.type === 'inlineMath' ? { type: 'inlineCode', value: child.value, position } : { type: 'code', lang: 'latex', value: child.value, position, data: { hProperties: { dataComplete: String(!unfinished) } } };
          }
        } else if (child.type === 'code') {
          const complete = !options.streaming || fenceClosed(source, position?.start.offset, position?.end.offset, /^[ \t>]*(`{3,}|~{3,})/);
          child.data = { ...child.data, hProperties: { ...child.data?.hProperties, dataComplete: String(complete) } };
        } else if ('children' in child) walk(child);
      }
    };
    walk(tree);
  };
}

/** Converts \( \) and \[ \] delimiters (common in model output) outside code to remark-math's $ forms. */
function normalizeMathDelimiters(text: string): string {
  if (!text.includes('\\(') && !text.includes('\\[')) return text;
  const output: string[] = [];
  let prose: string[] = [];
  let fence = '';
  const flush = () => {
    if (prose.length) output.push(prose.join('\n').replace(/(`+)[\s\S]*?\1|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)/g, (match, ticks: string | undefined, display: string | undefined, inline: string | undefined) => ticks ? match : display !== undefined ? `$$${display}$$` : `$${inline}$`));
    prose = [];
  };
  for (const line of text.split('\n')) {
    const marker = /^[ \t>]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      output.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && /^[ \t>]*[`~]+[ \t]*$/.test(line)) fence = '';
    } else if (marker) { flush(); output.push(line); fence = marker; }
    else prose.push(line);
  }
  flush();
  return output.join('\n');
}

export interface MessageMarkdownProps {
  /** Markdown source (assistant message or Markdown artifact). */
  text: string;
  /** Session whose workspace resolves relative/sandbox links and images. */
  sessionId?: string | null;
  /** When set, workspace links/images open in the artifact viewer instead of downloading. */
  onArtifact?: (path: string) => void;
  /** True while the text is still streaming: open code/math/Mermaid fences render as plain source. */
  streaming?: boolean;
  className?: string;
  t?: Translate;
}

function RemoteImage({ src, alt, t }: { src: string; alt?: string; t: Translate }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // The address can carry data the bot was tricked into leaking, so nothing is requested until the user clicks.
  if (!loaded) {
    let host = src;
    try { host = new URL(src).host; } catch { /* shown as written */ }
    return <button type="button" className="remote-image-load" title={alt || undefined} onClick={() => setLoaded(true)}>{t(`이미지 불러오기 · ${host}`, `Load image · ${host}`)}</button>;
  }
  if (failed) return <a href={src} target="_blank" rel="noopener noreferrer">{alt || t('외부 이미지 열기', 'Open external image')}</a>;
  return <a className="remote-image" href={src} target="_blank" rel="noopener noreferrer" title={alt || src}>
    <img src={`/api/image-proxy?url=${encodeURIComponent(src)}`} alt={alt || ''} loading="lazy" onError={() => setFailed(true)} />
  </a>;
}

/** Shared GFM + math + Mermaid + highlighted code renderer for chat and Markdown artifacts. */
export default memo(function MessageMarkdown({ text, sessionId, onArtifact, streaming = false, className, t = korean }: MessageMarkdownProps) {
  const components = useMemo<Components>(() => ({
    a: ({ href, children }) => {
      const local = sessionId && href ? artifactPathFromHref(href, sessionId) : null;
      if (local && sessionId && onArtifact) return <button type="button" className="artifact-link" onClick={() => onArtifact(local)}>{children}</button>;
      if (local && sessionId) return <a href={artifactDownloadUrl(sessionId, local)} target="_blank" rel="noopener noreferrer">{children}</a>;
      if (href?.startsWith('#')) return <a href={href}>{children}</a>;
      return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
    },
    img: ({ src, alt }) => {
      const local = sessionId && typeof src === 'string' ? artifactPathFromHref(src, sessionId) : null;
      if (local && sessionId) {
        const image = <img src={artifactContentUrl(sessionId, local)} alt={alt || local} loading="lazy" />;
        return onArtifact ? <button type="button" className="artifact-image" onClick={() => onArtifact(local)}>{image}</button> : image;
      }
      // Remote images load only after a click, through the local proxy: no third-party cookies/referrer, raster images only.
      return typeof src === 'string' && /^https?:\/\//i.test(src) ? <RemoteImage src={src} alt={alt} t={t} /> : <span>{alt}</span>;
    },
    pre: ({ node, children }) => {
      const code = node?.children.find((child): child is Element => child.type === 'element' && child.tagName === 'code');
      if (!code) return <pre>{children}</pre>;
      const classes = Array.isArray(code.properties.className) ? code.properties.className.map(String) : [];
      const language = classes.find(name => name.startsWith('language-'))?.slice('language-'.length);
      const source = code.children.map(child => child.type === 'text' ? child.value : '').join('');
      const complete = code.properties.dataComplete !== 'false';
      return language?.toLowerCase() === 'mermaid' ? <MermaidDiagram source={source} complete={complete} t={t} /> : <CodeBlock code={source} language={language} highlight={complete} t={t} />;
    },
  }), [sessionId, onArtifact, t]);
  // singleTilde off: Korean text uses "~" for ranges (2,600만~4,200만); only "~~text~~" is strikethrough.
  const remarkPlugins = useMemo<Options['remarkPlugins']>(() => [[remarkGfm, { singleTilde: false }], remarkMath, remarkInlineHtml, [remarkBounds, { streaming }]], [streaming]);
  const source = normalizeMathDelimiters(text);
  const needsKatex = !rehypeKatex && mayContainMath(source);
  const [, setKatexLoaded] = useState(false);
  useEffect(() => {
    if (!needsKatex) return;
    let disposed = false;
    void loadKatex().then(() => { if (!disposed) setKatexLoaded(true); }, () => { /* Math stays as source if the chunk fails to load. */ });
    return () => { disposed = true; };
  }, [needsKatex]);
  return <div className={className}>
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypeKatex ? [[rehypeKatex, katexOptions]] : []}
      urlTransform={url => sessionId && artifactPathFromHref(url, sessionId) ? url : defaultUrlTransform(url)}
      components={components}
    >{source}</ReactMarkdown>
  </div>;
});
