import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService, type LocalTool, type ToolContext } from './feature-context.js';
import { registerSecretResolver } from './secrets.js';
import { maskToolText } from './approvals.js';
import { fillSecureFields, type SecureFillKind } from './computer.js';
import type { OnePasswordAccount, OnePasswordBotVault, OnePasswordGrantInfo, OnePasswordItem, OnePasswordMove, OnePasswordStatus, OnePasswordVault, SetupState } from '../shared/credentials.js';

const CLI_CANDIDATES = ['/opt/homebrew/bin/op', '/usr/local/bin/op'];
const BREW_CANDIDATES = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'];
const DESKTOP_APP = '/Applications/1Password.app';
/** Official 1Password CLI signing identity (AgileBits Team ID). */
const CLI_REQUIREMENT = 'identifier "com.1password.op" and anchor apple generic and certificate leaf[subject.OU] = "2BUA8C4S2C"';
const ID = /^[A-Za-z0-9_.-]{1,100}$/;
const GRANT_TTL_MS = 15 * 60_000;
const MAX_LIST = 5000;

interface ProcessResult { code: number | null; stdout: string; stderr: string }
function runProcess(file: string, args: string[], options: { signal: AbortSignal; timeoutMs: number; maxBytes: number; env?: NodeJS.ProcessEnv }): Promise<ProcessResult> {
  const { promise, resolve, reject } = Promise.withResolvers<ProcessResult>();
  if (options.signal.aborted) { reject(new FeatureError(499, '작업이 취소되었습니다.')); return promise; }
  const child = spawn(file, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: options.env ?? process.env });
  const stdout: Buffer[] = [];
  let bytes = 0, stderr = '', failure: Error | undefined, escalation: NodeJS.Timeout | undefined;
  const kill = (signal: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, signal); } catch { /* Already exited. */ } };
  const stop = (error: Error) => { failure ??= error; kill('SIGTERM'); escalation ??= setTimeout(() => { kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); }, 1500); };
  const abort = () => stop(new FeatureError(499, '작업이 취소되었습니다.'));
  const timer = setTimeout(() => stop(new FeatureError(504, '1Password 작업 시간이 초과되었습니다. 1Password 앱의 승인 창을 확인하세요.')), options.timeoutMs);
  options.signal.addEventListener('abort', abort, { once: true });
  child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > options.maxBytes) stop(new FeatureError(502, '1Password 출력이 허용 크기를 넘었습니다.')); else stdout.push(chunk); });
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
  child.once('error', error => { failure ??= error; });
  child.once('close', code => {
    clearTimeout(timer); clearTimeout(escalation); options.signal.removeEventListener('abort', abort);
    if (failure) reject(failure instanceof FeatureError ? failure : new FeatureError(503, '프로그램을 실행할 수 없습니다.'));
    else resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr });
  });
  return promise;
}
async function executable(candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) { try { await access(candidate, constants.X_OK); return candidate; } catch { /* Next supported location. */ } }
  return null;
}
/** Child environment: no inherited OP_* session tokens or service-account credentials; desktop-app (biometric) integration only. */
function cliEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith('OP_')) env[key] = value;
  return { ...env, OP_CACHE: 'false', OP_BIOMETRIC_UNLOCK_ENABLED: 'true', OP_LOAD_DESKTOP_APP_SETTINGS: 'false' };
}
/** stderr never contains field values, but can name items; keep it bounded and masked. */
function cliFailure(stderr: string): FeatureError {
  const line = maskToolText(stderr.replace(/^\[ERROR\]\s*\S+\s+\S+\s*/m, '').split('\n').find(Boolean)?.trim() ?? '').slice(0, 240);
  if (/authorization prompt dismissed|authorization (?:was )?denied|authorization timeout|not currently signed in|account is not signed in|session expired/i.test(stderr)) return new FeatureError(401, '1Password 앱에서 승인이 거부되었거나 만료되었습니다. 1Password를 잠금 해제하고 다시 시도하세요.');
  if (/connecting to desktop app|cannot connect to (?:the )?1password app|desktop app integration|app integration|couldn't connect/i.test(stderr)) return new FeatureError(503, '1Password 앱에 연결할 수 없습니다. 1Password 앱 > 설정 > 개발자에서 “1Password CLI와 통합”을 켜세요.');
  if (/isn't an item|isn't a vault|not found|no item|no vault|no account/i.test(stderr)) return new FeatureError(404, `1Password 항목을 찾을 수 없습니다. ${line}`.trim());
  if (/permission|not allowed|forbidden/i.test(stderr)) return new FeatureError(403, `이 1Password 계정에 권한이 없습니다. ${line}`.trim());
  return new FeatureError(502, `1Password CLI 작업에 실패했습니다. ${line}`.trim());
}

export interface CliLocation { path: string | null; version: string | null; verified: boolean; error?: string }
export interface OnePasswordCli {
  locate(signal: AbortSignal): Promise<CliLocation>;
  /** Runs `op` with the arguments; output may contain secret values and must never be logged. */
  run(args: string[], signal: AbortSignal, options?: { timeoutMs?: number; maxBytes?: number }): Promise<string>;
}
export function createOnePasswordCli(): OnePasswordCli {
  let verified: { path: string; version: string } | null = null;
  const locate = async (signal: AbortSignal): Promise<CliLocation> => {
    if (process.platform !== 'darwin') return { path: null, version: null, verified: false, error: '1Password 연결은 macOS에서만 지원합니다.' };
    const found = await executable(CLI_CANDIDATES);
    if (!found) { verified = null; return { path: null, version: null, verified: false }; }
    const resolved = await realpath(found);
    if (verified?.path === resolved) return { path: resolved, version: verified.version, verified: true };
    const signature = await runProcess('/usr/bin/codesign', ['--verify', '--strict', `-R=${CLI_REQUIREMENT}`, resolved], { signal, timeoutMs: 30_000, maxBytes: 65536 });
    if (signature.code !== 0) { verified = null; return { path: resolved, version: null, verified: false, error: '설치된 op 실행 파일이 1Password 공식 서명과 일치하지 않아 사용하지 않습니다.' }; }
    const version = await runProcess(resolved, ['--version'], { signal, timeoutMs: 15_000, maxBytes: 4096, env: cliEnvironment() });
    const text = version.stdout.trim();
    if (version.code !== 0 || !/^2\.\d{1,3}\.\d{1,3}(?:[-+][0-9A-Za-z.-]{1,64})?$/.test(text)) return { path: resolved, version: null, verified: false, error: '1Password CLI 2.x가 필요합니다.' };
    verified = { path: resolved, version: text };
    return { path: resolved, version: text, verified: true };
  };
  return {
    locate,
    async run(args, signal, options = {}) {
      const location = await locate(signal);
      if (!location.verified || !location.path) throw new FeatureError(409, location.error ?? '1Password CLI를 먼저 설치하세요.');
      const result = await runProcess(location.path, args, { signal, timeoutMs: options.timeoutMs ?? 120_000, maxBytes: options.maxBytes ?? 8 * 1024 * 1024, env: cliEnvironment() });
      if (result.code !== 0) throw cliFailure(result.stderr);
      return result.stdout;
    },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !ID.test(value)) throw new FeatureError(400, `올바른 1Password ${name} ID가 필요합니다.`);
  return value;
};
const bounded = (value: unknown, max: number): string => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max) : '';
const json = (text: string): unknown => { try { return JSON.parse(text); } catch { throw new FeatureError(502, '1Password가 올바르지 않은 응답을 반환했습니다.'); } };
function parseAccounts(value: unknown): OnePasswordAccount[] {
  if (!Array.isArray(value) || value.length > 100) throw new FeatureError(502, '1Password 계정 목록이 올바르지 않습니다.');
  return value.filter(isObject).filter(row => typeof row.account_uuid === 'string' && ID.test(row.account_uuid)).map(row => ({ accountUuid: String(row.account_uuid), email: bounded(row.email, 320), url: bounded(row.url, 300) }));
}
function parseVault(row: unknown): OnePasswordVault {
  if (!isObject(row) || typeof row.id !== 'string' || !ID.test(row.id)) throw new FeatureError(502, '1Password 보관함 응답이 올바르지 않습니다.');
  return { vaultId: row.id, name: bounded(row.name, 200) };
}
function parseVaults(value: unknown): OnePasswordVault[] {
  if (!Array.isArray(value) || value.length > MAX_LIST) throw new FeatureError(502, '1Password 보관함 목록이 올바르지 않습니다.');
  return value.map(parseVault);
}
function itemUrls(row: Record<string, unknown>): string[] {
  if (!Array.isArray(row.urls)) return [];
  return row.urls.filter(isObject).map(url => bounded(url.href, 2000)).filter(Boolean).slice(0, 20);
}
/** Metadata only: `additional_information` (often the username) and every field value are dropped. */
function parseItems(value: unknown, vaultId: string): OnePasswordItem[] {
  if (!Array.isArray(value) || value.length > MAX_LIST) throw new FeatureError(502, '1Password 항목 목록이 올바르지 않습니다.');
  return value.filter(isObject).filter(row => typeof row.id === 'string' && ID.test(row.id) && (!isObject(row.vault) || row.vault.id === vaultId)).map(row => ({
    itemId: String(row.id), vaultId, title: bounded(row.title, 300), category: bounded(row.category, 60), urls: itemUrls(row), updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
  }));
}
export type CredentialField = 'login' | 'username' | 'password' | 'one-time-code';
const FIELDS: CredentialField[] = ['login', 'username', 'password', 'one-time-code'];
interface ResolvedItem { title: string; vaultId: string; urls: string[]; values: Partial<Record<Exclude<CredentialField, 'login'>, string>> }
function parseSecretItem(value: unknown): ResolvedItem {
  if (!isObject(value) || !Array.isArray(value.fields)) throw new FeatureError(502, '1Password 항목 응답이 올바르지 않습니다.');
  const fields = value.fields.filter(isObject);
  const pick = (test: (field: Record<string, unknown>) => boolean) => { const field = fields.find(test); return typeof field?.value === 'string' && field.value ? field.value : undefined; };
  const otp = fields.find(field => String(field.type).toUpperCase() === 'OTP');
  return {
    title: bounded(value.title, 300), vaultId: isObject(value.vault) ? String(value.vault.id) : '', urls: itemUrls(value),
    values: {
      username: pick(field => field.purpose === 'USERNAME') ?? pick(field => /^(?:username|email|e-mail|user)$/i.test(String(field.label))),
      password: pick(field => field.purpose === 'PASSWORD') ?? pick(field => String(field.type).toUpperCase() === 'CONCEALED' && /^password$/i.test(String(field.label))),
      'one-time-code': typeof otp?.totp === 'string' && /^\d{6,10}$/.test(otp.totp) ? otp.totp : undefined,
    },
  };
}
function siteOrigin(value: unknown): URL {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new FeatureError(400, '대상 사이트는 https://example.com 같은 전체 주소여야 합니다.'); }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (!(url.protocol === 'https:' || url.protocol === 'http:' && local) || url.username || url.password) throw new FeatureError(400, '대상 사이트는 인증정보 없는 HTTPS 주소여야 합니다.');
  return url;
}
/** The approved target must be the item's saved website (or a subdomain of it), never an unrelated look-alike. */
function siteMatches(target: URL, urls: string[]): boolean {
  if (!urls.length) return true;
  const host = target.hostname.toLowerCase();
  return urls.some(raw => {
    let saved: string;
    try { saved = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, ''); } catch { return false; }
    return !!saved && (host === saved || host.endsWith(`.${saved}`) || host === `www.${saved}`);
  });
}

