import { randomUUID } from 'node:crypto';
import type { Frame, Page } from 'puppeteer-core';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService, type LocalTool } from './feature-context.js';
import { platformSecrets, secureStorageSupported, type SecretStorage } from './secrets.js';
import { withComputerPage } from './computer.js';
import { fillableFrames } from './computer-fill.js';
import type { WebLoginInfo } from '../shared/credentials.js';

/** Keychain payload; never stored in SQLite, returned, logged, or shown to the model. */
interface StoredLogin { username: string; password: string }
interface LoginRow { id: string; label: string; origins: string; all_bots: number; updated_at: string }
export type LoginField = 'username' | 'password';
export interface LoginFillRequest { origin: string; username: string; password: string; submit: boolean }
export interface LoginFillResult { filled: LoginField[]; submitted: boolean }
export type LoginFiller = (context: FeatureContext, sessionId: string, signal: AbortSignal, request: LoginFillRequest) => Promise<LoginFillResult>;

const MAX_ORIGINS = 10;
const textValue = (value: unknown, name: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim()) throw new FeatureError(400, `${name}을(를) 입력하세요.`);
  if (value.length > max || /[\0\r\n]/.test(value)) throw new FeatureError(400, `${name} 형식이 올바르지 않습니다.`);
  return value;
};
/** Stored origins: the user may paste a full login URL; only its https origin is kept. */
function siteOrigin(value: unknown): string {
  let url: URL;
  try { url = new URL(String(value).trim()); } catch { throw new FeatureError(400, '사이트 주소는 https://nsso.kist.re.kr 형식이어야 합니다.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new FeatureError(400, '웹 로그인은 https:// 사이트에만 저장할 수 있습니다.');
  return url.origin;
}
function originList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/).filter(Boolean) : [];
  if (!items.length || items.length > MAX_ORIGINS) throw new FeatureError(400, `사이트 주소를 1~${MAX_ORIGINS}개 입력하세요.`);
  return [...new Set(items.map(siteOrigin))];
}
/** Tool input must already be an exact origin (no path), so the approver sees precisely where values go. */
function exactOrigin(value: unknown): string {
  const text = typeof value === 'string' ? value : '';
  try {
    const url = new URL(text);
    if (url.protocol === 'https:' && !url.username && !url.password && url.origin === text.replace(/\/$/, '')) return url.origin;
  } catch { /* Reported below. */ }
  throw new FeatureError(400, 'targetOrigin은 https://nsso.kist.re.kr 형식의 정확한 출처여야 합니다.');
}
const hintOf = (username: string): string => { const chars = [...username]; return `${chars.slice(0, chars.length > 2 ? 2 : 1).join('')}•••••`; };

