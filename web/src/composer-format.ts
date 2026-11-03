/** Plain-text (Markdown) formatting for the composer. The submitted prompt stays ordinary text. */
export type FormatKind = 'bold' | 'italic' | 'code' | 'link' | 'quote' | 'bullet' | 'numbered';
export interface TextEdit { value: string; start: number; end: number }

const linePrefix = { quote: '> ', bullet: '- ' } as const;
const listMarker = /^(\s*)([-*+]|\d{1,6}[.)]|>)\s/;

function wrap(value: string, start: number, end: number, before: string, after: string, placeholder: string): TextEdit {
  const selected = value.slice(start, end);
  // Toggle off when the selection is already wrapped by the same markers.
  if (value.slice(start - before.length, start) === before && value.slice(end, end + after.length) === after) {
    return { value: value.slice(0, start - before.length) + selected + value.slice(end + after.length), start: start - before.length, end: end - before.length };
  }
  const inner = selected || placeholder;
  return { value: value.slice(0, start) + before + inner + after + value.slice(end), start: start + before.length, end: start + before.length + inner.length };
}

function prefixLines(value: string, start: number, end: number, kind: 'quote' | 'bullet' | 'numbered'): TextEdit {
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  const nextBreak = value.indexOf('\n', Math.max(end - (end > start && value[end - 1] === '\n' ? 1 : 0), start));
  const lineEnd = nextBreak === -1 ? value.length : nextBreak;
  const lines = value.slice(lineStart, lineEnd).split('\n');
  const pattern = kind === 'numbered' ? /^\d{1,6}[.)]\s/ : kind === 'quote' ? /^>\s?/ : /^[-*+]\s/;
  const remove = lines.every(line => pattern.test(line));
  const next = lines.map((line, index) => remove ? line.replace(pattern, '') : `${kind === 'numbered' ? `${index + 1}. ` : linePrefix[kind]}${line.replace(listMarker, '')}`).join('\n');
  return { value: value.slice(0, lineStart) + next + value.slice(lineEnd), start: lineStart, end: lineStart + next.length };
}

export function applyFormat(value: string, start: number, end: number, kind: FormatKind): TextEdit {
  if (kind === 'bold') return wrap(value, start, end, '**', '**', '');
  if (kind === 'italic') return wrap(value, start, end, '_', '_', '');
  if (kind === 'code') return value.slice(start, end).includes('\n') ? wrap(value, start, end, '```\n', '\n```', '') : wrap(value, start, end, '`', '`', 'code');
  if (kind === 'link') {
    const label = value.slice(start, end) || 'link';
    const inserted = `[${label}](https://)`;
    const urlStart = start + label.length + 3;
    return { value: value.slice(0, start) + inserted + value.slice(end), start: urlStart, end: urlStart + 'https://'.length };
  }
  return prefixLines(value, start, end, kind);
}

/** Enter inside a list or quote line: continue it, or end it when the current item is empty. Returns null outside lists. */
export function continueList(value: string, caret: number): TextEdit | null {
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
  const breakAt = value.indexOf('\n', caret);
  const lineEnd = breakAt === -1 ? value.length : breakAt;
  const line = value.slice(lineStart, lineEnd);
  const match = listMarker.exec(line);
  if (!match || caret < lineStart + match[0].length) return null;
  if (!line.slice(match[0].length).trim()) {
    // An empty item ends the list instead of adding another marker.
    return { value: value.slice(0, lineStart) + value.slice(lineEnd), start: lineStart, end: lineStart };
  }
  const ordered = /^(\d{1,6})([.)])$/.exec(match[2]);
  const marker = `${match[1]}${ordered ? `${Number(ordered[1]) + 1}${ordered[2]}` : match[2]} `;
  const insert = `\n${marker}`;
  return { value: value.slice(0, caret) + insert + value.slice(caret), start: caret + insert.length, end: caret + insert.length };
}

/** Keyboard shortcuts (Slack-style for block formats). Uses `code` so Shift+digit works on any layout. */
export function shortcutFormat(event: { key: string; code: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): FormatKind | null {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return null;
  if (!event.shiftKey) return event.key.toLowerCase() === 'b' ? 'bold' : event.key.toLowerCase() === 'i' ? 'italic' : event.key.toLowerCase() === 'e' ? 'code' : null;
  const byCode: Record<string, FormatKind> = { KeyU: 'link', KeyC: 'code', Digit7: 'numbered', Digit8: 'bullet', Digit9: 'quote' };
  return byCode[event.code] ?? null;
}
