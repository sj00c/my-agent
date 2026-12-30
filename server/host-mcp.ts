import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, constants, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { FeatureError } from './feature-context.js';
import { maskToolText } from './approvals.js';
import { findWindowsExecutable, killWindowsTree } from './windows-process.js';

/** Validated launch of an MCP server on this Mac: one program and literal arguments, never a shell. */
export interface HostCommandSpec { executable: string; args: string[]; env: Record<string, string>; secretEnv: Record<string, string>; cwd: string }

const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;
/** Variables My-bot sets itself or that would change which code runs instead of the visible program. */
const reservedEnv = /^(?:PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|BASH_ENV|ENV|ZDOTDIR|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|PERL5LIB|RUBYOPT)$/i;
/** Plain `env` values are stored and shown; anything credential-like must be a secret reference instead. */
const secretLikeEnv = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|(?:^|_)KEY$|CREDENTIAL|COOKIE|AUTH(?!OR))/i;
/** Whether an environment entry looks like a credential, by name or by value. */
export function isSecretEnv(name: string, value: string): boolean {
  return secretLikeEnv.test(name) || maskToolText(value) !== value;
}
/** Interpreters that would turn literal arguments back into shell syntax. */
const shellPrograms: Record<string, true> = { sh: true, bash: true, zsh: true, dash: true, ksh: true, fish: true, csh: true, tcsh: true, env: true, osascript: true };

function stringMap(value: unknown, label: string): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 30) throw new FeatureError(400, `${label}는 최대 30개 항목의 객체여야 합니다.`);
  const result: Record<string, string> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!envNamePattern.test(name) || reservedEnv.test(name)) throw new FeatureError(400, `${label}: 환경 변수 이름 ${name.slice(0, 60)}은(는) 쓸 수 없습니다.`);
    if (typeof entry !== 'string' || entry.length > 4096 || /[\0\r\n]/.test(entry)) throw new FeatureError(400, `${label}: ${name} 값은 한 줄 문자열이어야 합니다.`);
    result[name] = entry;
  }
  return result;
}

/** Validates a host MCP launch. Values are literal: nothing is interpreted by a shell. Secrets are referenced by ID only. */
export function hostCommandInput(body: Record<string, unknown>): HostCommandSpec {
  // Only the fixed Horizon template can launch a native executable. Never interpret .cmd shims.
  if (process.platform === 'win32' && body.templateId !== 'horizon') throw new FeatureError(501, 'Windows에서는 Horizon 플러그인만 로컬 실행을 지원합니다. 다른 서버는 컨테이너(stdio) 또는 HTTP 연결을 사용하세요.');
  const raw = body.command;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || /[\0-\x1f\x7f]/.test(raw)) throw new FeatureError(400, '실행할 프로그램(command)을 입력하세요.');
  let executable = raw.trim();
  if (path.isAbsolute(executable)) executable = path.resolve(executable);
  else if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(executable)) throw new FeatureError(400, 'command에는 프로그램 하나만 넣으세요(절대 경로 또는 npx 같은 이름). 인자는 args 배열로 나누고 셸 문법($ ; | 따옴표 공백)은 쓰지 않습니다.');
  if (Object.hasOwn(shellPrograms, path.basename(executable))) throw new FeatureError(400, '셸을 거쳐 실행하는 연결은 지원하지 않습니다. 실행할 프로그램과 인자를 직접 지정하세요.');
  const args = body.args ?? [];
  if (!Array.isArray(args) || args.length > 64 || args.some(arg => typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0'))) throw new FeatureError(400, 'args는 최대 64개의 문자열 배열이어야 합니다.');
  if ((args as string[]).some(arg => maskToolText(arg) !== arg)) throw new FeatureError(400, '인자에 토큰·비밀번호처럼 보이는 값이 있습니다. 비밀 값은 설정 › 계정에 저장하고 secretEnv로 연결하세요.');
  const env = stringMap(body.env, 'env');
  for (const [name, value] of Object.entries(env)) {
    if (isSecretEnv(name, value)) throw new FeatureError(400, `env ${name}: 비밀 값은 env에 넣지 말고 설정 › 계정에 저장한 뒤 secretEnv로 연결하세요.`);
  }
  const secretEnv = stringMap(body.secretEnv, 'secretEnv');
  if (process.platform === 'win32' && (Object.keys(env).length || Object.keys(secretEnv).length || body.workspaceFiles === true)) {
    throw new FeatureError(400, 'Windows Horizon 연결은 환경 변수나 작업 파일 공유를 지원하지 않습니다.');
  }
  for (const [name, id] of Object.entries(secretEnv)) {
    if (!/^[A-Za-z0-9-]{1,100}$/.test(id)) throw new FeatureError(400, `secretEnv ${name}: 설정 › 계정의 비밀 ID를 넣으세요.`);
    if (Object.hasOwn(env, name)) throw new FeatureError(400, `${name}이(가) env와 secretEnv에 모두 있습니다.`);
  }
  let cwd = '';
  if (body.cwd !== undefined && body.cwd !== null && body.cwd !== '') {
    if (typeof body.cwd !== 'string' || body.cwd.length > 4096 || /[\0-\x1f\x7f]/.test(body.cwd) || !path.isAbsolute(body.cwd)) throw new FeatureError(400, '작업 폴더(cwd)는 절대 경로여야 합니다.');
    cwd = path.resolve(body.cwd);
    if (cwd === path.parse(cwd).root || cwd === homedir()) throw new FeatureError(400, '작업 폴더로 루트나 홈 폴더 전체를 쓰지 마세요. 비워 두면 연결 전용 폴더를 씁니다.');
  }
  return { executable, args: args as string[], env, secretEnv, cwd };
}

const standardPath = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
let loginPath: Promise<string> | undefined;
/**
 * PATH of the user's login shell (Homebrew, nvm, Volta…) followed by the standard folders. A successful read is kept for the
 * process; a failed one (shell error, timeout, missing marker) is logged, answered with the standard folders for this launch
 * only, and retried by the next launch.
 */
export function loginShellPath(): Promise<string> {
  if (process.platform === 'win32') return Promise.resolve(process.env.PATH ?? '');
  if (loginPath) return loginPath;
  const { promise, resolve } = Promise.withResolvers<string>();
  loginPath = promise;
  const shell = process.env.SHELL && path.isAbsolute(process.env.SHELL) ? process.env.SHELL : '/bin/zsh';
  const marker = '__MY_BOT_LOGIN_PATH__';
  const user = userInfo().username;
  const merge = (found: string) => [...new Set([...found.split(':'), ...standardPath].filter(entry => path.isAbsolute(entry)))].join(':');
  execFile(shell, ['-ilc', `printf '${marker}%s${marker}' "$PATH"`], { timeout: 5000, maxBuffer: 1024 * 1024, env: { HOME: homedir(), USER: user, LOGNAME: user, SHELL: shell, TERM: 'dumb' } }, (error, stdout) => {
    const found = String(stdout ?? '').split(marker)[1];
    if (found) { resolve(merge(found)); return; }
    console.warn(`[host-mcp] login shell PATH unavailable (${shell}): ${error ? error.message.slice(0, 200) : 'marker missing in output'}; using standard folders`);
    if (loginPath === promise) loginPath = undefined;
    resolve(merge(''));
  });
  return loginPath;
}

/** Absolute path of an executable file, looking a bare name up on `searchPath`. */
export async function resolveExecutable(executable: string, searchPath: string): Promise<string> {
  if (process.platform === 'win32') {
    const file = findWindowsExecutable(executable, { PATH: searchPath, PATHEXT: '.exe', USERPROFILE: homedir(), LOCALAPPDATA: process.env.LOCALAPPDATA });
    if (file) return file;
    throw new FeatureError(400, `${executable}.exe를 찾지 못했습니다. uv를 설치하고 PATH에 추가한 뒤 앱을 다시 시작하세요.`);
  }
  const candidates = path.isAbsolute(executable) ? [executable] : searchPath.split(':').filter(Boolean).map(folder => path.join(folder, executable));
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch { /* Try the next folder. */ }
  }
  throw new FeatureError(400, path.isAbsolute(executable) ? `${executable}이(가) 없거나 실행 권한이 없습니다.` : `'${executable}'을(를) 이 Mac의 PATH에서 찾지 못했습니다. 설치되어 있는지 확인하거나 절대 경로를 쓰세요.`);
}

