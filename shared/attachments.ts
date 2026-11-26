/**
 * Files attached to a chat message are uploaded to the bot's workspace root and named at the end of the prompt,
 * so the model knows them and a leading /skill command still applies. The UI shows them as attachments, not as text.
 */
export const attachmentHeader = 'Attached files (uploaded to the workspace root):';

export function withAttachments(text: string, names: readonly string[]): string {
  if (!names.length) return text;
  const block = `${attachmentHeader}\n${names.map(name => `- \`${name}\``).join('\n')}`;
  return text.trim() ? `${text}\n\n${block}` : block;
}

/** The typed text and the attached file names of a message made by `withAttachments`. */
export function splitAttachments(raw: string): { text: string; names: string[] } {
  // Line endings can come back as CRLF on Windows; trailing blank lines do not change the block.
  const text = raw.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  const start = text.startsWith(attachmentHeader) ? 0 : text.lastIndexOf(`\n\n${attachmentHeader}\n`) + 2;
  if (start === 1) return { text: raw, names: [] };
  const lines = text.slice(start + attachmentHeader.length + 1).split('\n');
  const names = lines.map(line => /^- `(.+)`\s*$/.exec(line)?.[1]);
  if (!names.length || names.some(name => !name)) return { text: raw, names: [] };
  return { text: text.slice(0, start).replace(/\n+$/, ''), names: names as string[] };
}

const imageExtensions = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);
export function isImageName(name: string): boolean {
  return imageExtensions.has(name.slice(name.lastIndexOf('.') + 1).toLowerCase());
}

/** One-line stand-in for previews and quotes: "사진 2장 · 파일 1개". */
export function attachmentSummary(names: readonly string[]): string {
  const images = names.filter(isImageName).length, files = names.length - images;
  return [images ? `사진 ${images}장` : '', files ? `파일 ${files}개` : ''].filter(Boolean).join(' · ');
}

/** Message text for previews: the typed text, or the attachment summary when only files were sent. */
export function messagePreviewText(text: string): string {
  const parts = splitAttachments(text);
  if (!parts.names.length) return text;
  return parts.text.trim() ? `${parts.text} (${attachmentSummary(parts.names)})` : attachmentSummary(parts.names);
}