// In-page code is source text so dev transpilers cannot inject helpers into the page; it runs only inside the bot browser.
const loginBody = `
if (location.origin !== expected) return null;
const visible = el => { const box = el.getBoundingClientRect(); const style = getComputedStyle(el); return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; };
const usable = el => !el.disabled && !el.readOnly && visible(el);
const tokens = el => (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
const password = [...document.querySelectorAll('input[type=password]')].find(el => usable(el) && !tokens(el).includes('new-password')) || null;
const scope = (password && password.form) || document;
const texts = [...scope.querySelectorAll('input')].filter(el => ['text', 'email', 'tel'].includes(el.type) && usable(el));
const ID = /^(j_?)?(user_?(name|id|no)?|login_?(id|name)?|id|uid|usr_?id|member_?id|mem_?id|mb_?id|account(_?id)?|e_?mail|sso_?id|emp_?(no|id)|sabun)$/i;
const named = el => ID.test(el.name || '') || ID.test(el.id || '');
const preceding = password ? texts.filter(el => el.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING) : [];
const username = texts.find(el => tokens(el).includes('username'))
  || preceding.filter(named).pop() || preceding.pop()
  || texts.find(named)
  || (!password && texts.find(el => el.type === 'email')) || null;
if (mode === 'probe') return { password: !!password, username: !!username };
const assign = (el, value) => {
  el.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
  el.blur();
  return el.value === value;
};
const filled = [];
if (username && assign(username, user)) filled.push('username');
if (password && assign(password, secret)) { filled.push('password'); password.setAttribute('data-mybot-secret-filled', ''); }
if (mode === 'submit' && filled.length) {
  const last = filled.includes('password') ? password : username;
  last.setAttribute('data-mybot-login-field', '');
  const words = el => [el.innerText, el instanceof HTMLInputElement ? el.value : '', el.getAttribute('alt'), el.getAttribute('aria-label'), el.getAttribute('title'), el.querySelector('img[alt]') && el.querySelector('img[alt]').getAttribute('alt')]
    .map(text => (text || '').replace(/\\s+/g, ' ').trim()).find(Boolean) || '';
  const LOGIN = /^(로그인|log ?in|sign ?in|submit|확인)$/i, NEXT = /^(다음|next|continue|계속)$/i, ID_HINT = /(^|[_-])(login|signin)([_-]|$)|^btn_?login|login_?btn/i;
  const looksLike = el => LOGIN.test(words(el)) || (!password && NEXT.test(words(el))) || ID_HINT.test(el.id || '') || ID_HINT.test(el.getAttribute('name') || '');
  const controls = root => [...root.querySelectorAll('button, input[type=submit], input[type=image], input[type=button], a, [role=button]')].filter(el => !el.disabled && visible(el));
  const after = el => last.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING;
  const form = last.form;
  const inForm = form ? controls(form) : [];
  const button = inForm.find(looksLike) || inForm.find(el => el instanceof HTMLInputElement ? el.type === 'submit' || el.type === 'image' : el.getAttribute('type') === 'submit')
    || (!form && (controls(document).filter(after).find(looksLike) || controls(document).find(looksLike))) || null;
  if (button) button.setAttribute('data-mybot-login-submit', '');
}
return filled;`;
const loginInPage = new Function('expected', 'user', 'secret', 'mode', loginBody) as (expected: string, user: string, secret: string, mode: string) => LoginField[] | { password: boolean; username: boolean } | null;
const clearMarks = new Function("document.querySelectorAll('[data-mybot-login-field],[data-mybot-login-submit]').forEach(el => { el.removeAttribute('data-mybot-login-field'); el.removeAttribute('data-mybot-login-submit'); });") as () => void;
const clickInPage = new Function('el', 'el.click();') as (element: Element) => void;

async function submitIn(frame: Frame): Promise<boolean> {
  const button = await frame.$('[data-mybot-login-submit]');
  const field = await frame.$('[data-mybot-login-field]');
  try {
    await frame.evaluate(clearMarks).catch(() => undefined);
    if (button) {
      try { await button.click(); } catch { await button.evaluate(clickInPage); }
      return true;
    }
    if (field) { await field.press('Enter'); return true; }
    return false;
  } finally { await Promise.all([button?.dispose(), field?.dispose()].map(item => item?.catch(() => undefined))); }
}

/**
 * Fills one login into the page when its top-level origin is exactly `request.origin`, using only same-origin frames.
 * Prefers the frame with a password field (else a username-only step of a two-step login). Values never leave the page.
 */
export async function fillLoginPage(page: Page, request: LoginFillRequest): Promise<LoginFillResult> {
  const frames = fillableFrames(request.origin, page.url(), page.frames().map(frame => ({ frame, url: frame.url() })));
  const probes = await Promise.all(frames.map(({ frame }) => frame.evaluate(loginInPage, request.origin, '', '', 'probe').catch(() => null) as Promise<{ password: boolean; username: boolean } | null>));
  const index = [probes.findIndex(probe => probe?.password), probes.findIndex(probe => probe?.username)].find(found => found >= 0);
  if (index === undefined) throw new FeatureError(404, '이 페이지에서 아이디·비밀번호 입력란을 찾지 못해 입력하지 않았습니다.');
  const frame = frames[index]!.frame;
  const filled = await frame.evaluate(loginInPage, request.origin, request.username, request.password, request.submit ? 'submit' : 'fill') as LoginField[] | null;
  if (!filled?.length) throw new FeatureError(409, '입력 중 페이지가 바뀌어 입력하지 못했습니다. 다시 시도하세요.');
  const submitted = request.submit ? await submitIn(frame) : false;
  return { filled, submitted };
}
const defaultFiller: LoginFiller = (context, sessionId, signal, request) => withComputerPage(context, sessionId, signal, page => fillLoginPage(page, request));
type SavedLoginFill = (sessionId: string, page: Page, origin: string) => Promise<LoginFillResult | null>;
const savedLoginFills = new WeakMap<FeatureContext, SavedLoginFill>();
const savedLoginChecks = new WeakMap<FeatureContext, (sessionId: string | null, origin: string) => boolean>();
/**
 * Whether a saved login visible to `sessionId` (null: only those every bot may use) lists `origin`. Reads the login list only,
 * never the Keychain, so status polling stays free of Keychain access. False when the login store is not running.
 */
