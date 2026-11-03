import { FeatureError } from './feature-context.js';

/** Field kinds a credential/card provider may ask the session browser to fill. Values never leave this boundary. */
export type SecureFillKind = 'cc-number' | 'cc-exp' | 'cc-exp-month' | 'cc-exp-year' | 'cc-csc' | 'cc-name' | 'username' | 'email' | 'current-password' | 'one-time-code' | 'name' | 'street-address' | 'address-line1' | 'address-line2' | 'address-level2' | 'address-level1' | 'postal-code' | 'country' | 'tel';
export const secureFillKinds: readonly SecureFillKind[] = ['cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc', 'cc-name', 'username', 'email', 'current-password', 'one-time-code', 'name', 'street-address', 'address-line1', 'address-line2', 'address-level2', 'address-level1', 'postal-code', 'country', 'tel'];
export interface SecureFillRequest { origin: string; fields: { kind: SecureFillKind; value: string }[]; signal?: AbortSignal }
export interface SecureFillResult { filled: SecureFillKind[]; missing: SecureFillKind[] }

const loopback = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
/** Approved origin for a fill: HTTPS, or HTTP only on loopback. Returns the canonical origin string. */
export function normalizeFillOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new FeatureError(400, '승인된 출처(origin)가 올바르지 않습니다.'); }
  if (url.origin !== value.replace(/\/$/, '') || url.username || url.password) throw new FeatureError(400, '경로 없는 정확한 출처(예: https://shop.example)를 지정하세요.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname))) throw new FeatureError(400, '자동 입력은 HTTPS 출처에서만 허용됩니다.');
  return url.origin;
}
/** Exact origin equality; any parse failure (about:blank, data:, chrome:) is a mismatch. */
export function sameOrigin(approved: string, url: string): boolean {
  try { return new URL(url).origin === approved; } catch { return false; }
}
/** Frames eligible for filling: the top-level page must match, and only frames whose own origin matches are filled. */
export function fillableFrames<T extends { url: string }>(approved: string, top: string, frames: T[]): T[] {
  if (!sameOrigin(approved, top)) throw new FeatureError(409, '현재 탭의 출처가 승인한 출처와 다릅니다. 입력하지 않았습니다.');
  return frames.filter(frame => sameOrigin(approved, frame.url));
}
export function validateFillFields(fields: unknown): { kind: SecureFillKind; value: string }[] {
  if (!Array.isArray(fields) || !fields.length || fields.length > secureFillKinds.length) throw new FeatureError(400, '입력할 필드가 필요합니다.');
  const seen = new Set<string>();
  return fields.map(field => {
    if (!field || typeof field !== 'object' || !('kind' in field) || !('value' in field)) throw new FeatureError(400, '필드 형식이 올바르지 않습니다.');
    const { kind, value } = field;
    if (typeof kind !== 'string' || !secureFillKinds.includes(kind as SecureFillKind) || seen.has(kind)) throw new FeatureError(400, '지원되지 않거나 중복된 필드 종류입니다.');
    if (typeof value !== 'string' || !value || value.length > 512 || /[\0\r\n]/.test(value)) throw new FeatureError(400, `${kind} 값의 형식이 올바르지 않습니다.`);
    seen.add(kind);
    return { kind: kind as SecureFillKind, value };
  });
}

/**
 * In-page filler, kept as source text so dev transpilers cannot inject helpers into the page.
 * Re-checks the frame origin at fill time, prefers autocomplete tokens, then conservative name/label heuristics.
 * Sensitive fields are tagged so model screenshots can be refused while they still hold values.
 */
