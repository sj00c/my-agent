import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { access, chmod, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import xterm from '@xterm/headless';
import type { OAuthStatus, Provider, ProviderReadiness } from '../shared/types.js';
import { windowsCredentialStore, type CredentialStore } from './windows-credentials.js';
import { findWindowsExecutable, killWindowsTree, spawnPseudoConsole, windowsLaunch, windowsLoginEnvironment, type PseudoConsole } from './windows-process.js';

const AUTH_LIMIT = 128 * 1024;
const LOGIN_TIMEOUT = 10 * 60 * 1000;
const CLAUDE_TERMINAL_COLUMNS = 8192;
const CLAUDE_TERMINAL_ROWS = 40;
const STORED = 'OAuth 자격정보가 저장되어 있습니다. 구독 권한과 유효성은 실제 실행 시 확인됩니다.';
const HOST = '기존 Codex ChatGPT OAuth 로그인을 읽기 전용으로 사용합니다. 유효성은 실제 실행 시 확인됩니다.';
const MISSING = '공식 CLI의 브라우저 OAuth 로그인으로 연결하세요. API 키는 사용하지 않습니다.';

export class AuthError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

interface CodexCredential { raw: string; secrets: string[] }
export function parseCodexCredential(raw: string): CodexCredential | undefined {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.OPENAI_API_KEY || (value.auth_mode !== undefined && value.auth_mode !== 'chatgpt')) return;
    const tokens = value.tokens as Record<string, unknown> | undefined;
    if (!tokens || typeof tokens !== 'object' || typeof tokens.access_token !== 'string' || tokens.access_token.length < 20 || /\s/.test(tokens.access_token)) return;
    const secrets = ['access_token', 'refresh_token', 'id_token'].flatMap(key => typeof tokens[key] === 'string' && tokens[key] ? [tokens[key] as string] : []);
    return { raw, secrets };
  } catch { return; }
}

function readPrivateFile(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > AUTH_LIMIT) return;
    return readFileSync(fd, 'utf8');
  } catch { return; } finally { if (fd !== undefined) closeSync(fd); }
}

