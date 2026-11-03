import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Check, ChevronDown, ChevronRight, Copy } from 'lucide-react';
import { artifactVisualUrl, visualResizeMessage, visualThemeMessage, type ArtifactSheet, type VisualFrameMessage } from '../../shared/artifacts';
import { useCopyFeedback } from './CodeBlock';
import { currentColorTheme, useColorTheme } from './color-theme';

/** Children rendered per expansion step, and the node budget for "expand all". */
const jsonChildStep = 500, jsonExpandAllLimit = 3_000;

function countJsonNodes(value: unknown, budget: number): number {
  let count = 0;
  const stack = [value];
  while (stack.length && count <= budget) {
    const item = stack.pop();
    count++;
    if (item !== null && typeof item === 'object') for (const child of Object.values(item)) stack.push(child);
  }
  return count;
}

function JsonNode({ name, value, level, openDepth }: { name?: string | number; value: unknown; level: number; openDepth: number }) {
  const container = value !== null && typeof value === 'object';
  const [open, setOpen] = useState(level < openDepth);
  const [limit, setLimit] = useState(jsonChildStep);
  const size = container ? (Array.isArray(value) ? value.length : Object.keys(value).length) : 0;
  const entries = open && container ? (Array.isArray(value) ? value.slice(0, limit).map((item, index) => [index, item] as const) : Object.entries(value).slice(0, limit)) : [];
  const kind = value === null ? 'null' : typeof value;
  const display = typeof value === 'string' ? JSON.stringify(value.length > 2_000 ? `${value.slice(0, 2_000)}…` : value) : String(value);
  return <li role="treeitem" aria-expanded={container ? open : undefined} aria-level={level + 1}>
    <div className="json-row">
      {container ? <button type="button" className="json-toggle" data-json-toggle aria-label={open ? '접기' : '펼치기'} onClick={() => setOpen(current => !current)}
        onKeyDown={event => { if (event.key === 'ArrowRight' && !open) { event.preventDefault(); setOpen(true); } else if (event.key === 'ArrowLeft' && open) { event.preventDefault(); setOpen(false); } }}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button> : <span className="json-spacer" />}
      {name !== undefined && <><span className={typeof name === 'number' ? 'json-index' : 'json-key'}>{typeof name === 'number' ? name : JSON.stringify(name)}</span><span className="json-colon">: </span></>}
      {container ? <span className="json-summary">{Array.isArray(value) ? `[${size}]` : `{${size}}`}</span> : <span className={`json-value json-${kind}`}>{display}</span>}
    </div>
    {open && container && size > 0 && <ul role="group">
      {entries.map(([key, child]) => <JsonNode key={key} name={key} value={child} level={level + 1} openDepth={openDepth} />)}
      {size > limit && <li className="json-more"><button type="button" className="text-button" onClick={() => setLimit(value => value + jsonChildStep)}>{(size - limit).toLocaleString('ko-KR')}개 더 보기</button></li>}
    </ul>}
  </li>;
}

