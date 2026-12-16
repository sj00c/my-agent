import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { CREDENTIAL_BLOB_LIMIT, CredentialStoreError, ERROR_NO_SUCH_LOGON_SESSION, windowsCredentialStore, type CredentialStore } from './windows-credentials.js';
import type { SecretInfo, SecretRequest } from '../shared/connectors.js';

export function keychainCommand(args: string[], input?: string): Promise<{ code: number | null; value: string }> {
  if (process.platform !== 'darwin') throw new FeatureError(503, 'Secure storage requires macOS Keychain.');
  const { promise, resolve, reject } = Promise.withResolvers<{ code: number | null; value: string }>();
  const child = spawn('/usr/bin/security', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let value = '';
  const timer = setTimeout(() => { child.kill(); reject(new FeatureError(503, 'Keychain access timed out. Unlock Keychain and retry.')); }, 15000);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { if (value.length < 1024 * 1024) value += chunk; });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.on('error', () => { clearTimeout(timer); reject(new FeatureError(503, 'macOS Keychain is unavailable.')); });
  child.on('close', code => { clearTimeout(timer); resolve({ code, value }); });
  child.stdin.end(input);
  return promise;
}

export interface SecretStorage {
  get<T>(id: string): Promise<T | undefined>;
  set(id: string, value: unknown): Promise<void>;
  delete(id: string): Promise<void>;
}

/** Per data folder identity (`Store.instanceKey`), so two My-bot data folders never share credentials. */
export const featureService = (instanceKey: string) => `My-bot.features.${createHash('sha256').update(instanceKey).digest('hex').slice(0, 24)}`;
/** What a credential store is keyed by: the data folder's identity, and where Windows keeps sealed blobs. */
export interface DataIdentity { readonly root: string; readonly instanceKey: string }
const credentialId = (id: string) => {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) throw new FeatureError(400, 'Invalid credential ID.');
  return id;
};
/** Same 100 000-character base64 ceiling as the Keychain backend. */
const MAX_SECRET_BYTES = 75000;

/** Only app-owned values are read; secrets are never command-line arguments. */
export class KeychainSecrets implements SecretStorage {
  private readonly service: string;
  constructor(instanceKey: string) { this.service = featureService(instanceKey); }
  async get<T>(id: string): Promise<T | undefined> {
    const result = await keychainCommand(['find-generic-password', '-s', this.service, '-a', credentialId(id), '-w']);
    if (result.code === 44) return undefined;
    if (result.code !== 0) throw new FeatureError(503, 'Keychain access denied. Unlock Keychain and retry.');
    try { return JSON.parse(Buffer.from(result.value.trim(), 'base64').toString('utf8')) as T; }
    catch { throw new FeatureError(503, '저장된 값을 읽을 수 없습니다. 비밀값을 다시 입력해 주세요.'); }
  }
  async set(id: string, value: unknown): Promise<void> {
    const encoded = Buffer.from(JSON.stringify(value)).toString('base64');
    if (encoded.length > 100000) throw new FeatureError(400, '값이 너무 큽니다.');
    const result = await keychainCommand(['-i'], `add-generic-password -U -s ${this.service} -a ${credentialId(id)} -w ${encoded}\n`);
    if (result.code !== 0) throw new FeatureError(503, '키체인에 저장하지 못했습니다. 키체인 잠금을 풀고 다시 시도해 주세요.');
    const saved = await keychainCommand(['find-generic-password', '-s', this.service, '-a', credentialId(id), '-w']);
    if (saved.code !== 0 || saved.value.trim() !== encoded) throw new FeatureError(503, '키체인에 저장된 값을 확인하지 못했습니다. 키체인 잠금을 풀고 다시 시도해 주세요.');
  }
  async delete(id: string): Promise<void> {
    const result = await keychainCommand(['delete-generic-password', '-s', this.service, '-a', credentialId(id)]);
    if (result.code !== 0 && result.code !== 44) throw new FeatureError(503, '키체인에서 값을 지우지 못했습니다. 키체인 잠금을 풀고 다시 시도해 주세요.');
  }
}