// Both the host and runner redact the real credential values, not just variable
// names. Retain earlier values when a session's SDK rotates its OAuth tokens.
export function credentialRedactor(initial: string[], refreshedFile?: string): (text: string) => string {
  const secrets = new Set(initial);
  let ordered = [...secrets].sort((a, b) => b.length - a.length);
  let stamp = '';
  return text => {
    const previousSize = secrets.size;
    if (refreshedFile) {
      try {
        const info = lstatSync(path.dirname(refreshedFile)).isDirectory() ? statSync(refreshedFile) : undefined;
        if (!info) throw new Error('Session credential directory must not be a symlink.');
        const next = `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
        if (next !== stamp) {
          const raw = readPrivateFile(refreshedFile);
          const credential = raw && parseCodexCredential(raw);
          if (credential) { for (const secret of credential.secrets) secrets.add(secret); stamp = next; }
        }
      } catch { /* The SDK may be atomically replacing its credential file. */ }
    }
    if (secrets.size !== previousSize) ordered = [...secrets].sort((a, b) => b.length - a.length);
    for (const secret of ordered) text = text.replaceAll(secret, '[REDACTED]');
    return text.replace(/sk-ant-oat01-[A-Za-z0-9_-]+/g, '[REDACTED]');
  };
}

export function authorizationUrl(provider: Provider, transcript: string): string | undefined {
  const clean = stripVTControlCharacters(transcript);
  let found: string | undefined;
  for (const match of clean.matchAll(/https:\/\/[^\s<>"']+(?=[\s<>"'])/g)) {
    try {
      const url = new URL(match[0]);
      const allowed = provider === 'claude'
        ? url.hostname === 'claude.com' && url.pathname === '/cai/oauth/authorize'
        : url.hostname === 'auth.openai.com' && ['/oauth/authorize', '/authorize'].includes(url.pathname);
      if (!allowed || url.port || url.username || url.password || url.hash || url.href.length > 16384) continue;
      if (url.searchParams.get('response_type') !== 'code' || !url.searchParams.get('client_id') || !url.searchParams.get('state') || !url.searchParams.get('code_challenge')) continue;
      if (['access_token', 'refresh_token', 'id_token'].some(key => url.searchParams.has(key))) continue;
      const codes = url.searchParams.getAll('code');
      // Claude's manual approval screen uses code=true, not an authorization code.
      if (codes.length && (provider !== 'claude' || codes.length !== 1 || codes[0] !== 'true')) continue;
      found = url.href;
    } catch { /* Only a complete, official authorization URL may leave this module. */ }
  }
  return found;
}

export async function completedClaudeToken(transcript: string): Promise<string | undefined> {
  // CLI output is a terminal repaint stream, not newline-delimited text.
  // Keep its cursor/erase history and wait for the decoder before inspecting it.
  const terminal = new xterm.Terminal({
    cols: CLAUDE_TERMINAL_COLUMNS, rows: CLAUDE_TERMINAL_ROWS,
    scrollback: CLAUDE_TERMINAL_ROWS, allowProposedApi: true,
  });
  try {
    await new Promise<void>(resolve => terminal.write(transcript, resolve));
    const buffer = terminal.buffer.active;
    const candidates = new Set<string>();
    let token: string | undefined;
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i)!.translateToString(true).trim();
      // setup-token's success block encloses the entire token, including any
      // wrapped rows. A token-shaped fragment without its footer is incomplete.
      if (line.startsWith('Your OAuth token (valid for ') && line.endsWith('):')) {
        token = '';
      } else if (token !== undefined) {
        if (line === "Store this token securely. You won't be able to see it again.") {
          if (/^sk-ant-oat01-[A-Za-z0-9_-]{40,4096}$/.test(token)) candidates.add(token);
          token = undefined;
        } else {
          token += line;
        }
      }
    }
    return candidates.size === 1 ? [...candidates][0] : undefined;
  } finally {
    terminal.dispose();
  }
}

// No raw stderr or rejected child-process error objects escape this helper.
// This also keeps Keychain command input/output out of logs and HTTP errors.
function privateCommand(command: string, args: string[], input?: string, timeout = 10000): Promise<{ code: number | null; stdout: string }> {
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; stdout: string }>();
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let settled = false;
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  const finish = (code: number | null) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ code, stdout }); } };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { if (stdout.length + chunk.length <= AUTH_LIMIT) stdout += chunk; else child.kill('SIGKILL'); });
  child.stderr.resume();
  child.stdin.on('error', () => { /* Exit status is the only public failure signal. */ });
  child.once('error', () => finish(null));
  child.once('close', finish);
  child.stdin.end(input);
  return promise;
}

/** Streams a login child's output to `collect`; resolves with its exit code (null when it could not start). */
function childExit(child: ChildProcessWithoutNullStreams, collect: (chunk: string) => void): Promise<number | null> {
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', collect); child.stderr.on('data', collect);
  child.stdin.on('error', () => { /* The private child exit determines login status. */ });
  const exit = Promise.withResolvers<number | null>();
  child.once('error', () => exit.resolve(null)); child.once('close', exit.resolve);
  return exit.promise;
}

/** The official `claude` / `codex` CLI the login flow runs: PATH on macOS/Linux, PATH + installer folders on Windows. */
/**
 * The official CLI for a login: an installed one on PATH first, else the one the agent SDKs ship (the Claude Agent SDK
 * and the Codex SDK each carry the full CLI binary for this platform), so a fresh PC logs in without installing either.
 */
export async function findAgentCli(name: string, platform: NodeJS.Platform, arch: string = process.arch): Promise<string | undefined> {
  if (platform === 'win32') return findWindowsExecutable(name, process.env) ?? bundledAgentCli(name, platform, arch);
  for (const directory of (process.env.PATH || '/usr/bin:/bin').split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, name);
    try { await access(candidate, constants.X_OK); if (statSync(candidate).isFile()) return candidate; } catch { /* Try the next PATH entry. */ }
  }
  return bundledAgentCli(name, platform, arch);
}

/** Codex platform packages are keyed by Rust target triple (as in @openai/codex-sdk's own lookup). */
const CODEX_TARGETS: Record<string, string> = {
  'darwin-arm64': 'aarch64-apple-darwin', 'darwin-x64': 'x86_64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl',
};

/** The CLI binary inside the installed agent SDK for this platform, or undefined when it is not installed. */
export function bundledAgentCli(name: string, platform: NodeJS.Platform, arch: string): string | undefined {
  const exe = platform === 'win32' ? '.exe' : '';
  try {
    if (name === 'claude') {
      const sdk = createRequire(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
      const file = path.join(path.dirname(sdk.resolve(`@anthropic-ai/claude-agent-sdk-${platform}-${arch}/package.json`)), `claude${exe}`);
      return statSync(file).isFile() ? file : undefined;
    }
    if (name === 'codex') {
      const target = CODEX_TARGETS[`${platform}-${arch}`];
      if (!target) return undefined;
      const codex = createRequire(createRequire(import.meta.resolve('@openai/codex-sdk')).resolve('@openai/codex/package.json'));
      const file = path.join(path.dirname(codex.resolve(`@openai/codex-${platform}-${arch}/package.json`)), 'vendor', target, 'bin', `codex${exe}`);
      return statSync(file).isFile() ? file : undefined;
    }
  } catch { /* The SDK or its platform package is not installed. */ }
  return undefined;
}

async function privateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

export type RunCredential =
  | { provider: 'claude'; token: string; secrets: string[]; dispose(): Promise<void> }
  | { provider: 'codex'; authFile: string; secrets: string[]; dispose(): Promise<void> };

export interface CodexAccess { accessToken: string; accountId: string; expiresAt?: number; secrets: string[] }
const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined;
const nonEmpty = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
function jwtClaims(token: string): Record<string, unknown> | undefined {
  try { return objectOf(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))); } catch { return; }
}
function codexBearer(raw: string): CodexAccess | undefined {
  const credential = parseCodexCredential(raw);
  if (!credential) return;
  const tokens = objectOf(objectOf(JSON.parse(raw))?.tokens);
  const accessToken = nonEmpty(tokens?.access_token);
  if (!tokens || !accessToken) return;
  const claims = jwtClaims(accessToken);
  const accountId = nonEmpty(objectOf(claims?.['https://api.openai.com/auth'])?.chatgpt_account_id) ?? nonEmpty(tokens.account_id);
  if (!accountId) return;
  const exp = claims?.exp;
  return { accessToken, accountId, expiresAt: typeof exp === 'number' ? exp * 1000 : undefined, secrets: credential.secrets };
}

interface Attempt {
  id: string;
  provider: Provider;
  state: OAuthStatus['state'];
  message: string;
  requiresCode: boolean;
  authorizationUrl?: string;
  child?: ChildProcessWithoutNullStreams;
  /** Windows: `claude setup-token` runs in a ConPTY pseudo console instead of a child with pipes. */
  console?: PseudoConsole;
  transcript: string;
  inputOffset: number;
  cancelled: boolean;
  committing: boolean;
  finished: boolean;
  done: Promise<void>;
  finish(): void;
  stop?: Promise<void>;
  killing?: Promise<void>;
  directory: string;
  processes: Map<number, number>;
  deadline?: NodeJS.Timeout;
  tracker?: NodeJS.Timeout;
  /** What `announce` last reported. */
  shown?: string;
}

export interface AuthPlatform {
  platform?: NodeJS.Platform;
  /** Windows Credential Manager; injected by tests. */
  credentials?: () => CredentialStore;
  /** `Store.instanceKey`: names the Claude login item, so moving the data folder keeps the login. */
  instanceKey: string;
  /**
   * A sign-in moved on: `progress` while an attempt runs (started, browser page ready, code wanted), `settled` once it
   * ended or the provider was disconnected, which is when `configured` can have changed.
   */
  onChange?: (provider: Provider, change: 'progress' | 'settled') => void;
}

/** Keychain / Credential Manager service holding the Claude login of the data folder identified by `instanceKey`. */
export const claudeOAuthService = (instanceKey: string): string => `agent-desk.claude-oauth.${createHash('sha256').update(instanceKey).digest('hex').slice(0, 24)}`;

export class AuthManager {
  private readonly directory: string;
  private readonly codexHome: string;
  private readonly hostAuthFile: string | undefined;
  private readonly service: string;
  private readonly attempts = new Map<Provider, Attempt>();
  private readonly disconnecting = new Set<Provider>();
  private closed = false;
  private readonly platform: NodeJS.Platform;
  private readonly credentials: () => CredentialStore;
  private readonly onChange: NonNullable<AuthPlatform['onChange']>;

  constructor(root: string, private readonly running: (provider: Provider) => boolean, private readonly states: (provider: Provider) => string[], options: AuthPlatform) {
    this.directory = path.join(root, 'auth');
    this.codexHome = path.join(this.directory, 'codex');
    this.hostAuthFile = process.env.AGENT_DESK_CODEX_AUTH_FILE === 'none' ? undefined : path.resolve(process.env.AGENT_DESK_CODEX_AUTH_FILE || path.join(homedir(), '.codex', 'auth.json'));
    this.service = claudeOAuthService(options.instanceKey);
    this.platform = options.platform ?? process.platform;
    this.credentials = options.credentials ?? windowsCredentialStore;
    this.onChange = options.onChange ?? (() => undefined);
  }

  /** Reports an attempt once per visible change; the CLI output handler runs for every chunk. */
  private announce(attempt: Attempt): void {
    const shown = [attempt.state, attempt.requiresCode, attempt.authorizationUrl ?? '', attempt.message, attempt.finished].join('\n');
    if (shown === attempt.shown) return;
    attempt.shown = shown;
    this.onChange(attempt.provider, attempt.finished ? 'settled' : 'progress');
  }

  private marker(provider: Provider): string { return path.join(this.directory, `${provider}.disconnected`); }

  private codexSource(): { file: string; credential: CodexCredential; local: boolean } | undefined {
    if (existsSync(this.marker('codex'))) return;
    const owned = path.join(this.codexHome, 'auth.json');
    const file = existsSync(owned) ? owned : this.hostAuthFile;
    if (!file) return;
    const raw = readPrivateFile(file);
    const credential = raw && parseCodexCredential(raw);
    if (credential) return { file, credential, local: file !== owned };
  }

  private claudeAccount(): string | undefined {
    const account = readPrivateFile(path.join(this.directory, 'claude-account'))?.trim();
    return account && /^oauth-[0-9a-f-]{36}$/.test(account) ? account : undefined;
  }

  /** Windows Credential Manager target; the service scopes it to this data root like the Keychain service. */
  private claudeTarget(account: string): string { return `${this.service}/${account}`; }

  private async claudeStored(): Promise<boolean> {
    if (existsSync(this.marker('claude'))) return false;
    const account = this.claudeAccount();
    if (this.platform === 'win32') {
      try { return Boolean(account && this.credentials().read(this.claudeTarget(account))); } catch { return false; }
    }
    if (this.platform !== 'darwin') return false;
    return Boolean(account && (await privateCommand('/usr/bin/security', ['find-generic-password', '-a', account, '-s', this.service])).code === 0);
  }

  private async claudeToken(): Promise<string | undefined> {
    if (existsSync(this.marker('claude'))) return;
    const account = this.claudeAccount();
    if (!account) return;
    let token: string | undefined;
    if (this.platform === 'win32') {
      try { token = this.credentials().read(this.claudeTarget(account))?.toString('utf8'); } catch { return; }
    } else if (this.platform === 'darwin') {
      const result = await privateCommand('/usr/bin/security', ['find-generic-password', '-a', account, '-s', this.service, '-w']);
      if (result.code === 0) token = result.stdout.trim();
    }
    if (token && /^sk-ant-oat01-[A-Za-z0-9_-]{40,4096}$/.test(token)) return token;
  }

  /** Removes one stored Claude token; failures are ignored like the Keychain delete they mirror. */
  private async deleteClaudeToken(account: string): Promise<void> {
    if (this.platform === 'win32') { try { this.credentials().remove(this.claudeTarget(account)); } catch { /* Disconnect sweeps leftovers. */ } return; }
    await privateCommand('/usr/bin/security', ['delete-generic-password', '-a', account, '-s', this.service]);
  }

  async status(provider: Provider): Promise<OAuthStatus> {
    const [cli, configured] = await Promise.all([findAgentCli(provider, this.platform), provider === 'claude' ? this.claudeStored() : Promise.resolve(Boolean(this.codexSource()))]);
    const supported = provider !== 'claude' || this.platform === 'darwin' || this.platform === 'win32';
    const attempt = this.attempts.get(provider);
    return {
      provider, configured, canLogin: Boolean(cli) && supported && !this.closed,
      state: attempt?.state ?? (configured ? 'connected' : 'idle'),
      message: attempt?.message ?? (!supported ? 'Claude 구독 OAuth는 macOS 또는 Windows와 공식 Claude CLI가 필요합니다.' : configured ? (provider === 'codex' && this.codexSource()?.local ? HOST : STORED) : !cli ? `공식 ${provider === 'claude' ? 'Claude' : 'Codex'} CLI를 설치한 후 다시 시도하세요.` : MISSING),
      requiresCode: attempt?.requiresCode ?? false,
      ...(attempt ? { attemptId: attempt.id } : {}),
      ...(attempt?.authorizationUrl ? { authorizationUrl: attempt.authorizationUrl } : {}),
    };
  }

  async statuses(): Promise<OAuthStatus[]> { return Promise.all([this.status('claude'), this.status('codex')]); }

  async readiness(): Promise<ProviderReadiness[]> {
    return (await this.statuses()).map(status => ({
      id: status.provider, name: status.provider === 'claude' ? 'Claude Agent' : 'Codex', configured: status.configured,
      auth: !status.configured ? 'missing' : status.provider === 'codex' && this.codexSource()?.local ? 'local-login' : 'oauth',
      detail: status.configured ? (status.provider === 'codex' && this.codexSource()?.local ? HOST : STORED) : status.message,
    }));
  }

  async resolve(provider: Provider): Promise<RunCredential> {
    if (this.closed || this.disconnecting.has(provider)) throw new AuthError('인증 연결을 변경하는 중입니다. 잠시 후 다시 시도하세요.', 409);
    if (provider === 'claude') {
      const token = await this.claudeToken();
      if (!token) throw new AuthError(this.platform === 'win32' ? 'Claude 구독 OAuth 연결이 필요합니다. 다시 로그인하세요.' : 'Claude 구독 OAuth 연결이 필요합니다. Keychain 접근을 허용하고 다시 로그인하세요.', 503);
      return { provider, token, secrets: [token], dispose: async () => {} };
    }
    const source = this.codexSource();
    if (!source) throw new AuthError('Codex ChatGPT OAuth 연결이 필요합니다. API 키 자격정보는 사용하지 않습니다.', 503);
    const snapshots = path.join(this.directory, 'snapshots');
    await privateDirectory(this.directory);
    await privateDirectory(snapshots);
    const authFile = path.join(snapshots, `${randomUUID()}.json`);
    await writeFile(authFile, source.credential.raw, { mode: 0o600, flag: 'wx' });
    return { provider, authFile, secrets: source.credential.secrets, dispose: () => rm(authFile, { force: true }) };
  }

  /**
   * Read-only ChatGPT bearer for server-side requests (web search). Never refreshes or writes: ChatGPT refresh tokens
   * rotate and the source login is shared with the host CLI and every session copy, so refreshing here would revoke
   * their refresh token. Picks the freshest unexpired access token among the source login and the SDK-refreshed
   * per-session copies of the same account. Undefined when Codex is not connected; AuthError when every token expired.
   */
  codexAccess(now = Date.now()): CodexAccess | undefined {
    if (this.closed || this.disconnecting.has('codex')) throw new AuthError('인증 연결을 변경하는 중입니다. 잠시 후 다시 시도하세요.', 409);
    const source = this.codexSource();
    if (!source) return;
    const primary = codexBearer(source.credential.raw);
    if (!primary) throw new AuthError('Codex 로그인에서 ChatGPT 계정 정보를 확인하지 못했습니다. 다시 로그인하세요.', 503);
    const candidates = [primary];
    for (const state of this.states('codex')) {
      const directory = path.join(state, 'codex');
      try { if (!lstatSync(directory).isDirectory()) continue; } catch { continue; }
      const raw = readPrivateFile(path.join(directory, 'auth.json'));
      const copy = raw ? codexBearer(raw) : undefined;
      if (copy && copy.accountId === primary.accountId) candidates.push(copy);
    }
    const secrets = [...new Set(candidates.flatMap(candidate => candidate.secrets))];
    const fresh = candidates
      .filter(candidate => candidate.expiresAt === undefined || candidate.expiresAt > now + 60_000)
      .sort((a, b) => (b.expiresAt ?? 0) - (a.expiresAt ?? 0));
    if (!fresh.length) throw new AuthError('Codex ChatGPT 액세스 토큰이 만료되었습니다. Codex 봇을 한 번 실행하거나 다시 로그인하면 갱신됩니다.', 503);
    return { accessToken: fresh[0]!.accessToken, accountId: fresh[0]!.accountId, expiresAt: fresh[0]!.expiresAt, secrets };
  }

  async start(provider: Provider): Promise<OAuthStatus> {
    if (this.closed || this.disconnecting.has(provider)) throw new AuthError('인증 연결을 변경하는 중입니다.', 409);
    const previous = this.attempts.get(provider);
    if (previous && !previous.finished) return this.status(provider);
    const { promise, resolve } = Promise.withResolvers<void>();
    const attempt: Attempt = {
      id: randomUUID(), provider, state: 'starting', message: '공식 CLI의 구독 OAuth 로그인을 시작합니다.', requiresCode: false,
      transcript: '', inputOffset: 0, cancelled: false, committing: false, finished: false, done: promise, finish: resolve, directory: '', processes: new Map(),
    };
    attempt.directory = path.join(this.directory, `attempt-${provider}-${attempt.id}`);
    this.attempts.set(provider, attempt);
    attempt.deadline = setTimeout(() => { void this.stopAttempt(attempt, 'expired'); }, LOGIN_TIMEOUT);
    attempt.deadline.unref();
    this.announce(attempt);
    void this.runAttempt(attempt);
    return this.status(provider);
  }

  private activeAttempt(provider: Provider, id: string): Attempt {
    const attempt = this.attempts.get(provider);
    if (!attempt || attempt.id !== id || !['starting', 'waiting'].includes(attempt.state) || attempt.cancelled) throw new AuthError('만료되었거나 현재 로그인과 다른 요청입니다.', 409);
    if (attempt.committing) throw new AuthError('로그인 저장이 완료되는 중입니다. 잠시 후 상태를 확인하세요.', 409);
    return attempt;
  }

  async code(provider: Provider, id: string, code: string): Promise<OAuthStatus> {
    const attempt = this.activeAttempt(provider, id);
    const input = attempt.console?.running ? attempt.console : attempt.child?.stdin.writable ? attempt.child.stdin : undefined;
    if (provider !== 'claude' || !attempt.requiresCode || !input) throw new AuthError('이 로그인은 인증 코드 입력을 기다리지 않습니다.', 409);
    if (!/^[A-Za-z0-9._~+/#=-]{1,4096}$/.test(code) || code.startsWith('sk-')) throw new AuthError('브라우저에 표시된 OAuth 인증 코드만 입력하세요. 토큰은 입력하지 마세요.');
    attempt.requiresCode = false;
    attempt.message = '공식 CLI가 브라우저 인증 코드를 확인하는 중입니다.';
    attempt.inputOffset = attempt.transcript.length;
    input.write(`${code}\r`);
    this.announce(attempt);
    return this.status(provider);
  }

  async cancel(provider: Provider, id: string): Promise<OAuthStatus> {
    await this.stopAttempt(this.activeAttempt(provider, id), 'cancelled');
    return this.status(provider);
  }

  private async captureProcesses(attempt: Attempt): Promise<void> {
    const root = attempt.child?.pid;
    if (!root) return;
    const result = await privateCommand('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], undefined, 2000);
    if (result.code !== 0) return;
    const rows = result.stdout.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
    const current = new Map(rows.map(([pid, , group]) => [pid, group]));
    for (const [pid, group] of attempt.processes) if (current.get(pid) !== group) attempt.processes.delete(pid);
    const owned = new Set([root, ...attempt.processes.keys()]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [pid, ppid, group] of rows) if (pid > 1 && (pid === root || owned.has(ppid)) && !attempt.processes.has(pid)) {
        owned.add(pid); attempt.processes.set(pid, group); changed = true;
      }
    }
  }

  private killTree(attempt: Attempt): Promise<void> {
    if (this.platform === 'win32') {
      // Only a live root is signalled: an exited PID may already belong to an unrelated process.
      const terminal = attempt.console, child = attempt.child;
      const pid = terminal?.running ? terminal.pid : child && child.exitCode === null && child.signalCode === null ? child.pid : undefined;
      attempt.killing ??= (async () => {
        if (pid) await killWindowsTree(pid);
        terminal?.terminate();
      })();
      return attempt.killing;
    }
    const root = attempt.child?.pid;
    if (!root) return Promise.resolve();
    attempt.killing ??= (async () => {
      await this.captureProcesses(attempt);
      const signal = (value: NodeJS.Signals) => {
        const groups = new Set([root, ...attempt.processes.values()]);
        for (const group of groups) if (group > 1 && group !== process.pid) { try { process.kill(-group, value); } catch { /* Already exited. */ } }
        for (const pid of attempt.processes.keys()) if (pid !== process.pid) { try { process.kill(pid, value); } catch { /* Already exited. */ } }
      };
      signal('SIGTERM');
      await delay(300);
      await this.captureProcesses(attempt);
      signal('SIGKILL');
    })();
    return attempt.killing;
  }

  private stopAttempt(attempt: Attempt, reason: 'cancelled' | 'expired' | 'overflow'): Promise<void> {
    if (attempt.committing) return attempt.done;
    if (attempt.stop) return attempt.stop;
    attempt.cancelled = true;
    attempt.state = reason === 'cancelled' ? 'cancelled' : 'failed';
    attempt.message = reason === 'expired' ? '로그인 제한 시간(10분)이 지났습니다. 다시 로그인하세요.' : reason === 'overflow' ? '공식 CLI의 로그인 출력이 안전한 처리 한도를 초과했습니다. 다시 시도하세요.' : '로그인을 취소했습니다. 기존 연결은 유지됩니다.';
    attempt.requiresCode = false;
    delete attempt.authorizationUrl;
    this.announce(attempt);
    attempt.stop = (async () => { await this.killTree(attempt); await attempt.done; })();
    return attempt.stop;
  }

  private async runAttempt(attempt: Attempt): Promise<void> {
    try {
      if (attempt.provider === 'claude' && this.platform !== 'darwin' && this.platform !== 'win32') throw new AuthError('Claude 구독 OAuth는 macOS Keychain 또는 Windows 자격 증명 관리자에서만 지원됩니다.');
      const cli = await findAgentCli(attempt.provider, this.platform);
      if (!cli) throw new AuthError('공식 제공자 CLI를 설치한 후 다시 로그인하세요.');
      await privateDirectory(this.directory);
      await privateDirectory(attempt.directory);
      if (attempt.provider === 'claude') await writeFile(path.join(attempt.directory, 'settings.json'), JSON.stringify({ forceLoginMethod: 'claudeai' }), { mode: 0o600 });
      if (attempt.cancelled || this.closed) return;
      const collect = (chunk: string) => {
        if (attempt.cancelled) return;
        attempt.transcript += chunk;
        if (attempt.transcript.length > 1024 * 1024) { void this.stopAttempt(attempt, 'overflow'); return; }
        const pendingOutput = attempt.transcript.slice(attempt.inputOffset);
        const url = authorizationUrl(attempt.provider, pendingOutput);
        if (url) { attempt.authorizationUrl = url; attempt.state = 'waiting'; attempt.message = '공식 브라우저에서 구독 계정으로 로그인하고 승인을 완료하세요.'; }
        const clean = stripVTControlCharacters(pendingOutput);
        if (attempt.provider === 'claude' && /(?:paste|enter)[^\r\n]{0,60}code/i.test(clean)) attempt.requiresCode = true;
        this.announce(attempt);
      };
      let code: number | null;
      if (this.platform === 'win32') {
        // The same minimal environment: Windows system/profile variables only, never API keys or provider overrides.
        const env = windowsLoginEnvironment(process.env, {
          LANG: process.env.LANG || 'en_US.UTF-8', COLUMNS: String(CLAUDE_TERMINAL_COLUMNS), LINES: String(CLAUDE_TERMINAL_ROWS), NO_COLOR: '1', FORCE_COLOR: '0',
          ...(attempt.provider === 'claude' ? { CLAUDE_CONFIG_DIR: attempt.directory } : { CODEX_HOME: attempt.directory }),
        });
        if (attempt.provider === 'claude') {
          // setup-token prints nothing without a terminal; a ConPTY pseudo console plays the role of /usr/bin/script.
          const launch = windowsLaunch(cli, ['setup-token'], env);
          try {
            attempt.console = spawnPseudoConsole(launch.application, launch.commandLine, { cwd: attempt.directory, env, cols: CLAUDE_TERMINAL_COLUMNS, rows: CLAUDE_TERMINAL_ROWS, onData: collect });
          } catch {
            throw new AuthError('공식 Claude CLI를 Windows 가상 터미널(ConPTY)에서 시작하지 못했습니다. Windows 10 1809 이상인지 확인하고 다시 시도하세요.');
          }
          code = await attempt.console.exit;
        } else {
          const launch = windowsLaunch(cli, ['-c', 'cli_auth_credentials_store="file"', 'login'], env);
          attempt.child = spawn(launch.application, launch.args, { env, cwd: attempt.directory, windowsHide: true, windowsVerbatimArguments: launch.verbatim, stdio: ['pipe', 'pipe', 'pipe'] });
          code = await childExit(attempt.child, collect);
        }
      } else {
        // A small environment excludes API keys, cloud-provider overrides, custom
        // endpoints and inherited OAuth tokens. Official CLI config stays app-owned.
        const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: homedir(), TMPDIR: process.env.TMPDIR, LANG: process.env.LANG || 'en_US.UTF-8', TERM: 'xterm-256color', COLUMNS: String(CLAUDE_TERMINAL_COLUMNS), LINES: String(CLAUDE_TERMINAL_ROWS), NO_COLOR: '1', FORCE_COLOR: '0' };
        let command: string;
        let args: string[];
        if (attempt.provider === 'claude') {
          env.CLAUDE_CONFIG_DIR = attempt.directory;
          command = '/bin/bash';
          // Node's async stdin is a socket on macOS; BSD script rejects it.
          // Feed script through a real pipe, then exec so its exit owns the attempt.
          // The shell program is constant; neither codes nor tokens enter argv.
          args = ['-c', `exec /usr/bin/script -q /dev/null /bin/sh -c 'umask 077; /bin/stty cols ${CLAUDE_TERMINAL_COLUMNS} rows ${CLAUDE_TERMINAL_ROWS} -echo; exec "$1" setup-token' agent-desk-oauth "$1" < <(/bin/cat)`, 'agent-desk-oauth', cli];
        } else {
          env.CODEX_HOME = attempt.directory;
          command = '/bin/sh';
          args = ['-c', 'umask 077; exec "$@"', 'agent-desk-oauth', cli, '-c', 'cli_auth_credentials_store="file"', 'login'];
        }
        const child = spawn(command, args, { env, cwd: attempt.directory, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
        attempt.child = child;
        if (child.pid) attempt.processes.set(child.pid, child.pid);
        let tracking = false;
        attempt.tracker = setInterval(() => {
          if (!tracking) { tracking = true; void this.captureProcesses(attempt).finally(() => { tracking = false; }); }
        }, 300);
        attempt.tracker.unref();
        code = await childExit(child, collect);
      }
      if (attempt.cancelled || this.closed) return;
      if (code !== 0) throw new AuthError('공식 CLI 로그인이 완료되지 않았습니다. 브라우저 승인을 확인하고 다시 시도하세요.');
      let token: string | undefined;
      let credential: CodexCredential | undefined;
      if (attempt.provider === 'claude') {
        token = await completedClaudeToken(attempt.transcript);
        if (!token) throw new AuthError('공식 CLI에서 완전한 구독 OAuth 토큰을 받지 못했습니다. 다시 시도하세요.');
      } else {
        const raw = readPrivateFile(path.join(attempt.directory, 'auth.json'));
        credential = raw ? parseCodexCredential(raw) : undefined;
        if (!credential) throw new AuthError('ChatGPT OAuth 자격정보를 확인하지 못했습니다. API 키 로그인은 지원하지 않습니다.');
      }
      if (attempt.cancelled || this.closed) return;
      attempt.transcript = '';
      attempt.committing = true;
      attempt.requiresCode = false;
      delete attempt.authorizationUrl;
      clearTimeout(attempt.deadline);
      if (token) {
        // Stage a new Keychain/Credential Manager item before changing the non-secret
        // account pointer. A failed re-login cannot overwrite the working connection.
        const account = `oauth-${attempt.id}`;
        const previous = this.claudeAccount();
        const pointer = path.join(this.directory, 'claude-account');
        const temporary = path.join(attempt.directory, 'claude-account');
        let committed = false;
        try {
          if (this.platform === 'win32') {
            const target = this.claudeTarget(account);
            try { this.credentials().write(target, Buffer.from(token, 'utf8'), account); }
            catch { throw new AuthError('Windows 자격 증명 관리자에 저장하지 못했습니다. 이 Windows 계정으로 로그인한 상태인지 확인하고 다시 시도하세요.'); }
            let saved: string | undefined;
            try { saved = this.credentials().read(target)?.toString('utf8'); } catch { /* Reported below. */ }
            if (saved !== token) throw new AuthError('Windows 자격 증명 관리자 저장을 확인하지 못했습니다. 다시 시도하세요.');
          } else {
            // Only stdin carries the secret; its alphabet cannot inject commands.
            const result = await privateCommand('/usr/bin/security', ['-i'], `add-generic-password -a ${account} -s ${this.service} -w ${token}\n`);
            if (result.code !== 0) throw new AuthError('macOS Keychain에 저장하지 못했습니다. Keychain 잠금을 해제하고 다시 시도하세요.');
            const saved = await privateCommand('/usr/bin/security', ['find-generic-password', '-a', account, '-s', this.service, '-w']);
            if (saved.code !== 0 || saved.stdout.trim() !== token) throw new AuthError('macOS Keychain 저장을 확인하지 못했습니다. 접근을 허용한 후 다시 시도하세요.');
          }
          await writeFile(temporary, account, { mode: 0o600, flag: 'wx' });
          await rename(temporary, pointer);
          committed = true;
        } finally {
          if (!committed) await this.deleteClaudeToken(account);
        }
        if (previous) await this.deleteClaudeToken(previous);
      } else if (credential) {
        await privateDirectory(this.codexHome);
        const temporary = path.join(this.codexHome, `.auth-${attempt.id}.json`);
        try {
          await writeFile(temporary, credential.raw, { mode: 0o600, flag: 'wx' });
          await rename(temporary, path.join(this.codexHome, 'auth.json'));
        } finally { await rm(temporary, { force: true }); }
      }
      await rm(this.marker(attempt.provider), { force: true });
      attempt.state = 'connected';
      attempt.message = STORED;
    } catch (error) {
      if (!attempt.cancelled) {
        attempt.state = 'failed';
        attempt.message = error instanceof AuthError ? error.message : '로그인 자격정보를 안전하게 저장하지 못했습니다. 기존 연결을 유지하며 다시 시도할 수 있습니다.';
      }
    } finally {
      clearTimeout(attempt.deadline); clearInterval(attempt.tracker);
      await this.killTree(attempt);
      attempt.transcript = '';
      attempt.requiresCode = false;
      delete attempt.authorizationUrl;
      delete attempt.child;
      delete attempt.console;
      await rm(attempt.directory, { recursive: true, force: true }).catch(() => {});
      attempt.finished = true;
      attempt.finish();
      this.announce(attempt);
    }
  }

  async disconnect(provider: Provider): Promise<OAuthStatus> {
    if (this.running(provider)) throw new AuthError('이 제공자가 실행 중입니다. 실행을 중지한 후 연결을 해제하세요.', 409);
    if (this.disconnecting.has(provider)) throw new AuthError('연결을 해제하는 중입니다.', 409);
    this.disconnecting.add(provider);
    try {
      const attempt = this.attempts.get(provider);
      if (attempt && !attempt.finished) await this.stopAttempt(attempt, 'cancelled');
      await privateDirectory(this.directory);
      // Persist first: no request may silently fall back to the host account,
      // even if credential removal subsequently fails.
      await writeFile(this.marker(provider), 'disconnected\n', { mode: 0o600 });
      if (provider === 'claude' && this.platform === 'win32') {
        // Every target under this data root's service, including items staged by an interrupted login.
        try {
          const store = this.credentials();
          for (const target of store.list(`${this.service}/`)) store.remove(target);
        } catch {
          throw new AuthError('앱 연결은 비활성화되었지만 Windows 자격 증명 관리자 항목을 모두 지우지 못했습니다. 다시 시도하세요.', 503);
        }
        await rm(path.join(this.directory, 'claude-account'), { force: true });
      } else if (provider === 'claude' && this.platform === 'darwin') {
        // Include any staged/old app item left by an interrupted Keychain
        // update. This service is scoped to this app's data root, never the CLI.
        const deadline = Date.now() + 10000;
        while (true) {
          const result = await privateCommand('/usr/bin/security', ['delete-generic-password', '-s', this.service], undefined, 2000);
          if (result.code === 44) break;
          if (result.code !== 0 || Date.now() >= deadline) throw new AuthError('앱 연결은 비활성화되었지만 Keychain 항목을 모두 지우지 못했습니다. 잠금을 해제하고 다시 시도하세요.', 503);
        }
        await rm(path.join(this.directory, 'claude-account'), { force: true });
      } else if (provider === 'codex') {
        await rm(path.join(this.codexHome, 'auth.json'), { force: true });
        await rm(path.join(this.directory, 'snapshots'), { recursive: true, force: true });
        for (const state of this.states(provider)) {
          const directory = path.join(state, 'codex');
          let info;
          try { info = await lstat(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
          if (info.isSymbolicLink()) { await rm(directory); continue; }
          if (!info.isDirectory()) continue;
          await rm(path.join(directory, 'auth.json'), { force: true });
          await rm(path.join(directory, '.agent-desk-auth-source'), { force: true });
        }
      }
      this.attempts.delete(provider);
      return this.status(provider);
    } finally {
      this.disconnecting.delete(provider);
      // Also after a failure: the marker is written first, so the provider reads as disconnected either way.
      this.onChange(provider, 'settled');
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.attempts.values()].filter(attempt => !attempt.finished).map(attempt => this.stopAttempt(attempt, 'cancelled')));
  }
}