const fillBody = `
if (location.origin !== expected) return [];
const sensitive = ['cc-number', 'cc-csc', 'current-password', 'one-time-code'];
const patterns = {
  'cc-number': /card.?num|cc.?num|cardnumber|credit.?card|카드\\s*번호/,
  'cc-csc': /\\b(cvc|cvv|csc|cvn|cid)\\b|security.?code|card.?code|보안\\s*코드/,
  'cc-exp': /exp(iry|iration)?.?date|\\bexpiry\\b|mm\\s*\\/\\s*yy|유효\\s*기간|만료/,
  'cc-exp-month': /exp.*(month|\\bmm\\b)|card.?month|만료.*월/,
  'cc-exp-year': /exp.*(year|\\byy)|card.?year|만료.*(년|연)/,
  'cc-name': /name.?on.?card|card.?holder|holder.?name|cc.?name|카드.?(소유자|명의)/,
  'username': /user.?name|user.?id|login.?id|\\blogin\\b|아이디/,
  'email': /e.?mail|이메일/,
  'one-time-code': /\\botp\\b|one.?time|verification.?code|auth.?code|\\b2fa\\b|totp|인증.?(번호|코드)/,
  'name': /\\bfull.?name\\b|^name$|성명|^이름$/,
  'street-address': /street.?address|^address$|^주소$/,
  'address-line1': /address.?(line)?.?1|street|도로명/,
  'address-line2': /address.?(line)?.?2|\\bapt\\b|suite|상세.?주소/,
  'address-level2': /\\bcity\\b|\\btown\\b|도시|시.?군.?구/,
  'address-level1': /\\bstate\\b|province|region|시.?도/,
  'postal-code': /\\bzip\\b|postal|post.?code|우편/,
  'country': /country|국가/,
  'tel': /phone|\\btel\\b|mobile|전화|휴대/,
};
const visible = element => { const box = element.getBoundingClientRect(); const style = getComputedStyle(element); return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; };
const candidates = [...document.querySelectorAll('input, select, textarea')].filter(element => !element.disabled && !element.readOnly && visible(element)
  && !(element instanceof HTMLInputElement && ['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'image', 'reset', 'range', 'color'].includes(element.type)));
const describe = element => [element.name, element.id, element.getAttribute('placeholder'), element.getAttribute('aria-label'), ...[...(element.labels || [])].map(label => label.textContent)].filter(Boolean).join(' ').toLowerCase().trim();
const tokens = element => (element.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
const typeOf = element => element instanceof HTMLInputElement ? element.type : element.tagName.toLowerCase();
const compatible = (kind, element) => {
  const type = typeOf(element);
  if (kind === 'current-password') return type === 'password' && !tokens(element).includes('new-password');
  if (type === 'password') return false;
  if (kind === 'email') return type === 'email' || type === 'text';
  if (kind === 'tel') return type === 'tel' || type === 'text';
  return true;
};
const heuristic = (kind, element) => {
  if (!compatible(kind, element)) return false;
  if (kind === 'current-password') return true;
  if (kind === 'email' && typeOf(element) === 'email') return true;
  if (kind === 'tel' && typeOf(element) === 'tel') return true;
  const text = describe(element);
  if (!text || !patterns[kind] || !patterns[kind].test(text)) return false;
  if (kind === 'cc-exp' && /month|year|\\bmm\\b$|\\byy\\b$/.test(text) && !/mm\\s*\\/\\s*yy/.test(text)) return false;
  if ((kind === 'name' || kind === 'username') && /card|holder/.test(text)) return false;
  return true;
};
const assign = (element, kind, value) => {
  if (element instanceof HTMLSelectElement) {
    const norm = text => String(text).trim().toLowerCase().replace(/^0+(?=\\d)/, '');
    const wanted = norm(value), short = /^\\d{4}$/.test(wanted) ? wanted.slice(2) : null;
    const options = [...element.options];
    const option = options.find(item => norm(item.value) === wanted || norm(item.textContent || '') === wanted) || (short && options.find(item => norm(item.value) === short || norm(item.textContent || '') === short));
    if (!option) return false;
    element.value = option.value;
  } else {
    let text = value;
    if (kind === 'cc-exp-year' && element.maxLength === 2 && /^\\d{4}$/.test(text)) text = text.slice(2);
    if (element.maxLength > 0 && text.length > element.maxLength) return false;
    element.focus();
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, text);
  }
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
  element.blur();
  return true;
};
const used = new Set(), filled = [];
for (const pass of ['autocomplete', 'heuristic']) {
  for (const field of fields) {
    if (filled.includes(field.kind)) continue;
    const target = candidates.find(element => !used.has(element) && (pass === 'autocomplete' ? tokens(element).includes(field.kind) && compatible(field.kind, element) : heuristic(field.kind, element)));
    if (!target || !assign(target, field.kind, field.value)) continue;
    used.add(target); filled.push(field.kind);
    if (sensitive.includes(field.kind)) target.setAttribute('data-mybot-secret-filled', '');
  }
}
return filled;`;
// Serialized into the page by Puppeteer; never executed on the host.
export const fillInPage = new Function('expected', 'fields', fillBody) as (expected: string, fields: { kind: string; value: string }[]) => SecureFillKind[];
/** True while a tagged sensitive field in this frame still holds a value. */
export const secretsInPage = new Function("return [...document.querySelectorAll('[data-mybot-secret-filled]')].some(element => 'value' in element && element.value);") as () => boolean;