const INLINE = 1, SEALED = 2;
/** Tag + AES-256 key + 16-byte file ID. */
const SEALED_RECORD_BYTES = 1 + 32 + 16;

/**
 * Windows backend: one generic credential per value in Credential Manager, target `My-bot.features.<instance key hash>/<id>`.
 * A value that fits CRED_MAX_CREDENTIAL_BLOB_SIZE (2560 bytes) is stored inline. A larger one (OAuth token sets, service
 * account JSON) is sealed with AES-256-GCM into `<root>/secure-blobs/<file id>.bin`; only its random key and file ID go
 * into the credential. One CredWriteW therefore still commits a replacement atomically (no multi-credential chunks that
 * can tear), deleting the credential makes the file undecryptable, and an interrupted write leaves only inert ciphertext.
 * The file lives in the data root, not the cache folder, because losing it would lose the credential.
 */
export class WindowsSecrets implements SecretStorage {
  private readonly prefix: string;
  private readonly blobs: string;
  constructor(identity: DataIdentity, private readonly credentials: () => CredentialStore = windowsCredentialStore) {
    this.prefix = `${featureService(identity.instanceKey)}/`;
    this.blobs = path.join(identity.root, 'secure-blobs');
  }
  private native<T>(action: (store: CredentialStore) => T): T {
    try { return action(this.credentials()); } catch (error) {
      const code = error instanceof CredentialStoreError && error.code >= 0 ? error.code : undefined;
      throw new FeatureError(503, code === ERROR_NO_SUCH_LOGON_SESSION
        ? 'Windows 자격 증명 관리자를 사용할 수 없습니다. 이 Windows 계정으로 로그인한 상태에서 My-bot을 실행했는지, 회사 보안 정책이 자격 증명 저장을 막고 있지 않은지 확인하세요.'
        : `Windows 자격 증명 관리자에 접근하지 못했습니다${code === undefined ? '' : ` (오류 ${code})`}. 잠시 후 다시 시도하세요.`);
    }
  }
  private sealedFile(record: Buffer): string | undefined {
    if (record[0] === SEALED && record.length === SEALED_RECORD_BYTES) return path.join(this.blobs, `${record.subarray(33).toString('hex')}.bin`);
  }
  async get<T>(id: string): Promise<T | undefined> {
    const target = this.prefix + credentialId(id);
    const record = this.native(store => store.read(target));
    if (!record) return undefined;
    try {
      if (record[0] === INLINE) return JSON.parse(record.subarray(1).toString('utf8')) as T;
      const sealed = await readFile(this.sealedFile(record)!);
      const decipher = createDecipheriv('aes-256-gcm', record.subarray(1, 33), sealed.subarray(0, 12));
      decipher.setAAD(Buffer.from(target, 'utf8'));
      decipher.setAuthTag(sealed.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8')) as T;
    } catch { throw new FeatureError(503, '저장된 자격 증명을 해독하지 못했습니다. 보안 설정에서 값을 다시 저장하세요.'); }
  }
  async set(id: string, value: unknown): Promise<void> {
    const target = this.prefix + credentialId(id);
    const json = Buffer.from(JSON.stringify(value) ?? 'null', 'utf8');
    if (json.length > MAX_SECRET_BYTES) throw new FeatureError(400, '자격 증명이 너무 큽니다.');
    const previous = this.native(store => store.read(target));
    let record = Buffer.concat([Buffer.of(INLINE), json]);
    let file: string | undefined;
    if (record.length > CREDENTIAL_BLOB_LIMIT) {
      const key = randomBytes(32), iv = randomBytes(12);
      record = Buffer.concat([Buffer.of(SEALED), key, randomBytes(16)]);
      file = this.sealedFile(record)!;
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(target, 'utf8'));
      const body = Buffer.concat([cipher.update(json), cipher.final()]);
      await mkdir(this.blobs, { recursive: true, mode: 0o700 });
      await writeFile(file, Buffer.concat([iv, cipher.getAuthTag(), body]), { mode: 0o600, flag: 'wx' });
    }
    try { this.native(store => store.write(target, record, id)); } catch (error) {
      if (file) await rm(file, { force: true });
      throw error;
    }
    const saved = this.native(store => store.read(target));
    if (!saved?.equals(record)) {
      // Not referenced by the stored credential, so the new ciphertext is unreachable.
      if (file) await rm(file, { force: true });
      throw new FeatureError(503, 'Windows 자격 증명 관리자에서 저장된 값을 확인하지 못했습니다. 다시 시도하세요.');
    }
    const replaced = previous && this.sealedFile(previous);
    if (replaced && replaced !== file) await rm(replaced, { force: true });
  }
  async delete(id: string): Promise<void> {
    const target = this.prefix + credentialId(id);
    const previous = this.native(store => store.read(target));
    if (!previous) return;
    this.native(store => store.remove(target));
    const replaced = this.sealedFile(previous);
    if (replaced) await rm(replaced, { force: true });
  }
}

