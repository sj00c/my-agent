export type IncomingKind = 'dooray-work' | 'dooray-mail' | 'dooray-dm' | 'gmail' | 'imap' | 'other';

export interface IncomingMessageContent {
  kind: IncomingKind;
  recipient?: string;
  sender?: string;
  subject?: string;
  body: string;
  ids: { label: string; value: string }[];
  /** Original event text is kept verbatim; only the display fields above are normalized. */
  raw: string;
}

const entities: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', middot: '·',
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z][a-z\d]{1,31});/gi, (whole, entity: string) => {
    const name = entity.toLowerCase();
    if (name.startsWith('#')) {
      const code = name[1] === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
    }
    return entities[name] ?? whole;
  });
}

const blockTags = new Set(['address', 'article', 'blockquote', 'div', 'dl', 'fieldset', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'li', 'main', 'ol', 'p', 'section', 'table', 'tr', 'ul']);
const dangerousContent = /<(script|style|iframe|object|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const htmlTag = /<!--[^]*?-->|<\/?([a-z][\w:-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;

/** Convert untrusted mail markup and Dooray mentions to text; the result is only ever rendered as a React text node. */
export function incomingPlainText(value: string): string {
  return decodeEntities(value)
    .replace(dangerousContent, '')
    .replace(/\[([^\]\n]+)\]\(\s*dooray:\/\/[^)\s]+(?:\s+["'][^)]*["'])?\s*\)/gi, '$1')
    .replace(htmlTag, (tag, name: string | undefined, attributes: string | undefined) => {
      if (!name) return '';
      const kind = name.toLowerCase();
      if (kind === 'img') {
        const alt = /(?:^|\s)alt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes ?? '');
        return alt?.[1] ?? alt?.[2] ?? alt?.[3] ?? '';
      }
      if (kind === 'br' || blockTags.has(kind)) return '\n';
      return '';
    })
    .replace(/dooray:\/\/[^\s<>()]+/gi, '두레이 링크')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n[ \t]+\n/g, '\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function kindFrom(label: string): IncomingKind {
  if (/^두레이\s*업무/.test(label)) return 'dooray-work';
  if (/^두레이\s*메일/.test(label)) return 'dooray-mail';
  if (/^두레이\s*(?:메신저|DM)/i.test(label)) return 'dooray-dm';
  if (/^gmail\b/i.test(label)) return 'gmail';
  if (/^imap\b/i.test(label)) return 'imap';
  return 'other';
}

function inlineSender(line: string): string | undefined {
  const match = /^(.+?)\s+·\s+(.+\d{1,2}:\d{2}.*)$/.exec(line.trim());
  return match?.[1]?.trim() || undefined;
}

function idHeader(line: string): { label: string; value: string } | undefined {
  const match = /^(Gmail message ID|message ID|업무 ID|메일 ID|메일 키|ID)\s*:\s*(.*)$/i.exec(line.trim());
  const value = match?.[2]?.trim();
  return match && value ? { label: match[1]!, value } : undefined;
}

/** Parse the known incoming-turn envelope without changing the event text used by chat actions or persistence. */
export function parseIncomingMessage(raw: string): IncomingMessageContent {
  const text = incomingPlainText(raw);
  const lines = text.split('\n');
  const first = /^\s*\[([^\]]+)\]/.exec(lines[0] ?? '');
  const prefix = first?.[1]?.trim() ?? '';
  const prefixParts = prefix.split(/\s*·\s*/);
  const kind = kindFrom(prefixParts[0] ?? '');
  let recipient = prefixParts.slice(1).join(' · ').trim() || undefined;
  let sender: string | undefined;
  let subject: string | undefined;
  const ids: IncomingMessageContent['ids'] = [];
  const body: string[] = [];
  let inlineSenderRead = false;
  let bodyStarted = false;
  let inTargetDm = true;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (index === 0 && first && (kind !== 'other' || recipient)) continue;
    const clean = line.trim();
    if (kind === 'dooray-dm' && /^── 앞 대화 ──$/.test(clean)) { body.push(line); inTargetDm = false; continue; }
    if (kind === 'dooray-dm' && /^── 나를 언급한 메시지 ──$/.test(clean)) { body.push(line); inTargetDm = true; continue; }
    if (kind === 'dooray-dm' && !inTargetDm) { body.push(line); continue; }
    const id = idHeader(clean);
    if (id) { if (!ids.some(item => item.label === id.label && item.value === id.value)) ids.push(id); continue; }
    if (bodyStarted) { body.push(line); continue; }
    if (!clean) { body.push(''); continue; }

    const subjectLine = /^(?:제목|Subject)\s*:\s*(.*)$/i.exec(clean);
    if (subjectLine) { subject ??= subjectLine[1]!.trim() || undefined; continue; }
    const senderLine = /^(?:보낸 사람|발신자|From)\s*:\s*(.*)$/i.exec(clean);
    if (senderLine) { sender ??= senderLine[1]!.trim() || undefined; continue; }
    const recipientLine = /^(?:받는 사람|수신처|To|Recipients?)\s*:\s*(.*)$/i.exec(clean);
    if (recipientLine) { recipient = recipientLine[1]!.trim() || recipient; continue; }
    if (/^상태\s*:/i.test(clean)) continue;

    if (/^새 업무\s*·\s*등록\s*:/i.test(clean)) {
      const registered = clean.replace(/^새 업무\s*·\s*등록\s*:\s*/i, '').split(/\s+·\s+/)[0]?.trim();
      sender ??= registered || undefined;
      continue;
    }
    if (kind === 'dooray-work' && !sender) {
      const comment = /^- 댓글\s*·\s*(.+?)\s*·\s*.+$/.exec(clean);
      if (comment) { sender = comment[1]!.trim() || undefined; continue; }
    }
    if (!inlineSenderRead && (kind === 'dooray-mail' || kind === 'dooray-dm')) {
      const detected = inlineSender(clean);
      if (detected) { sender ??= detected; inlineSenderRead = true; continue; }
    }
    bodyStarted = true;
    body.push(line);
  }

  const normalizedBody = body.join('\n').trim().replace(/\n{3,}/g, '\n\n');
  const oneLine = (value: string | undefined, max: number) => {
    const normalized = value?.replace(/\s+/g, ' ').trim();
    return normalized ? normalized.slice(0, max) : undefined;
  };
  return {
    kind,
    recipient: oneLine(recipient, 300),
    sender: oneLine(sender, 500),
    subject: oneLine(subject, 500),
    body: normalizedBody,
    ids: ids.map(item => ({ label: item.label, value: item.value.slice(0, 2_000) })),
    raw,
  };
}

const quoteLine = /^\s*(?:>|-{2,}\s*(?:original|forwarded|원본|전달)|on\s+.+\s+wrote:|보낸 사람\s*:|from\s*:)/i;
const bodyPreviewLimit = 520;

export function previewIncomingBody(body: string): { text: string; folded: boolean; quote: boolean } {
  const marker = '── 나를 언급한 메시지 ──';
  const start = body.indexOf(marker);
  if (start >= 0) return { text: body.slice(start + marker.length).trim().slice(0, bodyPreviewLimit), folded: true, quote: true };
  // A leading quoted issue often *is* the request. Never collapse the entire message.
  if (body.startsWith('>')) body = body.replace(/^>\s?/gm, '');
  const lines = body.split('\n');
  let quoteOffset = -1, offset = 0;
  for (const line of lines) {
    if (quoteLine.test(line)) { quoteOffset = offset; break; }
    offset += line.length + 1;
  }
  const quote = quoteOffset >= 0;
  const source = quote ? body.slice(0, quoteOffset).trimEnd() : body;
  if (source.length <= bodyPreviewLimit && !quote) return { text: source, folded: false, quote: false };
  const limit = Math.min(source.length, bodyPreviewLimit);
  const newline = source.lastIndexOf('\n', limit);
  const space = source.lastIndexOf(' ', limit);
  const end = newline > limit * 0.55 ? newline : space > limit * 0.55 ? space : limit;
  return { text: source.slice(0, end).trimEnd(), folded: true, quote };
}
