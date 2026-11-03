import { memo, useCallback, useEffect, useState, type CSSProperties } from 'react';
import { Check, Copy, WrapText } from 'lucide-react';
import type { HighlighterCore, ThemedToken } from 'shiki/core';
import type { Translate } from './shell-locale';

/** Larger sources stay plain text: tokenizing runs on the UI thread. */
const highlightChars = 100_000, highlightLines = 3_000;
export const korean: Translate = ko => ko;

let highlighter: Promise<HighlighterCore> | undefined;
const grammars = new Map<string, Promise<boolean>>();

/**
 * Lazily loads the highlighter and only the grammar requested; unknown languages resolve to null.
 * Dynamic imports keep shiki's engine and 200+ grammars out of the startup bundle (each grammar is its own chunk).
 */
async function tokenize(code: string, language: string): Promise<ThemedToken[][] | null> {
  const { bundledLanguages } = await import('shiki/langs');
  const grammar = (bundledLanguages as Record<string, (typeof bundledLanguages)[keyof typeof bundledLanguages]>)[language];
  if (!Object.hasOwn(bundledLanguages, language) || !grammar) return null;
  highlighter ??= Promise.all([import('shiki/core'), import('shiki/engine/javascript'), import('shiki/themes')]).then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }, { bundledThemes }]) =>
    createHighlighterCore({ themes: [bundledThemes['github-light'], bundledThemes['github-dark']], langs: [], engine: createJavaScriptRegexEngine({ forgiving: true }) }));
  const core = await highlighter;
  let loaded = grammars.get(language);
  if (!loaded) { loaded = core.loadLanguage(grammar).then(() => true, () => false); grammars.set(language, loaded); }
  if (!await loaded) return null;
  return core.codeToTokens(code, { lang: language, themes: { light: 'github-light', dark: 'github-dark' }, defaultColor: false }).tokens;
}

const extensionLanguages: Record<string, string> = { h: 'c', hpp: 'cpp', mjs: 'javascript', cjs: 'javascript', env: 'dotenv', svg: 'xml', htm: 'html', txt: '' };

/** Shiki language id (or alias) for a workspace file name; empty when none applies. */
export function languageForPath(path: string): string {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  if (name === 'dockerfile') return 'docker';
  if (name.endsWith('.visual.html')) return 'html';
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
  return extensionLanguages[extension] ?? extension;
}

/** Copies the given source and reports transient success/failure for button feedback. */
export function useCopyFeedback(): ['idle' | 'done' | 'failed', (text: string) => void] {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = window.setTimeout(() => setState('idle'), 1600);
    return () => window.clearTimeout(timer);
  }, [state]);
  const copy = useCallback((text: string) => { navigator.clipboard.writeText(text).then(() => setState('done'), () => setState('failed')); }, []);
  return [state, copy];
}

export function CopyButton({ text, t = korean, label }: { text: string; t?: Translate; label?: string }) {
  const [state, copy] = useCopyFeedback();
  return <button type="button" className="md-code-action" onClick={() => copy(text)} aria-label={label}>
    {state === 'done' ? <Check size={13} /> : <Copy size={13} />}
    <span role="status">{state === 'done' ? t('복사됨', 'Copied') : state === 'failed' ? t('복사 실패', 'Copy failed') : t('복사', 'Copy')}</span>
  </button>;
}

/**
 * Code with language label, wrap toggle, and copy of the original source.
 * `highlight` is false while a streamed fence is still open so partial code is not re-tokenized per delta.
 */
export const CodeBlock = memo(function CodeBlock({ code, language, highlight = true, t = korean }: { code: string; language?: string; highlight?: boolean; t?: Translate }) {
  const lang = language?.trim().toLowerCase() ?? '';
  const [result, setResult] = useState<{ code: string; lang: string; lines: ThemedToken[][] } | null>(null);
  const [wrap, setWrap] = useState(false);
  const tooLarge = code.length > highlightChars || (code.match(/\n/g)?.length ?? 0) >= highlightLines;
  useEffect(() => {
    if (!highlight || !lang || tooLarge) return;
    let cancelled = false;
    tokenize(code, lang).then(lines => { if (!cancelled && lines) setResult({ code, lang, lines }); }, () => {});
    return () => { cancelled = true; };
  }, [code, lang, highlight, tooLarge]);
  const lines = result && result.code === code && result.lang === lang ? result.lines : null;
  return <div className={`md-code${wrap ? ' is-wrapped' : ''}`}>
    <div className="md-code-header" data-find-skip>
      <span className="md-code-language">{lang || 'text'}</span>
      {tooLarge && lang && <span className="md-code-note">{t('큰 코드는 구문 강조 없이 표시합니다', 'Large code is shown without highlighting')}</span>}
      <span className="md-code-actions">
        <button type="button" className="md-code-action" aria-pressed={wrap} onClick={() => setWrap(value => !value)}><WrapText size={13} />{t('줄바꿈', 'Wrap')}</button>
        <CopyButton text={code} t={t} label={t('코드 복사', 'Copy code')} />
      </span>
    </div>
    <pre className="md-code-body"><code>{lines ? lines.map((line, index) => <span key={index}>{line.map((token, column) => <span key={column} style={token.htmlStyle as CSSProperties | undefined}>{token.content}</span>)}{index < lines.length - 1 ? '\n' : ''}</span>) : code}</code></pre>
  </div>;
});