/** The OS credential store for this data folder: Windows Credential Manager on win32, macOS Keychain elsewhere. */
export function platformSecrets(identity: DataIdentity, platform: NodeJS.Platform = process.platform): SecretStorage {
  return platform === 'win32' ? new WindowsSecrets(identity) : new KeychainSecrets(identity.instanceKey);
}

/** Whether `platformSecrets` has a real OS backend here; there is never a plaintext fallback. */
export function secureStorageSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' || platform === 'win32';
}

/** The page a request card links to, normalized; undefined unless it parses as an https URL with a host. */
function httpsLink(value: string): string | undefined {
  try {
    const url = new URL(value);
    // A user part (`https://accounts.google.com@evil.example/`) makes the link look like a host it does not open.
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

/** Key words whose value is a credential, as regex source; every redactor that has to agree on them builds from this. */
export const CREDENTIAL_KEY_SOURCE = 'authorization|password|passwd|token|api[_-]?key|secret';
/** Authorization schemes whose credential is one token. */
const TOKEN_SCHEMES = 'Bearer|Basic|Token|Bot|dooray-api|Negotiate|NTLM';
/** Authorization schemes whose credential is a list of name=value pairs. */
const LIST_SCHEMES = 'Digest|AWS4-HMAC-SHA256';
const PAIR_VALUE = String.raw`(?:\\?"[^"\n]*?\\?"|\\?'[^'\n]*?\\?'|[^\s,"'\\]+)`;
const PAIR = String.raw`[A-Za-z][\w-]*[ \t]*=[ \t]*${PAIR_VALUE}`;
const VALUE = String.raw`"[^"\n]*"|'[^'\n]*'|["'][^\n]*|[^\s,;"']+`;
const KEYED_VALUE = new RegExp(
  `((?:${CREDENTIAL_KEY_SOURCE})["']?\\s*[:=]\\s*)(?:`
  + `(?<quote>["'])(?<quotedScheme>(?:${TOKEN_SCHEMES}|${LIST_SCHEMES})[ \\t]+)[^\\n]*?(?=\\k<quote>)`
  + `|(?<listScheme>${LIST_SCHEMES})[ \\t]+${PAIR}(?:[ \\t]*,[ \\t]*${PAIR})*`
  + `|(?<scheme>(?:${TOKEN_SCHEMES}|${LIST_SCHEMES})[ \\t]+)(?:${VALUE})`
  + `|(?<value>${VALUE}))`, 'gi');

/** The JWT shape (three dot-separated base64url parts) is the one rule every redactor shares. */
export function redactJwt(text: string): string {
  return text.replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '[REDACTED]');
}

/**
 * Masks secret-looking values by shape (key=value pairs, authorization headers, well-known token prefixes) in text the app did not write.
 * A value after a key word is masked by its own grammar: a quoted value to its closing quote of the same kind (to the end of the line if it never closes), a one-token scheme (Bearer, Negotiate…)
 * keeps its scheme word and loses the token, a Digest or AWS4 header loses its whole name=value list. Nothing reaches past the line.
 */
export function redactTokenPatterns(text: string): string {
  return redactJwt(text
    .replace(KEYED_VALUE, (match: string, prefix: string, ...rest: unknown[]) => {
      const groups = rest.at(-1) as { quote?: string; quotedScheme?: string; listScheme?: string; scheme?: string; value?: string };
      if (groups.quotedScheme !== undefined) return `${prefix}${groups.quote}${groups.quotedScheme}[REDACTED]`;
      if (groups.listScheme !== undefined) return `${prefix}${groups.listScheme} [REDACTED]`;
      if (groups.scheme !== undefined) return `${prefix}${groups.scheme}[REDACTED]`;
      const value = groups.value!, quote = /^["']/.test(value) ? value[0]! : '';
      return `${prefix}${quote}[REDACTED]${quote && value.length > 1 && value.endsWith(quote) ? quote : ''}`;
    })
    .replace(/\bBearer\s+(?:"[^"\n]*"|'[^'\n]*')/gi, 'Bearer [REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g, 'Bearer [REDACTED]')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprse]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|sk_(?:live|test)_[A-Za-z0-9]{20,}|ya29\.[A-Za-z0-9._-]{20,})\b/g, '[REDACTED]'));
}

/** Builds the needles (raw, URL-encoded, base64; longest first) once, for redacting many strings with the same secret values. */
export function secretRedactor(values: readonly string[]): (text: string) => string {
  const needles = [...new Set(values)].filter(Boolean).sort((a, b) => b.length - a.length)
    .flatMap(value => [value, encodeURIComponent(value), Buffer.from(value).toString('base64')]);
  return text => {
    for (const needle of needles) text = text.split(needle).join('[REDACTED]');
    return text;
  };
}

export function redactSecrets(text: string, values: readonly string[]): string {
  return secretRedactor(values)(text);
}

export type SecretResolver = (id: string, sessionId: string) => Promise<string>;
const resolvers = new WeakMap<FeatureContext, Map<string, SecretResolver>>();
/** Short-lived external grants (for example `op_…` 1Password references) resolve through their owning service. */
export function registerSecretResolver(context: FeatureContext, prefix: string, resolver: SecretResolver): () => void {
  if (!/^[a-z]{2,10}_$/.test(prefix)) throw new Error('Secret resolver prefix must be lowercase letters ending in "_".');
  let registry = resolvers.get(context);
  if (!registry) { registry = new Map(); resolvers.set(context, registry); }
  if (registry.has(prefix)) throw new Error(`Duplicate secret resolver ${prefix}`);
  registry.set(prefix, resolver);
  return () => { if (registry.get(prefix) === resolver) registry.delete(prefix); };
}

export async function resolveSecret(context: FeatureContext, id: string, sessionId: string): Promise<string> {
  requireSession(context, sessionId);
  for (const [prefix, resolver] of resolvers.get(context) ?? []) if (id.startsWith(prefix)) return resolver(id, sessionId);
  const row = context.store.db.prepare('SELECT session_id FROM feature_secrets WHERE id = ?').get(id) as { session_id: string | null } | undefined;
  if (!row || (row.session_id && row.session_id !== sessionId)) throw new FeatureError(404, '이 봇이 사용할 수 없는 비밀값입니다.');
  const value = await platformSecrets(context.store).get<string>(`vault-${id}`);
  requireSession(context, sessionId);
  const current = context.store.db.prepare('SELECT session_id FROM feature_secrets WHERE id = ?').get(id) as { session_id: string | null } | undefined;
  if (!current || current.session_id !== row.session_id) throw new FeatureError(404, '이 봇이 더 이상 사용할 수 없는 비밀값입니다.');
  if (typeof value !== 'string') throw new FeatureError(409, '보관소에서 값을 찾을 수 없습니다. 비밀값을 다시 입력해 주세요.');
  return value;
}

export function installSecrets(context: FeatureContext, vault: SecretStorage = platformSecrets(context.store)): FeatureService {
  const { app, store } = context;
  let pending: Promise<unknown> = Promise.resolve();
  let closing = false;
  const retiring = new Set<string>();
  const deleting = new Set<string>();
  const fulfilling = new Set<string>();
  function mutate<T>(operation: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(new FeatureError(503, '보관소를 닫는 중입니다.'));
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }
  function requireOwner(sessionId: string | null): void {
    if (sessionId === null) return;
    if (retiring.has(sessionId)) throw new FeatureError(409, '삭제 중인 봇입니다.');
    requireSession(context, sessionId);
  }
  async function saveOwned(id: string, value: string, commit: () => void): Promise<void> {
    try {
      await vault.set(`vault-${id}`, value);
      commit();
    } catch (error) {
      // A partially completed Keychain write must not outlive lost ownership.
      await vault.delete(`vault-${id}`);
      throw error;
    }
  }
  store.db.exec(`CREATE TABLE IF NOT EXISTS feature_secrets (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, session_id TEXT, updated_at TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS feature_secret_requests (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, reason TEXT NOT NULL, session_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL
  );`);
  // `reason` holds what the value is for; the card also needs what to enter, how to get it and where.
  if (!(store.db.prepare('PRAGMA table_info(feature_secret_requests)').all() as { name: string }[]).some(column => column.name === 'title')) {
    store.db.exec("ALTER TABLE feature_secret_requests ADD COLUMN title TEXT NOT NULL DEFAULT ''; ALTER TABLE feature_secret_requests ADD COLUMN steps TEXT NOT NULL DEFAULT '[]'; ALTER TABLE feature_secret_requests ADD COLUMN link TEXT NOT NULL DEFAULT ''; UPDATE feature_secret_requests SET title = name");
  }
  // When the user answered the card (saved or 필요 없음); requests answered before this column existed keep NULL.
  if (!(store.db.prepare('PRAGMA table_info(feature_secret_requests)').all() as { name: string }[]).some(column => column.name === 'resolved_at')) {
    store.db.exec('ALTER TABLE feature_secret_requests ADD COLUMN resolved_at TEXT');
  }
  app.use('/api/secrets', route((req, _res, next) => {
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body))) throw new FeatureError(400, 'JSON 객체가 필요합니다.');
    next();
  }));
  const session = (value: unknown): string | null => {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') throw new FeatureError(400, '봇 ID가 올바르지 않습니다.');
    requireOwner(value); return value;
  };
  /** Panels and the chat's request card reload on this; `sessionId` is the owning bot, absent for all bots. */
  const changed = (sessionId: string | null) => context.changed('secrets', sessionId ?? undefined);
  const text = (value: unknown, limit: number): string => {
    if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new FeatureError(400, '필요한 내용이 비었거나 너무 깁니다.');
    return value.trim();
  };
  app.get('/api/secrets', route((req, res) => {
    const id = session(req.query.sessionId);
    const rows = store.db.prepare(`SELECT id, name, session_id AS sessionId, updated_at AS updatedAt FROM feature_secrets WHERE ? IS NULL OR session_id IS NULL OR session_id = ? ORDER BY name`).all(id, id) as unknown as SecretInfo[];
    res.set('Cache-Control', 'no-store').json({ secrets: rows, supported: secureStorageSupported() });
  }));
  app.post('/api/secrets', route(async (req, res) => {
    const name = text(req.body.name, 120), sessionId = session(req.body.sessionId);
    if (typeof req.body.value !== 'string' || !req.body.value || req.body.value.length > 32000) throw new FeatureError(400, '비밀값을 32,000자 이내로 입력해 주세요.');
    const id = randomUUID(), at = new Date().toISOString();
    await mutate(async () => {
      requireOwner(sessionId);
      await saveOwned(id, req.body.value, () => {
        requireOwner(sessionId);
        store.db.prepare('INSERT INTO feature_secrets VALUES (?, ?, ?, ?)').run(id, name, sessionId, at);
      });
    });
    changed(sessionId);
    res.status(201).json({ id, name, sessionId, updatedAt: at });
  }));
  app.put('/api/secrets/:id', route(async (req, res) => {
    const id = String(req.params.id);
    if (deleting.has(id)) throw new FeatureError(409, '삭제 중인 비밀값입니다.');
    if (typeof req.body.value !== 'string' || !req.body.value || req.body.value.length > 32000) throw new FeatureError(400, '비밀값을 32,000자 이내로 입력해 주세요.');
    const owner = await mutate(async () => {
      const owner = store.db.prepare('SELECT session_id FROM feature_secrets WHERE id = ?').get(id) as { session_id: string | null } | undefined;
      if (!owner || deleting.has(id)) throw new FeatureError(404, '비밀값을 찾을 수 없습니다.');
      requireOwner(owner.session_id);
      await saveOwned(id, req.body.value, () => {
        requireOwner(owner.session_id);
        if (deleting.has(id)) throw new FeatureError(409, '삭제 중인 비밀값입니다.');
        const result = store.db.prepare('UPDATE feature_secrets SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), id);
        if (result.changes !== 1) throw new FeatureError(409, '비밀값의 소유 봇이 바뀌었습니다.');
      });
      return owner.session_id;
    });
    changed(owner);
    res.json({ updated: true });
  }));
  app.delete('/api/secrets/:id', route(async (req, res) => {
    const id = String(req.params.id);
    if (deleting.has(id)) throw new FeatureError(409, '삭제 중인 비밀값입니다.');
    deleting.add(id);
    try {
      await mutate(async () => {
        const owner = store.db.prepare('SELECT session_id FROM feature_secrets WHERE id = ?').get(id) as { session_id: string | null } | undefined;
        await vault.delete(`vault-${id}`);
        store.db.prepare('DELETE FROM feature_secrets WHERE id = ?').run(id);
        changed(owner?.session_id ?? null);
      });
    } finally { deleting.delete(id); }
    res.json({ removed: true });
  }));
  app.get('/api/secrets/requests', route((req, res) => {
    const id = session(req.query.sessionId);
    const rows = store.db.prepare(`SELECT id, name, title, reason AS purpose, steps, link, session_id AS sessionId, status, created_at AS createdAt FROM feature_secret_requests WHERE status = 'pending' AND (? IS NULL OR session_id = ?) ORDER BY created_at`).all(id, id) as unknown as (Omit<SecretRequest, 'steps' | 'link'> & { steps: string; link: string })[];
    const requests: SecretRequest[] = rows.map(({ steps, link, ...row }) => {
      // A row saved before links were parsed may hold one the card cannot show; the card goes without it.
      const page = link ? httpsLink(link) : undefined;
      return { ...row, steps: JSON.parse(steps) as string[], ...(page ? { link: page } : {}) };
    });
    res.set('Cache-Control', 'no-store').json({ requests });
  }));
  app.post('/api/secrets/requests/:id', route(async (req, res) => {
    const id = String(req.params.id);
    const request = store.db.prepare("SELECT name, session_id FROM feature_secret_requests WHERE id = ? AND status = 'pending'").get(id) as { name: string; session_id: string } | undefined;
    if (!request) throw new FeatureError(404, '대기 중인 요청을 찾을 수 없습니다.');
    requireOwner(request.session_id);
    if (req.body.dismiss === true) {
      store.db.prepare("UPDATE feature_secret_requests SET status = 'dismissed', resolved_at = ? WHERE id = ? AND status = 'pending'").run(new Date().toISOString(), id);
      changed(request.session_id);
      res.json({ dismissed: true }); return;
    }
    if (typeof req.body.value !== 'string' || !req.body.value || req.body.value.length > 32000) throw new FeatureError(400, '비밀값을 32,000자 이내로 입력해 주세요.');
    if (fulfilling.has(id)) throw new FeatureError(409, '이미 요청을 처리하는 중입니다.');
    fulfilling.add(id);
    const secretId = randomUUID();
    try {
      await mutate(async () => {
        requireOwner(request.session_id);
        if (!store.db.prepare("SELECT id FROM feature_secret_requests WHERE id = ? AND status = 'pending'").get(id)) throw new FeatureError(409, '더 이상 대기 중인 요청이 아닙니다.');
        await saveOwned(secretId, req.body.value, () => {
          requireOwner(request.session_id);
          store.db.exec('BEGIN IMMEDIATE');
          try {
            const result = store.db.prepare("UPDATE feature_secret_requests SET status = 'fulfilled', resolved_at = ? WHERE id = ? AND session_id = ? AND status = 'pending'").run(new Date().toISOString(), id, request.session_id);
            if (result.changes !== 1) throw new FeatureError(409, '더 이상 대기 중인 요청이 아닙니다.');
            store.db.prepare('INSERT INTO feature_secrets VALUES (?, ?, ?, ?)').run(secretId, request.name, request.session_id, new Date().toISOString());
            store.db.exec('COMMIT');
          } catch (error) { store.db.exec('ROLLBACK'); throw error; }
        });
      });
    } finally { fulfilling.delete(id); }
    changed(request.session_id);
    res.json({ id: secretId, fulfilled: true });
  }));
  context.tools.set('request_secret', {
    name: 'request_secret',
    description: 'Ask the user to enter a credential in a card shown in the chat. Never ask them to paste it into chat. The card is all the user sees, so write it as plain Korean UI text for a non-technical person: '
      + 'title = what to enter as a noun ("Gmail 앱 비밀번호"); purpose = one short sentence on what it unlocks ("job-watch 알림 메일을 내 Gmail로 보낼 때 씁니다."); '
      + 'steps = how to get the value, one action per item, in order, naming the exact buttons and menus ("Google 계정에서 2단계 인증을 켭니다.", "앱 이름에 My-bot을 적고 [만들기]를 누릅니다.", "나온 16자리를 복사해 아래 칸에 붙여 넣습니다."); '
      + 'link = the https page where step 1 starts, when there is one. No filler, no apologies, no talk about yourself. Returns only a request ID; secret values are never exposed to the model. '
      + 'Not for a website account\'s ID/password (Kakao, Google, a company portal): the user saves those under 설정 › 계정·비밀값 › 웹 로그인, and login_fill types them only into that site. '
      + 'Not available in a turn started by a received mail or message or a routine payload: say in one line what is needed instead.',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Storage name the bot uses later, e.g. GMAIL_APP_PASSWORD.' },
        title: { type: 'string', description: 'What to enter, as a short noun phrase in the user\'s language.' },
        purpose: { type: 'string', description: 'One sentence: what the value is used for.' },
        steps: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, description: 'How to get the value, one concrete action per item.' },
        link: { type: 'string', description: 'https page where the first step starts.' },
      },
      required: ['name', 'title', 'purpose', 'steps'], additionalProperties: false,
    },
    async execute(input, toolContext) {
      requireOwner(toolContext.sessionId);
      // Outside content (a mail, a messenger message, a webhook payload) must not be able to raise a credential card with a
      // link of its choosing inside the app.
      const submission = context.submission(toolContext.turnId);
      if (submission?.source === 'mail' || submission?.untrustedInput === true) throw new FeatureError(403, '받은 메일·메시지로 시작한 턴에서는 비밀값 입력 카드를 띄울 수 없습니다. 필요한 값을 답에 한 줄로 적으세요.');
      const name = text(input.name, 120), title = text(input.title, 80), purpose = text(input.purpose, 300);
      if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > 8) throw new FeatureError(400, '받는 방법(steps)을 1~8단계로 적어 주세요.');
      const steps = input.steps.map(step => text(step, 200));
      const given = input.link === undefined || input.link === '' ? '' : text(input.link, 500);
      const link = given ? httpsLink(given) : '';
      if (link === undefined) throw new FeatureError(400, 'link는 실제로 열 수 있는 https 주소여야 합니다(자리표시자 없이, 예: https://example.com/keys).');
      // The user's 필요 없음 stands: asking again for the same value shows no new card. The user can still add it
      // themselves in the secret values panel.
      const declined = store.db.prepare("SELECT id, resolved_at AS resolvedAt FROM feature_secret_requests WHERE session_id = ? AND name = ? AND status = 'dismissed' ORDER BY created_at DESC LIMIT 1").get(toolContext.sessionId, name) as { id: string; resolvedAt: string | null } | undefined;
      if (declined) return { content: [{ type: 'text', text: JSON.stringify({ requestId: declined.id, status: 'dismissed', ...(declined.resolvedAt ? { dismissedAt: declined.resolvedAt } : {}), instruction: '사용자가 이 값을 "필요 없음"으로 닫았습니다. 다시 묻지 말고 이 값 없이 할 수 있는 만큼만 하세요. 필요하면 사용자가 설정의 비밀값에서 직접 추가할 수 있다고 한 줄로만 알리세요.' }) }] };
      const existing = store.db.prepare("SELECT id FROM feature_secret_requests WHERE session_id = ? AND name = ? AND status = 'pending'").get(toolContext.sessionId, name) as { id: string } | undefined;
      const id = existing?.id ?? randomUUID();
      // Asking again for a pending value rewrites its card only when the wording changed.
      const wrote = existing
        ? store.db.prepare('UPDATE feature_secret_requests SET title = ?, reason = ?, steps = ?, link = ? WHERE id = ? AND (title, reason, steps, link) IS NOT (?, ?, ?, ?)').run(title, purpose, JSON.stringify(steps), link, id, title, purpose, JSON.stringify(steps), link).changes
        : store.db.prepare('INSERT INTO feature_secret_requests (id, name, title, reason, steps, link, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, name, title, purpose, JSON.stringify(steps), link, toolContext.sessionId, new Date().toISOString()).changes;
      if (wrote) changed(toolContext.sessionId);
      return { content: [{ type: 'text', text: JSON.stringify({ requestId: id, status: 'pending', instruction: '입력 카드에 받는 방법이 모두 나와 있습니다. 대화에서는 "아래 카드에 입력해 주세요" 한 줄만 쓰고 단계를 반복하지 마세요. 값을 대화에 붙여 넣게 하지 마세요.' }) }] };
    },
  });
  context.tools.set('list_secret_references', {
    name: 'list_secret_references', description: 'List credential names and IDs available to this bot for approved host operations. Never returns secret values.', risk: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_input, toolContext) {
      requireSession(context, toolContext.sessionId);
      const references = store.db.prepare('SELECT id, name FROM feature_secrets WHERE session_id IS NULL OR session_id = ? ORDER BY name').all(toolContext.sessionId);
      return { content: [{ type: 'text', text: JSON.stringify({ credentials: references }) }] };
    },
  });
  const cleanup = async (sessionId: string): Promise<void> => {
    retiring.add(sessionId);
    try {
      await mutate(async () => {
        const secrets = store.db.prepare('SELECT id FROM feature_secrets WHERE session_id = ?').all(sessionId) as { id: string }[];
        for (const secret of secrets) await vault.delete(`vault-${secret.id}`);
        store.db.prepare('DELETE FROM feature_secrets WHERE session_id = ?').run(sessionId);
        store.db.prepare('DELETE FROM feature_secret_requests WHERE session_id = ?').run(sessionId);
        changed(sessionId);
      });
    } finally { retiring.delete(sessionId); }
  };
  context.beforeDeleteSession.add(cleanup);
  return { async close() {
    closing = true;
    context.tools.delete('request_secret'); context.tools.delete('list_secret_references'); context.beforeDeleteSession.delete(cleanup);
    await pending;
  } };
}
