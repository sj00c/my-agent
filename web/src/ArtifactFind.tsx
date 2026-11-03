import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';

/** Matches beyond this are not counted or highlighted; the counter shows "+". */
export const findMatchLimit = 5_000;

/** Case-insensitive match start offsets (case-sensitive when lowercasing would shift offsets). */
export function findInText(text: string, query: string): number[] {
  if (!query) return [];
  const lowerText = text.toLowerCase(), lowerQuery = query.toLowerCase();
  const insensitive = lowerText.length === text.length && lowerQuery.length === query.length;
  const haystack = insensitive ? lowerText : text, needle = insensitive ? lowerQuery : query;
  const starts: number[] = [];
  for (let index = haystack.indexOf(needle); index >= 0 && starts.length < findMatchLimit; index = haystack.indexOf(needle, index + needle.length)) starts.push(index);
  return starts;
}

/** Scrolls every scrollable ancestor up to `root` so the range is visible. */
function revealRange(range: Range, root: HTMLElement): void {
  for (let element = range.startContainer.parentElement; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect(), rect = range.getBoundingClientRect();
    if (/(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight && (rect.top < box.top || rect.bottom > box.bottom)) element.scrollTop += rect.top - box.top - element.clientHeight / 2;
    if (/(auto|scroll)/.test(style.overflowX) && element.scrollWidth > element.clientWidth && (rect.left < box.left || rect.right > box.right)) element.scrollLeft += rect.left - box.left - element.clientWidth / 2;
    if (element === root) break;
  }
}

/**
 * Searches the rendered text under `root` (code tokens, Markdown, tables, JSON tree) and highlights
 * matches with the CSS Custom Highlight API. Rescans when the rendered content changes.
 */
export function useDomFind(root: RefObject<HTMLElement | null>, query: string, active: boolean): { count: number; current: number; step: (delta: number) => void } {
  const [ranges, setRanges] = useState<Range[]>([]);
  const [current, setCurrent] = useState(0);
  useEffect(() => {
    const element = root.current;
    if (!active || !query || !element) { setRanges([]); return; }
    let timer = 0;
    const scan = () => {
      const nodes: Text[] = [], offsets: number[] = [];
      let text = '';
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, { acceptNode: node => node.parentElement?.closest('[data-find-skip], .katex-mathml, script, style') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
      for (let node = walker.nextNode(); node; node = walker.nextNode()) { offsets.push(text.length); nodes.push(node as Text); text += (node as Text).data; }
      let cursor = 0;
      const locate = (offset: number): [Text, number] => {
        while (cursor + 1 < nodes.length && offsets[cursor + 1]! <= offset) cursor++;
        return [nodes[cursor]!, offset - offsets[cursor]!];
      };
      const found = findInText(text, query).map(start => {
        const range = document.createRange();
        range.setStart(...locate(start));
        // Locating the last matched character keeps an end at a node boundary inside the matched node.
        const [endNode, endOffset] = locate(start + query.length - 1);
        range.setEnd(endNode, endOffset + 1);
        return range;
      });
      setRanges(found);
      setCurrent(value => Math.min(value, Math.max(0, found.length - 1)));
    };
    scan();
    const observer = new MutationObserver(() => { window.clearTimeout(timer); timer = window.setTimeout(scan, 150); });
    observer.observe(element, { childList: true, subtree: true, characterData: true });
    return () => { observer.disconnect(); window.clearTimeout(timer); };
  }, [root, query, active]);
  useEffect(() => { setCurrent(0); }, [query]);
  useEffect(() => {
    const range = ranges[current];
    if (!range) return;
    if ('highlights' in CSS) {
      CSS.highlights.set('artifact-find', new Highlight(...ranges));
      CSS.highlights.set('artifact-find-current', new Highlight(range));
    } else {
      const selection = window.getSelection();
      selection?.removeAllRanges(); selection?.addRange(range);
    }
    if (root.current) revealRange(range, root.current);
    return () => { if ('highlights' in CSS) { CSS.highlights.delete('artifact-find'); CSS.highlights.delete('artifact-find-current'); } };
  }, [ranges, current, root]);
  return { count: ranges.length, current, step: delta => setCurrent(value => ranges.length ? (value + delta + ranges.length) % ranges.length : 0) };
}

export function FindBar({ query, onQuery, count, current, onStep, onClose, inputRef, hint }: { query: string; onQuery: (query: string) => void; count: number; current: number; onStep: (delta: number) => void; onClose: () => void; inputRef: RefObject<HTMLInputElement | null>; hint?: string }) {
  return <div className="artifact-find" role="search" data-find-skip>
    <Search size={14} aria-hidden />
    <input ref={inputRef} autoFocus value={query} onChange={event => onQuery(event.target.value)} placeholder="파일에서 찾기" aria-label="파일에서 찾기" spellCheck={false}
      onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); onStep(event.shiftKey ? -1 : 1); }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
      }} />
    <span className="artifact-find-count" aria-live="polite">{query ? count ? `${current + 1}/${count}${count >= findMatchLimit ? '+' : ''}` : '결과 없음' : ''}</span>
    <button type="button" className="icon-button small" disabled={!count} onClick={() => onStep(-1)} aria-label="이전 결과 (Shift+Enter)"><ChevronUp size={15} /></button>
    <button type="button" className="icon-button small" disabled={!count} onClick={() => onStep(1)} aria-label="다음 결과 (Enter)"><ChevronDown size={15} /></button>
    <button type="button" className="icon-button small" onClick={onClose} aria-label="찾기 닫기 (Esc)"><X size={15} /></button>
    {hint && <small className="artifact-find-hint">{hint}</small>}
  </div>;
}

/**
 * Source editor whose matches are painted on a backdrop that mirrors the textarea's text layout,
 * so find results stay visible while focus remains in the find field.
 */
export function FindEditor({ value, onChange, disabled, matches, length, current }: { value: string; onChange: (value: string) => void; disabled: boolean; matches: number[]; length: number; current: number }) {
  const area = useRef<HTMLTextAreaElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const currentMark = useRef<HTMLElement>(null);
  const start = matches[current];
  useEffect(() => {
    const textarea = area.current;
    if (!textarea || start === undefined) return;
    textarea.setSelectionRange(start, start + length);
    if (currentMark.current) textarea.scrollTop = Math.max(0, currentMark.current.offsetTop - textarea.clientHeight / 2);
    if (backdrop.current) backdrop.current.scrollTop = textarea.scrollTop;
  }, [start, length]);
  let marked: ReactNode[] | null = null;
  if (matches.length) {
    marked = [];
    let last = 0;
    matches.forEach((offset, index) => {
      marked!.push(value.slice(last, offset), <mark key={index} ref={index === current ? currentMark : undefined} className={index === current ? 'is-current' : undefined}>{value.slice(offset, offset + length)}</mark>);
      last = offset + length;
    });
    // The trailing newline keeps the backdrop's scroll height equal to the textarea's.
    marked.push(`${value.slice(last)}\n`);
  }
  return <div className={`artifact-editor-wrap${marked ? ' is-finding' : ''}`}>
    {marked && <div ref={backdrop} className="artifact-editor-backdrop" aria-hidden>{marked}</div>}
    <textarea ref={area} className="artifact-editor" value={value} onChange={event => onChange(event.target.value)} spellCheck={false} disabled={disabled} aria-label="파일 텍스트 편집"
      onScroll={event => { if (backdrop.current) { backdrop.current.scrollTop = event.currentTarget.scrollTop; backdrop.current.scrollLeft = event.currentTarget.scrollLeft; } }} />
  </div>;
}
