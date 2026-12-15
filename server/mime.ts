import { randomBytes } from 'node:crypto';
import { FeatureError, type FeatureContext } from './feature-context.js';
import { taskRegistry } from './tasks.js';

export const MAX_SEND_FILES = 10;
export const MAX_SEND_BYTES = 20 * 1024 * 1024;
const ADDRESS = /^[^\s@<>(),;:"\\[\]]{1,64}@[^\s@<>(),;:"\\[\]]{1,253}\.[^\s@<>(),;:"\\[\]]{2,63}$/;

// ---------- MIME (RFC 5322 / 2045 / 2047 / 2231) ----------

const printable = /^[\x20-\x7e]*$/;
/** RFC 2047 encoded-words (UTF-8, base64) for non-ASCII header text; whole code points per word, folded lines. */
export function encodeHeaderText(text: string): string {
  if (printable.test(text) && !text.includes('=?')) return text;
  const words: string[] = [];
  let chunk = '';
  for (const char of text) {
    if (chunk && Buffer.byteLength(chunk + char) > 45) { words.push(chunk); chunk = ''; }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words.map(word => `=?UTF-8?B?${Buffer.from(word).toString('base64')}?=`).join('\r\n ');
}
function mailbox(address: string, name?: string | null): string {
  const display = (name ?? '').replace(/[\r\n\0]/g, ' ').trim();
  if (!display) return address;
  return printable.test(display) && !display.includes('=?') ? `"${display.replace(/["\\]/g, '\\$&')}" <${address}>` : `${encodeHeaderText(display)} <${address}>`;
}
/** RFC 2231 parameter, split into continuations so no header line approaches the 998-octet limit. */
function parameter(key: string, value: string): string {
  if (printable.test(value) && !/["\\]/.test(value) && value.length <= 70) return `${key}="${value}"`;
  const encoded = encodeURIComponent(value).replace(/['()*!]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const parts = encoded.match(/(?:%[0-9A-F]{2}|[^%]){1,20}/g) ?? [''];
  return parts.length === 1 ? `${key}*=UTF-8''${parts[0]}` : parts.map((part, index) => `${key}*${index}*=${index ? '' : "UTF-8''"}${part}`).join(';\r\n ');
}
const base64Lines = (bytes: Buffer) => (bytes.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');

export interface MimeAttachment { filename: string; contentType: string; content: Buffer }
export interface MimeMessage {
  /** Left out for a draft whose sender the mail app fills in when the user sends it. */
  from?: { address: string; name?: string | null };
  to: string[]; cc?: string[]; bcc?: string[];
  subject: string; text: string;
  inReplyTo?: string; references?: string[];
  attachments?: MimeAttachment[];
  date?: Date;
}
/** 7-bit RFC 5322 message: UTF-8 text and attachments in base64, non-ASCII headers encoded. Gmail strips Bcc on send. */
export function buildMimeMessage(message: MimeMessage): string {
  const list = (items: string[]) => items.join(',\r\n ');
  const headers = [
    ...(message.from ? [`From: ${mailbox(message.from.address, message.from.name)}`] : []),
    ...(message.to.length ? [`To: ${list(message.to)}`] : []),
    ...(message.cc?.length ? [`Cc: ${list(message.cc)}`] : []),
    ...(message.bcc?.length ? [`Bcc: ${list(message.bcc)}`] : []),
    `Subject: ${encodeHeaderText(message.subject)}`,
    `Date: ${(message.date ?? new Date()).toUTCString().replace(/GMT$/, '+0000')}`,
    ...(message.inReplyTo ? [`In-Reply-To: ${message.inReplyTo}`] : []),
    ...(message.references?.length ? [`References: ${message.references.join('\r\n ')}`] : []),
    'MIME-Version: 1.0',
  ];
  const body = Buffer.from(message.text.replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n'), 'utf8');
  const textPart = ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', base64Lines(body)];
  if (!message.attachments?.length) return [...headers, ...textPart, ''].join('\r\n');
  const boundary = `=_my-bot_${randomBytes(16).toString('hex')}`;
  const parts = [textPart.join('\r\n'), ...message.attachments.map(file => [
    `Content-Type: ${file.contentType}; ${parameter('name', file.filename)}`,
    `Content-Disposition: attachment; ${parameter('filename', file.filename)}`,
    'Content-Transfer-Encoding: base64', '', base64Lines(file.content),
  ].join('\r\n'))];
  return [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, '', ...parts.map(part => `--${boundary}\r\n${part}`), `--${boundary}--`, ''].join('\r\n');
}

// ---------- Outgoing mail inputs (every mailbox) ----------

export function safeFilename(name: string | undefined, fallback: string): string {
  const cleaned = (name ?? '').normalize('NFC').replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^[.\s]+/, '').trim().slice(0, 120);
  return cleaned || fallback;
}

export function recipients(value: unknown, label: string, required: boolean): string[] {
  if ((value === undefined || Array.isArray(value) && !value.length) && !required) return [];
  const list = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(list) || list.length > 50 || required && !list.length) throw new FeatureError(400, `${label}: 1–50개의 이메일 주소가 필요합니다.`);
  return [...new Set(list.map(item => {
    const address = typeof item === 'string' ? item.trim() : '';
    if (address.length > 254 || !ADDRESS.test(address)) throw new FeatureError(400, `${label} 주소가 올바르지 않습니다: ${address.slice(0, 80)}`);
    return address;
  }))];
}

export const mimeTypes: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', svg: 'image/svg+xml',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', ics: 'text/calendar', json: 'application/json', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  hwp: 'application/x-hwp', mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'video/mp4', mov: 'video/quicktime',
};

/** Workspace paths and `deliverable:<id>` references, resolved (and checked) by the 서류함 registry. */
export async function outgoingAttachments(context: FeatureContext, sessionId: string, value: unknown): Promise<MimeAttachment[]> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SEND_FILES) throw new FeatureError(400, `첨부 파일은 최대 ${MAX_SEND_FILES}개입니다.`);
  const registry = taskRegistry(context.store);
  let total = 0;
  const files: { filename: string; contentType: string; content: Buffer }[] = [];
  for (const reference of value) {
    if (typeof reference !== 'string') throw new FeatureError(400, '첨부 경로는 문자열이어야 합니다.');
    const outgoing = await registry.resolveOutgoing(sessionId, reference, MAX_SEND_BYTES);
    total += outgoing.bytes.length;
    if (total > MAX_SEND_BYTES) throw new FeatureError(413, '첨부 파일 합계는 20MB 이하여야 합니다.');
    const filename = safeFilename(outgoing.filename, 'attachment');
    files.push({ filename, contentType: mimeTypes[filename.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream', content: outgoing.bytes });
  }
  return files;
}