export type SecureFill = typeof fillSecureFields;
export interface OnePasswordOptions { cli?: OnePasswordCli; fill?: SecureFill }
interface Grant { id: string; sessionId: string; accountUuid: string; vaultId: string; vaultName: string; itemId: string; itemTitle: string; field: Exclude<CredentialField, 'login'>; target: string; expiresAt: number }

export function installOnePassword(context: FeatureContext, options: OnePasswordOptions = {}): FeatureService {
  const { app, store } = context;
  const db = store.db;
  const cli = options.cli ?? createOnePasswordCli();
  const fill = options.fill ?? fillSecureFields;
  const lifetime = new AbortController();
  const grants = new Map<string, Grant>();
  const moves = new Map<string, AbortController>();
  let setup: { state: SetupState; error?: string } = { state: 'idle' };
  let setupAbort: AbortController | null = null;
  let setupTask: Promise<void> | null = null;
  let mutation: Promise<unknown> = Promise.resolve();
  let closed = false;
  db.exec(`CREATE TABLE IF NOT EXISTS feature_onepassword (id INTEGER PRIMARY KEY CHECK (id = 1), account_uuid TEXT NOT NULL, email TEXT NOT NULL, url TEXT NOT NULL, connected_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS feature_onepassword_bot_vaults (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, vault_id TEXT NOT NULL, name TEXT NOT NULL, granted_at TEXT NOT NULL, PRIMARY KEY (session_id, vault_id));
    CREATE TABLE IF NOT EXISTS feature_onepassword_moves (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS feature_onepassword_uses (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, item_id TEXT NOT NULL, item_title TEXT NOT NULL, field TEXT NOT NULL, target TEXT NOT NULL, delivery TEXT NOT NULL, result TEXT NOT NULL, at TEXT NOT NULL);`);
  // Interrupted migrations stay visible and recoverable; an item that was mid-move must be checked by the user.
  for (const row of db.prepare('SELECT data FROM feature_onepassword_moves').all() as { data: string }[]) {
    const move = JSON.parse(row.data) as OnePasswordMove;
    if (move.state !== 'running') continue;
    for (const item of move.items) if (item.status === 'moving' || item.status === 'pending') { item.status = 'failed'; item.error = '앱이 재시작되어 중단되었습니다. 대상 보관함을 확인한 뒤 다시 시도하세요.'; }
    move.state = 'partial';
    db.prepare('UPDATE feature_onepassword_moves SET data = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(move), new Date().toISOString(), move.id);
  }
  const serial = <T>(work: () => Promise<T>): Promise<T> => { const next = mutation.then(work); mutation = next.catch(() => {}); return next; };
  const signal = (extra?: AbortSignal) => extra ? AbortSignal.any([lifetime.signal, extra]) : lifetime.signal;
  const connection = () => db.prepare('SELECT account_uuid AS accountUuid, email, url, connected_at AS connectedAt FROM feature_onepassword WHERE id = 1').get() as (OnePasswordAccount & { connectedAt: string }) | undefined;
  const requireConnection = () => { const current = connection(); if (!current) throw new FeatureError(409, '먼저 1Password 계정을 연결하세요.'); return current; };
  const botVaults = (sessionId: string) => db.prepare('SELECT session_id AS sessionId, vault_id AS vaultId, name, granted_at AS grantedAt FROM feature_onepassword_bot_vaults WHERE session_id = ? ORDER BY name').all(sessionId) as unknown as OnePasswordBotVault[];
  const listVaults = async (accountUuid: string, abort?: AbortSignal) => parseVaults(json(await cli.run(['vault', 'list', '--account', accountUuid, '--format=json'], signal(abort))));
  const listItems = async (accountUuid: string, vaultId: string, abort?: AbortSignal) => parseItems(json(await cli.run(['item', 'list', '--vault', vaultId, '--account', accountUuid, '--format=json'], signal(abort))), vaultId);
  const readItem = async (accountUuid: string, vaultId: string, itemId: string, abort?: AbortSignal) => {
    const item = parseSecretItem(json(await cli.run(['item', 'get', itemId, '--vault', vaultId, '--account', accountUuid, '--format=json', '--reveal'], signal(abort), { maxBytes: 1024 * 1024 })));
    if (item.vaultId !== vaultId) throw new FeatureError(409, '1Password 항목이 다른 보관함으로 이동했습니다.');
    return item;
  };
  const audit = (sessionId: string, itemId: string, itemTitle: string, field: string, target: string, delivery: string, result: string) =>
    db.prepare('INSERT INTO feature_onepassword_uses VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(randomUUID(), sessionId, itemId, itemTitle, field, target, delivery, result.slice(0, 300), new Date().toISOString());
  const saveMove = (move: OnePasswordMove) => {
    move.updatedAt = new Date().toISOString();
    db.prepare('INSERT INTO feature_onepassword_moves VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at').run(move.id, JSON.stringify(move), move.updatedAt);
    context.changed('onepassword');
  };
  const getMove = (id: string): OnePasswordMove => {
    const row = db.prepare('SELECT data FROM feature_onepassword_moves WHERE id = ?').get(id) as { data: string } | undefined;
    if (!row) throw new FeatureError(404, '이동 작업을 찾을 수 없습니다.');
    return JSON.parse(row.data) as OnePasswordMove;
  };
  const pruneGrants = () => { const now = Date.now(); for (const [id, grant] of grants) if (grant.expiresAt <= now) grants.delete(id); };
  const releaseResolver = registerSecretResolver(context, 'op_', async (id, sessionId) => {
    pruneGrants();
    const grant = grants.get(id);
    if (!grant || grant.sessionId !== sessionId) throw new FeatureError(404, '1Password 사용 승인이 없거나 만료되었습니다. 다시 요청하세요.');
    const current = connection();
    if (!current || current.accountUuid !== grant.accountUuid || !botVaults(sessionId).some(vault => vault.vaultId === grant.vaultId)) { grants.delete(id); throw new FeatureError(403, '이 봇의 1Password 보관함 권한이 철회되었습니다.'); }
    try {
      const value = (await readItem(grant.accountUuid, grant.vaultId, grant.itemId)).values[grant.field];
      if (!value) throw new FeatureError(404, '1Password 항목에 요청한 필드가 없습니다.');
      requireSession(context, sessionId);
      audit(sessionId, grant.itemId, grant.itemTitle, grant.field, grant.target, 'host-env', 'resolved');
      return value;
    } catch (error) { audit(sessionId, grant.itemId, grant.itemTitle, grant.field, grant.target, 'host-env', error instanceof Error ? error.message : 'failed'); throw error; }
  });

  app.use('/api/onepassword', route((req, _res, next) => {
    if (closed) throw new FeatureError(503, '1Password 서비스가 종료 중입니다.');
    if (['POST', 'PUT'].includes(req.method) && (!req.is('application/json') || !isObject(req.body))) throw new FeatureError(400, 'JSON 객체가 필요합니다.');
    next();
  }));
  app.get('/api/onepassword/status', route(async (_req, res) => {
    const location = await cli.locate(signal(AbortSignal.timeout(45_000))).catch((error: unknown) => ({ path: null, version: null, verified: false, error: error instanceof Error ? error.message : '확인 실패' }) as CliLocation);
    const desktopApp = await access(DESKTOP_APP).then(() => true, () => false);
    res.set('Cache-Control', 'no-store').json({
      supported: process.platform === 'darwin', cliPath: location.path, version: location.version, verified: location.verified, desktopApp,
      canInstall: Boolean(await executable(BREW_CANDIDATES)), setup, connection: connection() ?? null, ...(location.error ? { error: location.error } : {}),
    } satisfies OnePasswordStatus);
  }));
  app.post('/api/onepassword/setup', route(async (_req, res) => {
    if (setupAbort) throw new FeatureError(409, '설치가 이미 진행 중입니다.');
    if (process.platform !== 'darwin') throw new FeatureError(503, '1Password CLI 설치는 macOS에서만 지원합니다.');
    const brew = await executable(BREW_CANDIDATES);
    if (!brew) throw new FeatureError(409, 'Homebrew가 없습니다. https://developer.1password.com/docs/cli/get-started 에서 1Password CLI를 직접 설치하세요.');
    if (setupAbort) throw new FeatureError(409, '설치가 이미 진행 중입니다.');
    const controller = new AbortController(); setupAbort = controller;
    setup = { state: 'installing' };
    setupTask = (async () => {
      try {
        const result = await runProcess(brew, ['install', '--cask', '1password-cli'], { signal: signal(controller.signal), timeoutMs: 20 * 60_000, maxBytes: 1024 * 1024, env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ENV_HINTS: '1' } });
        if (result.code !== 0) throw new FeatureError(500, `Homebrew 설치 실패: ${maskToolText(result.stderr.trim().split('\n').slice(-2).join(' ')).slice(0, 400)}`);
        const location = await cli.locate(signal());
        if (!location.verified) throw new FeatureError(500, location.error ?? '설치된 1Password CLI를 확인할 수 없습니다.');
        setup = { state: 'ready' };
      } catch (error) { setup = { state: controller.signal.aborted ? 'cancelled' : 'failed', error: error instanceof Error ? error.message : '설치 실패' }; }
      finally { setupAbort = null; context.changed('onepassword'); }
    })();
    res.status(202).json({ setup });
  }));
  app.delete('/api/onepassword/setup', route((_req, res) => { const active = Boolean(setupAbort); setupAbort?.abort(); res.json({ cancelled: active }); }));
  app.get('/api/onepassword/accounts', route(async (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ accounts: parseAccounts(json(await cli.run(['account', 'list', '--format=json'], signal(), { timeoutMs: 60_000 }))) });
  }));
  app.post('/api/onepassword/connect', route(async (req, res) => {
    const accountUuid = identifier(req.body.accountUuid, '계정');
    await serial(async () => {
      const account = parseAccounts(json(await cli.run(['account', 'list', '--format=json'], signal(), { timeoutMs: 60_000 }))).find(row => row.accountUuid === accountUuid);
      if (!account) throw new FeatureError(404, '1Password 앱에 추가된 계정이 아닙니다.');
      // Listing vaults requires an authorized desktop-app session; this is the user's biometric approval.
      await listVaults(accountUuid);
      const previous = connection();
      if (previous && previous.accountUuid !== accountUuid) { db.prepare('DELETE FROM feature_onepassword_bot_vaults').run(); grants.clear(); }
      db.prepare('INSERT INTO feature_onepassword VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET account_uuid = excluded.account_uuid, email = excluded.email, url = excluded.url, connected_at = excluded.connected_at').run(account.accountUuid, account.email, account.url, new Date().toISOString());
    });
    context.changed('onepassword');
    res.json({ connection: connection() });
  }));
  app.delete('/api/onepassword/connect', route(async (_req, res) => {
    // Abort first: running migrations hold the mutation queue.
    for (const controller of moves.values()) controller.abort();
    await serial(async () => {
      const current = connection();
      db.exec('DELETE FROM feature_onepassword; DELETE FROM feature_onepassword_bot_vaults;');
      grants.clear();
      if (current) await cli.run(['signout', '--account', current.accountUuid], signal(AbortSignal.timeout(15_000))).catch(() => undefined);
    });
    context.changed('onepassword');
    res.json({ disconnected: true });
  }));
  app.get('/api/onepassword/vaults', route(async (_req, res) => { res.set('Cache-Control', 'no-store').json({ vaults: await listVaults(requireConnection().accountUuid) }); }));
  app.post('/api/onepassword/vaults', route(async (req, res) => {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw new FeatureError(400, '보관함 이름은 1–100자여야 합니다.');
    const vault = await serial(async () => {
      const { accountUuid } = requireConnection();
      if ((await listVaults(accountUuid)).some(row => row.name === name)) throw new FeatureError(409, '같은 이름의 보관함이 이미 있습니다.');
      return parseVault(json(await cli.run(['vault', 'create', name, '--account', accountUuid, '--format=json'], signal())));
    });
    context.changed('onepassword');
    res.status(201).json({ vault });
  }));
  app.get('/api/onepassword/vaults/:vaultId/items', route(async (req, res) => {
    res.set('Cache-Control', 'no-store').json({ items: await listItems(requireConnection().accountUuid, identifier(req.params.vaultId, '보관함')) });
  }));
  app.get('/api/onepassword/bots/:sessionId/vaults', route((req, res) => { const id = String(req.params.sessionId); requireSession(context, id); res.json({ vaults: botVaults(id) }); }));
  app.put('/api/onepassword/bots/:sessionId/vaults', route(async (req, res) => {
    const id = String(req.params.sessionId); requireSession(context, id);
    const raw: unknown = req.body.vaultIds;
    if (!Array.isArray(raw) || raw.length > 50) throw new FeatureError(400, 'vaultIds 배열이 필요합니다.');
    const wanted = [...new Set(raw.map(value => identifier(value, '보관함')))];
    await serial(async () => {
      const { accountUuid } = requireConnection();
      const available = new Map((await listVaults(accountUuid)).map(vault => [vault.vaultId, vault]));
      for (const vaultId of wanted) if (!available.has(vaultId)) throw new FeatureError(404, '선택한 보관함을 이 계정에서 찾을 수 없습니다.');
      requireSession(context, id);
      const at = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM feature_onepassword_bot_vaults WHERE session_id = ?').run(id);
        for (const vaultId of wanted) db.prepare('INSERT INTO feature_onepassword_bot_vaults VALUES (?, ?, ?, ?)').run(id, vaultId, available.get(vaultId)!.name, at);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      for (const [grantId, grant] of grants) if (grant.sessionId === id && !wanted.includes(grant.vaultId)) grants.delete(grantId);
    });
    context.changed('onepassword', id);
    res.json({ vaults: botVaults(id) });
  }));
  app.get('/api/onepassword/grants', route((req, res) => {
    pruneGrants();
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : null;
    const list: OnePasswordGrantInfo[] = [...grants.values()].filter(grant => !sessionId || grant.sessionId === sessionId).map(grant => ({ id: grant.id, sessionId: grant.sessionId, itemTitle: grant.itemTitle, vaultName: grant.vaultName, field: grant.field, target: grant.target, expiresAt: new Date(grant.expiresAt).toISOString() }));
    res.set('Cache-Control', 'no-store').json({ grants: list });
  }));
  app.delete('/api/onepassword/grants/:id', route((req, res) => { res.json({ revoked: grants.delete(String(req.params.id)) }); }));
  app.get('/api/onepassword/uses', route((req, res) => {
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : null;
    res.set('Cache-Control', 'no-store').json({ uses: db.prepare('SELECT id, session_id AS sessionId, item_title AS itemTitle, field, target, delivery, result, at FROM feature_onepassword_uses WHERE ? IS NULL OR session_id = ? ORDER BY at DESC LIMIT 100').all(sessionId, sessionId) });
  }));

  app.get('/api/onepassword/moves', route((_req, res) => {
    res.set('Cache-Control', 'no-store').json({ moves: (db.prepare('SELECT data FROM feature_onepassword_moves ORDER BY updated_at DESC LIMIT 20').all() as { data: string }[]).map(row => JSON.parse(row.data) as OnePasswordMove) });
  }));
  app.post('/api/onepassword/moves/preview', route(async (req, res) => {
    const fromId = identifier(req.body.fromVaultId, '원본 보관함'), toId = identifier(req.body.toVaultId, '대상 보관함');
    if (fromId === toId) throw new FeatureError(400, '서로 다른 보관함을 선택하세요.');
    const { accountUuid } = requireConnection();
    const vaults = await listVaults(accountUuid);
    const from = vaults.find(vault => vault.vaultId === fromId), to = vaults.find(vault => vault.vaultId === toId);
    if (!from || !to) throw new FeatureError(404, '보관함을 찾을 수 없습니다.');
    const items = await listItems(accountUuid, fromId);
    const at = new Date().toISOString();
    const move: OnePasswordMove = { id: randomUUID(), accountUuid, from, to, state: 'preview', items: items.map(item => ({ itemId: item.itemId, title: item.title, status: 'pending' })), createdAt: at, updatedAt: at };
    saveMove(move);
    res.status(201).json({ move });
  }));
  const runMove = async (move: OnePasswordMove, controller: AbortController) => {
    try {
      for (const item of move.items) {
        if (item.status !== 'pending') continue;
        if (controller.signal.aborted) break;
        item.status = 'moving'; delete item.error; saveMove(move);
        try {
          await cli.run(['item', 'move', item.itemId, '--current-vault', move.from.vaultId, '--destination-vault', move.to.vaultId, '--account', move.accountUuid], signal(controller.signal));
          item.status = 'moved';
        } catch (error) {
          item.status = 'failed';
          item.error = controller.signal.aborted ? '취소됨' : error instanceof Error ? error.message : '이동 실패';
        }
        saveMove(move);
      }
      const failed = move.items.some(item => item.status === 'failed'), pending = move.items.some(item => item.status === 'pending');
      move.state = controller.signal.aborted && pending ? 'cancelled' : failed || pending ? 'partial' : 'completed';
      saveMove(move);
    } finally { moves.delete(move.id); }
  };
  const startMove = (id: string, retry: boolean) => {
    const move = getMove(id);
    const current = requireConnection();
    if (current.accountUuid !== move.accountUuid) throw new FeatureError(409, '연결된 1Password 계정이 바뀌었습니다. 새 미리보기를 만드세요.');
    if (moves.has(id) || move.state === 'running') throw new FeatureError(409, '이미 진행 중입니다.');
    if (retry ? !['partial', 'cancelled'].includes(move.state) : move.state !== 'preview') throw new FeatureError(409, retry ? '실패하거나 취소된 항목만 다시 시도할 수 있습니다.' : '미리보기 상태에서만 시작할 수 있습니다.');
    if (retry) for (const item of move.items) if (item.status === 'failed' || item.status === 'pending') { item.status = 'pending'; delete item.error; }
    if (!move.items.some(item => item.status === 'pending')) throw new FeatureError(409, '이동할 항목이 없습니다.');
    move.state = 'running'; saveMove(move);
    const controller = new AbortController(); moves.set(id, controller);
    void serial(() => runMove(move, controller));
    return move;
  };
  app.post('/api/onepassword/moves/:id/start', route((req, res) => { res.status(202).json({ move: startMove(String(req.params.id), false) }); }));
  app.post('/api/onepassword/moves/:id/retry', route((req, res) => { res.status(202).json({ move: startMove(String(req.params.id), true) }); }));
  app.delete('/api/onepassword/moves/:id', route((req, res) => {
    const id = String(req.params.id);
    const active = moves.get(id);
    if (active) { active.abort(); res.json({ cancelling: true }); return; }
    getMove(id);
    db.prepare('DELETE FROM feature_onepassword_moves WHERE id = ?').run(id);
    context.changed('onepassword');
    res.json({ removed: true });
  }));

  const available = (sessionId: string) => !closed && !!connection() && botVaults(sessionId).length > 0;
  const grantedVault = (sessionId: string, vaultId: string) => {
    const vault = botVaults(sessionId).find(row => row.vaultId === vaultId);
    if (!vault) throw new FeatureError(403, '이 봇에 허용되지 않은 1Password 보관함입니다.');
    return vault;
  };
  const toolText = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
  const listTool: LocalTool = {
    name: 'onepassword_list_items', risk: 'read', available,
    description: 'List 1Password item metadata (ID, title, category, websites) in vaults the user granted to this bot. Never returns usernames, passwords, codes, or any field value.',
    inputSchema: { type: 'object', properties: { vaultId: { type: 'string' }, query: { type: 'string', maxLength: 200 } }, additionalProperties: false },
    async execute(input, tool: ToolContext) {
      requireSession(context, tool.sessionId);
      const { accountUuid } = requireConnection();
      const vaults = input.vaultId === undefined ? botVaults(tool.sessionId) : [grantedVault(tool.sessionId, identifier(input.vaultId, '보관함'))];
      const query = typeof input.query === 'string' ? input.query.toLowerCase() : '';
      const items: (OnePasswordItem & { vault: string })[] = [];
      for (const vault of vaults) for (const item of await listItems(accountUuid, vault.vaultId, tool.signal)) {
        if (!query || item.title.toLowerCase().includes(query) || item.urls.some(url => url.toLowerCase().includes(query))) items.push({ ...item, vault: vault.name });
      }
      return toolText({ items: items.slice(0, 200), truncated: items.length > 200 });
    },
  };
  const useTool: LocalTool = {
    name: 'onepassword_use_credential', risk: 'external', available,
    description: 'Request use of one 1Password credential. The approval shows the item title, vault, field, target site/environment and this bot; nothing resolves before approval. delivery "browser-fill" fills the field(s) into this bot\'s computer browser when its active tab is exactly the target origin (field "login" = username+password). delivery "host-env" returns a short-lived secretId (15 min) to pass in host_command secretEnv; the value itself is never returned. "item" must be the exact title from onepassword_list_items.',
    inputSchema: { type: 'object', required: ['itemId', 'vaultId', 'item', 'field', 'target', 'delivery'], additionalProperties: false, properties: {
      itemId: { type: 'string' }, vaultId: { type: 'string' }, item: { type: 'string', description: 'Exact item title (shown to the approver).' },
      field: { enum: FIELDS }, target: { type: 'string', description: 'browser-fill: target origin like https://example.com. host-env: the site or environment the command will use.' },
      delivery: { enum: ['browser-fill', 'host-env'] }, reason: { type: 'string', maxLength: 500 },
    } },
    prepare: input => ({ input, requireHuman: true }),
    async execute(input, tool) {
      requireSession(context, tool.sessionId);
      const current = requireConnection();
      const itemId = identifier(input.itemId, '항목'), vault = grantedVault(tool.sessionId, identifier(input.vaultId, '보관함'));
      const field = FIELDS.find(value => value === input.field);
      if (!field) throw new FeatureError(400, '지원하지 않는 필드입니다.');
      if (input.delivery !== 'browser-fill' && input.delivery !== 'host-env') throw new FeatureError(400, 'delivery는 browser-fill 또는 host-env여야 합니다.');
      const title = typeof input.item === 'string' ? input.item.trim() : '';
      // Metadata-only checks first: the approved title and website must name this exact item before anything is revealed or granted.
      const listed = (await listItems(current.accountUuid, vault.vaultId, tool.signal)).find(item => item.itemId === itemId);
      if (!listed || listed.title !== title) throw new FeatureError(409, '승인된 항목 제목이 실제 1Password 항목과 다릅니다. 목록을 다시 확인하세요.');
      if (input.delivery === 'host-env') {
        if (field === 'login') throw new FeatureError(400, 'host-env에는 username, password, one-time-code 중 하나의 필드만 사용할 수 있습니다.');
        const target = bounded(input.target, 200).trim();
        if (!target) throw new FeatureError(400, '대상 사이트 또는 환경을 지정하세요.');
        pruneGrants();
        const grant: Grant = { id: `op_${randomUUID().replaceAll('-', '')}`, sessionId: tool.sessionId, accountUuid: current.accountUuid, vaultId: vault.vaultId, vaultName: vault.name, itemId, itemTitle: title, field, target, expiresAt: Date.now() + GRANT_TTL_MS };
        grants.set(grant.id, grant);
        audit(tool.sessionId, itemId, title, field, target, 'host-env', 'granted');
        context.changed('onepassword', tool.sessionId);
        return toolText({ secretId: grant.id, expiresAt: new Date(grant.expiresAt).toISOString(), usage: 'Pass as host_command secretEnv value, e.g. {"API_TOKEN": secretId}. The value is resolved on the host only after that command is approved.' });
      }
      const target = siteOrigin(input.target);
      if (!siteMatches(target, listed.urls)) { audit(tool.sessionId, itemId, title, field, target.origin, 'browser-fill', 'site mismatch'); throw new FeatureError(403, '대상 사이트가 1Password 항목에 저장된 웹사이트와 일치하지 않아 입력하지 않았습니다.'); }
      const item = await readItem(current.accountUuid, vault.vaultId, itemId, tool.signal);
      if (item.title !== title || !siteMatches(target, item.urls)) throw new FeatureError(409, '1Password 항목이 승인 중에 변경되었습니다. 다시 요청하세요.');
      const kinds: [Exclude<CredentialField, 'login'>, SecureFillKind][] = field === 'login' ? [['username', 'username'], ['password', 'current-password']] : field === 'username' ? [['username', 'username']] : field === 'password' ? [['password', 'current-password']] : [['one-time-code', 'one-time-code']];
      const fields = kinds.filter(([source]) => item.values[source]).map(([source, kind]) => ({ kind, value: item.values[source]! }));
      if (!fields.length) throw new FeatureError(404, '1Password 항목에 요청한 필드가 없습니다.');
      requireSession(context, tool.sessionId);
      try {
        let result = await fill(context, tool.sessionId, { origin: target.origin, fields, signal: tool.signal });
        const username = item.values.username;
        if (result.missing.includes('username') && username?.includes('@')) {
          const retry = await fill(context, tool.sessionId, { origin: target.origin, fields: [{ kind: 'email', value: username }], signal: tool.signal });
          result = { filled: [...result.filled, ...retry.filled], missing: result.missing.filter(kind => kind !== 'username' || !retry.filled.includes('email')) };
        }
        audit(tool.sessionId, itemId, title, field, target.origin, 'browser-fill', `filled:${result.filled.join(',')}`);
        return toolText({ filled: result.filled, missing: result.missing, origin: target.origin, note: 'Values were typed into the page; they are not available to you. Submit the form with normal computer actions.' });
      } catch (error) { audit(tool.sessionId, itemId, title, field, target.origin, 'browser-fill', error instanceof Error ? error.message : 'failed'); throw error; }
    },
  };
  for (const tool of [listTool, useTool]) { if (context.tools.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`); context.tools.set(tool.name, tool); }
  const cleanup = (sessionId: string) => {
    for (const [id, grant] of grants) if (grant.sessionId === sessionId) grants.delete(id);
    db.prepare('DELETE FROM feature_onepassword_bot_vaults WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM feature_onepassword_uses WHERE session_id = ?').run(sessionId);
  };
  context.beforeDeleteSession.add(cleanup);
  return { async close() {
    closed = true; lifetime.abort(); setupAbort?.abort(); releaseResolver(); grants.clear();
    for (const tool of [listTool, useTool]) if (context.tools.get(tool.name) === tool) context.tools.delete(tool.name);
    context.beforeDeleteSession.delete(cleanup);
    await setupTask; await mutation;
  } };
}