/**
 * MCP stdio client transport for a program on this Mac. Unlike the SDK's StdioClientTransport it starts the program in its
 * own process group, so closing stops the whole tree (e.g. npx and the node server it launched), and keeps only a bounded
 * stderr tail. The environment is exactly `env`; nothing is inherited from My-bot.
 */
export class HostProcessTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: Transport['onmessage'];
  private child?: ChildProcessWithoutNullStreams;
  private readonly buffer = new ReadBuffer();
  private tail = '';
  constructor(private readonly options: { command: string; args: string[]; env: Record<string, string>; cwd: string }) {}
  /** Last 8 KiB of the server's stderr; callers redact before showing it. */
  get stderr(): string { return this.tail; }
  start(): Promise<void> {
    if (this.child) throw new Error('Host MCP server already started.');
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const child = spawn(this.options.command, this.options.args, { cwd: this.options.cwd, env: this.options.env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true, shell: false });
    this.child = child;
    child.once('error', error => { reject(error); this.onerror?.(error); });
    child.once('spawn', () => resolve());
    child.once('close', () => { if (this.child === child) this.child = undefined; this.onclose?.(); });
    child.stdin.on('error', error => this.onerror?.(error));
    child.stdout.on('data', (chunk: Buffer) => {
      try { this.buffer.append(chunk); } catch (error) { this.onerror?.(error as Error); void this.close(); return; }
      for (;;) {
        try {
          const message = this.buffer.readMessage();
          if (!message) break;
          this.onmessage?.(message);
        } catch (error) { this.onerror?.(error as Error); }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { this.tail = (this.tail + chunk).slice(-8192); });
    return promise;
  }
  send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin?.writable) return Promise.reject(new Error('Host MCP server is not running.'));
    const { promise, resolve } = Promise.withResolvers<void>();
    if (stdin.write(serializeMessage(message))) resolve(); else stdin.once('drain', resolve);
    return promise;
  }
  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.buffer.clear();
    if (!child?.pid) return;
    const pid = child.pid;
    const signalGroup = (signal: NodeJS.Signals) => { try { process.kill(-pid, signal); } catch { /* Group already gone. */ } };
    const exited = Promise.withResolvers<void>();
    if (child.exitCode !== null || child.signalCode !== null) exited.resolve(); else child.once('close', () => exited.resolve());
    const wait = (ms: number) => {
      const timer = Promise.withResolvers<void>();
      setTimeout(timer.resolve, ms).unref();
      return Promise.race([exited.promise, timer.promise]);
    };
    try { child.stdin.end(); } catch { /* Already closed. */ }
    await wait(500);
    if (process.platform === 'win32') {
      if (child.exitCode === null && child.signalCode === null) await killWindowsTree(pid);
      return;
    }
    signalGroup('SIGTERM');
    await wait(2000);
    // Descendants that ignored SIGTERM or outlived the leader still share the group.
    signalGroup('SIGKILL');
  }
}