export function hasSavedLogin(context: FeatureContext, sessionId: string | null, origin: string): boolean {
  return savedLoginChecks.get(context)?.(sessionId, origin) ?? false;
}
/**
 * Internal sign-in for features that call a site on the user's behalf in the bot's own browser (e.g. Dooray mail):
 * fills and submits the first saved login visible to `sessionId` whose saved origins include `origin`, into `page`
 * (already open inside the caller's page runner). No approval card: values never leave the page. Null when no such login
 * exists, the Keychain entry is missing, or the login store is not running.
 */
export async function fillSavedLogin(context: FeatureContext, sessionId: string, page: Page, origin: string): Promise<LoginFillResult | null> {
  const fill = savedLoginFills.get(context);
  return fill ? fill(sessionId, page, origin) : null;
}

export interface WebLoginOptions { vault?: SecretStorage; fill?: LoginFiller }

const GUIDANCE = 'When a login page of a saved site appears in your browser, use list_saved_logins + login_fill instead of asking the user. If no saved login matches the site, tell the user to add one in 설정 › 계정·비밀값 › 웹 로그인 (never ask for an ID or password in chat, and never type credentials with browser_type). If an OTP/2FA code, CAPTCHA or security-key prompt appears after filling, hand over to the user via the live browser screen (직접 제어) and wait.';

