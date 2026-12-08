/** Untrusted mail text: no control/bidi/zero-width characters, normalized newlines, bounded. */
export function sanitizeMailText(value: string, max: number): string {
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').replace(/\n{3,}/g, '\n\n').trim();
  return text.length > max ? `${text.slice(0, max)}\n…[truncated ${text.length - max} characters]` : text;
}