/** Expandable JSON tree; arrow keys move between and open/close nodes. */
export function JsonTree({ value }: { value: unknown }) {
  const [state, setState] = useState({ generation: 0, depth: 1 });
  const canExpandAll = useMemo(() => countJsonNodes(value, jsonExpandAllLimit) <= jsonExpandAllLimit, [value]);
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const toggles = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-json-toggle]'));
    const index = toggles.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    toggles[Math.max(0, Math.min(toggles.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  };
  return <div className="json-tree" onKeyDown={moveFocus}>
    <div className="json-tree-actions" data-find-skip>
      <button type="button" className="text-button" disabled={!canExpandAll} title={canExpandAll ? undefined : `${jsonExpandAllLimit.toLocaleString('ko-KR')}개 이상의 항목은 단계별로 펼치세요.`} onClick={() => setState(current => ({ generation: current.generation + 1, depth: Infinity }))}>모두 펼치기</button>
      <button type="button" className="text-button" onClick={() => setState(current => ({ generation: current.generation + 1, depth: 1 }))}>접기</button>
      <span className="panel-hint">찾기는 펼친 항목에서만 검색합니다.</span>
    </div>
    <ul role="tree" aria-label="JSON 트리"><JsonNode key={state.generation} value={value} level={0} openDepth={state.depth} /></ul>
  </div>;
}

interface Cell { row: number; column: number }

/** Spreadsheet column letters: 0 → A, 25 → Z, 26 → AA. */
function columnName(index: number): string {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

const SheetRow = memo(function SheetRow({ row, index, width, from, to, active }: { row: string[]; index: number; width: number; from: number; to: number; active: number }) {
  const cells = [];
  for (let column = 0; column < width; column++) {
    const selected = column >= from && column <= to;
    cells.push(<td key={column} data-row={index} data-column={column} aria-selected={selected} className={column === active ? 'is-active' : selected ? 'is-selected' : undefined}>{row[column] ?? ''}</td>);
  }
  return <tr><th scope="row" data-row={index} className={from >= 0 ? 'is-highlighted' : undefined}>{index + 1}</th>{cells}</tr>;
});

/** Bounded sheet preview with cell addresses, rectangular selection, and TSV copy of displayed values. */
export function SheetGrid({ sheets }: { sheets: ArtifactSheet[] }) {
  const [index, setIndex] = useState(0);
  const sheet = sheets[Math.min(index, sheets.length - 1)];
  const rows = useMemo(() => sheet?.rows ?? [], [sheet]);
  const width = useMemo(() => rows.reduce((max, row) => Math.max(max, row.length), 1), [rows]);
  const height = Math.max(1, rows.length);
  const [anchor, setAnchor] = useState<Cell>({ row: 0, column: 0 });
  const [focus, setFocus] = useState<Cell>({ row: 0, column: 0 });
  const dragging = useRef<'cell' | 'row' | 'column' | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [copied, copy] = useCopyFeedback();
  const top = Math.min(anchor.row, focus.row), bottom = Math.max(anchor.row, focus.row);
  const left = Math.min(anchor.column, focus.column), right = Math.max(anchor.column, focus.column);
  const selectionText = useCallback(() => {
    const lines: string[] = [];
    for (let row = top; row <= bottom; row++) {
      const values: string[] = [];
      for (let column = left; column <= right; column++) {
        const value = rows[row]?.[column] ?? '';
        values.push(/[\t\n\r"]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
      }
      lines.push(values.join('\t'));
    }
    return lines.join('\n');
  }, [rows, top, bottom, left, right]);
  useEffect(() => { setAnchor({ row: 0, column: 0 }); setFocus({ row: 0, column: 0 }); }, [sheet]);
  useEffect(() => {
    const end = () => { dragging.current = null; };
    window.addEventListener('mouseup', end);
    return () => window.removeEventListener('mouseup', end);
  }, []);
  useEffect(() => {
    grid.current?.querySelector(`td[data-row="${focus.row}"][data-column="${focus.column}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [focus]);
  const target = (event: MouseEvent) => {
    const element = (event.target as HTMLElement).closest<HTMLElement>('td, th');
    if (!element) return null;
    const row = element.dataset.row, column = element.dataset.column;
    return { row: row === undefined ? undefined : Number(row), column: column === undefined ? undefined : Number(column) };
  };
  const pointerDown = (event: MouseEvent<HTMLDivElement>) => {
    const hit = target(event);
    if (!hit || event.button !== 0) return;
    event.preventDefault();
    grid.current?.focus({ preventScroll: true });
    if (hit.row !== undefined && hit.column !== undefined) {
      dragging.current = 'cell';
      if (!event.shiftKey) setAnchor({ row: hit.row, column: hit.column });
      setFocus({ row: hit.row, column: hit.column });
    } else if (hit.row !== undefined) {
      dragging.current = 'row';
      if (!event.shiftKey) setAnchor({ row: hit.row, column: 0 });
      setFocus({ row: hit.row, column: width - 1 });
    } else if (hit.column !== undefined) {
      dragging.current = 'column';
      if (!event.shiftKey) setAnchor({ row: 0, column: hit.column });
      setFocus({ row: height - 1, column: hit.column });
    } else { setAnchor({ row: 0, column: 0 }); setFocus({ row: height - 1, column: width - 1 }); }
  };
  const pointerOver = (event: MouseEvent<HTMLDivElement>) => {
    const hit = dragging.current && target(event);
    if (!hit) return;
    if (dragging.current === 'cell' && hit.row !== undefined && hit.column !== undefined) setFocus({ row: hit.row, column: hit.column });
    else if (dragging.current === 'row' && hit.row !== undefined) setFocus({ row: hit.row, column: width - 1 });
    else if (dragging.current === 'column' && hit.column !== undefined) setFocus({ row: height - 1, column: hit.column });
  };
  const edgeScroll = (event: MouseEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    const box = event.currentTarget.getBoundingClientRect(), edge = 28;
    if (event.clientY > box.bottom - edge) event.currentTarget.scrollTop += 18; else if (event.clientY < box.top + edge) event.currentTarget.scrollTop -= 18;
    if (event.clientX > box.right - edge) event.currentTarget.scrollLeft += 18; else if (event.clientX < box.left + edge) event.currentTarget.scrollLeft -= 18;
  };
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const command = event.metaKey || event.ctrlKey;
    if (command && event.key.toLowerCase() === 'c') { event.preventDefault(); copy(selectionText()); return; }
    if (command && event.key.toLowerCase() === 'a') { event.preventDefault(); setAnchor({ row: 0, column: 0 }); setFocus({ row: height - 1, column: width - 1 }); return; }
    if (event.key === 'Escape' && (anchor.row !== focus.row || anchor.column !== focus.column)) { event.preventDefault(); event.stopPropagation(); setAnchor(focus); return; }
    const moves: Record<string, Cell> = {
      ArrowUp: { row: command ? 0 : focus.row - 1, column: focus.column },
      ArrowDown: { row: command ? height - 1 : focus.row + 1, column: focus.column },
      ArrowLeft: { row: focus.row, column: command ? 0 : focus.column - 1 },
      ArrowRight: { row: focus.row, column: command ? width - 1 : focus.column + 1 },
      Home: { row: command ? 0 : focus.row, column: 0 },
      End: { row: command ? height - 1 : focus.row, column: width - 1 },
      PageUp: { row: focus.row - 20, column: focus.column },
      PageDown: { row: focus.row + 20, column: focus.column },
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    const next = { row: Math.max(0, Math.min(height - 1, move.row)), column: Math.max(0, Math.min(width - 1, move.column)) };
    setFocus(next);
    if (!event.shiftKey) setAnchor(next);
  };
  if (!sheet) return <p className="panel-hint">표시할 시트가 없습니다.</p>;
  const address = `${columnName(left)}${top + 1}${top !== bottom || left !== right ? `:${columnName(right)}${bottom + 1}` : ''}`;
  const headers = [];
  for (let column = 0; column < width; column++) headers.push(<th key={column} scope="col" data-column={column} className={column >= left && column <= right ? 'is-highlighted' : undefined}>{columnName(column)}</th>);
  return <div className="artifact-sheets">
    {sheets.length > 1 && <label>시트 <select value={index} onChange={event => setIndex(Number(event.target.value))}>{sheets.map((item, i) => <option key={i} value={i}>{item.name}</option>)}</select></label>}
    {sheet.truncated && <p className="panel-hint">미리보기 한도(500행·100열 또는 전체 셀/텍스트 한도)에 도달했습니다. 전체 데이터는 다운로드하세요.</p>}
    <div className="sheet-status" data-find-skip>
      <span className="sheet-address" aria-live="polite">{address}</span>
      <span>{bottom - top + 1}행 × {right - left + 1}열</span>
      <button type="button" className="text-button" onClick={() => copy(selectionText())}>{copied === 'done' ? <Check size={13} /> : <Copy size={13} />}{copied === 'done' ? '복사됨' : copied === 'failed' ? '복사 실패' : '선택 복사'}</button>
      <small>⌘C / Ctrl+C: 표시된 값을 TSV로 복사</small>
    </div>
    <div ref={grid} className="artifact-table-wrap sheet-grid" tabIndex={0} role="region" aria-label={`${sheet.name} 셀 표. 방향키로 이동, Shift로 범위 선택, ⌘C로 복사`}
      onMouseDown={pointerDown} onMouseOver={pointerOver} onMouseMove={edgeScroll} onKeyDown={keyDown}
      onCopy={event => { event.preventDefault(); event.clipboardData.setData('text/plain', selectionText()); }}>
      <table aria-multiselectable="true">
        <thead><tr><th className="sheet-corner" aria-label="전체 선택" />{headers}</tr></thead>
        <tbody>{rows.map((row, rowIndex) => {
          const inside = rowIndex >= top && rowIndex <= bottom;
          return <SheetRow key={rowIndex} row={row} index={rowIndex} width={width} from={inside ? left : -1} to={inside ? right : -1} active={rowIndex === focus.row ? focus.column : -1} />;
        })}</tbody>
      </table>
    </div>
  </div>;
}

/**
 * Interactive `*.visual.html` frame: an opaque-origin sandbox (scripts only) served with a
 * no-network CSP. Only resize (from the frame) and theme (to the frame) messages are exchanged.
 */
export function VisualFrame({ sessionId, path, version }: { sessionId: string; path: string; version: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const theme = useColorTheme();
  const [initialTheme] = useState(currentColorTheme);
  const [height, setHeight] = useState(480);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const data = event.data as { type?: unknown; height?: unknown } | null;
      if (data?.type === visualResizeMessage && typeof data.height === 'number' && Number.isFinite(data.height)) setHeight(Math.min(3_000, Math.max(240, Math.round(data.height))));
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, []);
  const sendTheme = useCallback(() => {
    const message: VisualFrameMessage = { type: visualThemeMessage, theme };
    frame.current?.contentWindow?.postMessage(message, '*');
  }, [theme]);
  useEffect(sendTheme, [sendTheme]);
  return <iframe ref={frame} className="artifact-frame artifact-visual-frame" title={`${path} 인터랙티브 시각 문서`} src={artifactVisualUrl(sessionId, path, version, initialTheme)} sandbox="allow-scripts" referrerPolicy="no-referrer" style={{ height }} onLoad={sendTheme} />;
}