export function installWebLogins(context: FeatureContext, options: WebLoginOptions = {}): FeatureService {
  const { app, store } = context;
  const db = store.db;
  const vault = options.vault ?? platformSecrets(store);
  const fill = options.fill ?? defaultFiller;
  /** Masked username previews, so list polling does not read Keychain every time. */
  const hints = new Map<string, string>();
  let pending: Promise<unknown> = Promise.resolve();
  let closing = false;
  db.exec(`CREATE TABLE IF NOT EXISTS feature_web_logins (id TEXT PRIMARY KEY, label TEXT NOT NULL, origins TEXT NOT NULL, all_bots INTEGER NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS feature_web_login_bots (login_id TEXT NOT NULL REFERENCES feature_web_logins(id) ON DELETE CASCADE, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, PRIMARY KEY(login_id, session_id));`);
  const mutate = <T>(operation: () => Promise<T>): Promise<T> => {
    if (closing) return Promise.reject(new FeatureError(503, '웹 로그인 저장소가 종료 중입니다.'));
    const result = pending.then(operation); pending = result.catch(() => {}); return result;
  };
  const getRow = (id: string) => db.prepare('SELECT * FROM feature_web_logins WHERE id = ?').get(id) as unknown as LoginRow | undefined;
  const visible = (sessionId: string) => db.prepare(`SELECT * FROM feature_web_logins l WHERE l.all_bots = 1 OR EXISTS (SELECT 1 FROM feature_web_login_bots b WHERE b.login_id = l.id AND b.session_id = ?) ORDER BY label`).all(sessionId) as unknown as LoginRow[];
  const allBotLogins = () => db.prepare('SELECT * FROM feature_web_logins WHERE all_bots = 1').all() as unknown as LoginRow[];
  const originsOf = (row: LoginRow) => JSON.parse(row.origins) as string[];
  const botList = (value: unknown): string[] => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 200 || !value.every(item => typeof item === 'string')) throw new FeatureError(400, 'botIds는 봇 ID 목록이어야 합니다.');
    for (const id of value) requireSession(context, id);
    return [...new Set(value as string[])];
  };
  const publicLogin = async (row: LoginRow): Promise<WebLoginInfo> => {
    let usernameHint = hints.get(row.id);
    if (usernameHint === undefined) {
      const stored = await vault.get<StoredLogin>(`login-${row.id}`).catch(() => undefined);
      usernameHint = stored?.username ? hintOf(stored.username) : '';
      if (stored) hints.set(row.id, usernameHint);
    }
    const botIds = (db.prepare('SELECT session_id FROM feature_web_login_bots WHERE login_id = ? ORDER BY session_id').all(row.id) as { session_id: string }[]).map(bot => bot.session_id);
    return { id: row.id, label: row.label, origins: originsOf(row), allBots: !!row.all_bots, botIds, usernameHint, updatedAt: row.updated_at };
  };
  const setBots = (id: string, all: boolean, bots: string[]) => {
    db.prepare('DELETE FROM feature_web_login_bots WHERE login_id = ?').run(id);
    if (!all) { const insert = db.prepare('INSERT INTO feature_web_login_bots VALUES (?, ?)'); for (const bot of bots) insert.run(id, bot); }
  };
  const transaction = (work: () => void) => {
    db.exec('BEGIN IMMEDIATE');
    try { work(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
  };

  app.use('/api/web-logins', route((req, _res, next) => {
    if (['POST', 'PUT'].includes(req.method) && (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body))) throw new FeatureError(400, 'JSON 객체가 필요합니다.');
    next();
  }));
  app.get('/api/web-logins', route(async (_req, res) => {
    const rows = db.prepare('SELECT * FROM feature_web_logins ORDER BY label').all() as unknown as LoginRow[];
    res.set('Cache-Control', 'no-store').json({ logins: await Promise.all(rows.map(publicLogin)), supported: secureStorageSupported() });
  }));
  app.post('/api/web-logins', route(async (req, res) => {
    const label = textValue(req.body.label, '이름', 60).trim(), origins = originList(req.body.origins), bots = botList(req.body.botIds);
    const secret: StoredLogin = { username: textValue(req.body.username, '아이디', 256), password: textValue(req.body.password, '비밀번호', 512) };
    const id = randomUUID(), at = new Date().toISOString();
    await mutate(async () => {
      await vault.set(`login-${id}`, secret);
      try {
        transaction(() => {
          db.prepare('INSERT INTO feature_web_logins VALUES (?, ?, ?, ?, ?)').run(id, label, JSON.stringify(origins), bots.length ? 0 : 1, at);
          setBots(id, !bots.length, bots);
        });
      } catch (error) { await vault.delete(`login-${id}`).catch(() => undefined); throw error; }
      hints.set(id, hintOf(secret.username));
    });
    context.changed('web-logins');
    res.status(201).json({ login: await publicLogin(getRow(id)!) });
  }));
  app.put('/api/web-logins/:id', route(async (req, res) => {
    const id = String(req.params.id);
    await mutate(async () => {
      const row = getRow(id);
      if (!row) throw new FeatureError(404, '웹 로그인을 찾을 수 없습니다.');
      const label = req.body.label === undefined ? row.label : textValue(req.body.label, '이름', 60).trim();
      const origins = req.body.origins === undefined ? originsOf(row) : originList(req.body.origins);
      const bots = req.body.botIds === undefined ? undefined : botList(req.body.botIds);
      const replaceUser = typeof req.body.username === 'string' && req.body.username !== '', replacePassword = typeof req.body.password === 'string' && req.body.password !== '';
      if (replaceUser || replacePassword) {
        const stored = await vault.get<StoredLogin>(`login-${id}`);
        if (!stored && !(replaceUser && replacePassword)) throw new FeatureError(409, '보안 저장소에서 로그인 정보를 찾을 수 없습니다. 아이디와 비밀번호를 모두 다시 입력하세요.');
        const next: StoredLogin = {
          username: replaceUser ? textValue(req.body.username, '아이디', 256) : stored!.username,
          password: replacePassword ? textValue(req.body.password, '비밀번호', 512) : stored!.password,
        };
        await vault.set(`login-${id}`, next);
        hints.set(id, hintOf(next.username));
      }
      transaction(() => {
        const result = db.prepare('UPDATE feature_web_logins SET label = ?, origins = ?, all_bots = COALESCE(?, all_bots), updated_at = ? WHERE id = ?')
          .run(label, JSON.stringify(origins), bots === undefined ? null : bots.length ? 0 : 1, new Date().toISOString(), id);
        if (result.changes !== 1) throw new FeatureError(409, '웹 로그인이 삭제되었습니다.');
        if (bots !== undefined) setBots(id, !bots.length, bots);
      });
    });
    context.changed('web-logins');
    res.json({ login: await publicLogin(getRow(id)!) });
  }));
  app.delete('/api/web-logins/:id', route(async (req, res) => {
    const id = String(req.params.id);
    await mutate(async () => {
      if (!getRow(id)) throw new FeatureError(404, '웹 로그인을 찾을 수 없습니다.');
      await vault.delete(`login-${id}`);
      db.prepare('DELETE FROM feature_web_logins WHERE id = ?').run(id);
      hints.delete(id);
    });
    context.changed('web-logins');
    res.json({ removed: true });
  }));

  const listTool: LocalTool = {
    name: 'list_saved_logins', risk: 'read', available: () => !closing,
    description: `List saved website logins this bot may use: ID, label and the exact https origins where each may be filled. IDs and passwords are never available to you. ${GUIDANCE}`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_input, tool) {
      requireSession(context, tool.sessionId);
      const logins = visible(tool.sessionId).map(row => ({ id: row.id, label: row.label, origins: originsOf(row) }));
      return { content: [{ type: 'text', text: JSON.stringify(logins.length ? { logins } : { logins, note: 'No saved logins. Ask the user to add one in 설정 › 계정·비밀값 › 웹 로그인; never ask for passwords in chat.' }) }] };
    },
  };
  const fillTool: LocalTool = {
    name: 'login_fill', risk: 'external', available: sessionId => !closing && visible(sessionId).length > 0,
    description: `Fill a saved website login (ID + password) into the login form open in this bot's own browser. The values go straight into the page; you never see them. Refused unless the active tab's origin is exactly targetOrigin and targetOrigin is one of the login's saved origins. "login" must repeat the exact label from list_saved_logins so the approver sees which login is used. submit: true presses the login button (or Enter in the password field). Returns only which fields were filled and whether it submitted. Check the result with browser_read afterwards. ${GUIDANCE}`,
    inputSchema: { type: 'object', required: ['loginId', 'login', 'targetOrigin'], additionalProperties: false, properties: {
      loginId: { type: 'string' }, login: { type: 'string', description: 'Exact label from list_saved_logins.' },
      targetOrigin: { type: 'string', description: 'Origin of the login page open in the active tab, e.g. https://nsso.kist.re.kr' },
      submit: { type: 'boolean', default: false, description: 'Press the login button after filling.' },
    } },
    prepare: input => ({ input, requireHuman: true }),
    async execute(input, tool) {
      requireSession(context, tool.sessionId);
      const row = typeof input.loginId === 'string' ? getRow(input.loginId) : undefined;
      if (!row || !visible(tool.sessionId).some(entry => entry.id === row.id)) throw new FeatureError(404, '이 봇이 사용할 수 있는 웹 로그인이 아닙니다. list_saved_logins로 확인하세요.');
      if (input.login !== row.label) throw new FeatureError(409, '승인된 로그인 이름이 실제 항목과 다릅니다. list_saved_logins로 다시 확인하세요.');
      const origin = exactOrigin(input.targetOrigin);
      if (!originsOf(row).includes(origin)) throw new FeatureError(403, '이 로그인은 해당 사이트에 저장되지 않았습니다. 입력하지 않았습니다.');
      if (input.submit !== undefined && typeof input.submit !== 'boolean') throw new FeatureError(400, 'submit은 true 또는 false여야 합니다.');
      const stored = await vault.get<StoredLogin>(`login-${row.id}`);
      if (!stored?.username || !stored.password) throw new FeatureError(409, '보안 저장소에서 로그인 정보를 찾을 수 없습니다. 설정 › 계정·비밀값 › 웹 로그인에서 다시 저장하세요.');
      requireSession(context, tool.sessionId);
      tool.signal.throwIfAborted();
      const result = await fill(context, tool.sessionId, tool.signal, { origin, username: stored.username, password: stored.password, submit: input.submit === true });
      const filled = result.filled.filter((kind): kind is LoginField => kind === 'username' || kind === 'password');
      return { content: [{ type: 'text', text: JSON.stringify({ filled, submitted: result.submitted === true }) }] };
    },
  };
  for (const tool of [listTool, fillTool]) { if (context.tools.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`); context.tools.set(tool.name, tool); }
  savedLoginChecks.set(context, (sessionId, origin) => (sessionId ? visible(sessionId) : allBotLogins()).some(entry => originsOf(entry).includes(origin)));
  savedLoginFills.set(context, async (sessionId, page, origin) => {
    if (closing) return null;
    const row = visible(sessionId).find(entry => originsOf(entry).includes(origin));
    const stored = row ? await vault.get<StoredLogin>(`login-${row.id}`).catch(() => undefined) : undefined;
    if (!stored?.username || !stored.password) return null;
    return fillLoginPage(page, { origin, username: stored.username, password: stored.password, submit: true });
  });
  return { async close() {
    closing = true; savedLoginFills.delete(context); savedLoginChecks.delete(context);
    for (const tool of [listTool, fillTool]) if (context.tools.get(tool.name) === tool) context.tools.delete(tool.name);
    await pending;
  } };
}
