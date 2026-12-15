import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { FeatureError } from './feature-context.js';
import { isUnsafeWindowsName } from './files.js';

/**
 * File-system side of the 서류함 (app process only). Every write lands as a hidden `.partial` sibling, is fsynced and
 * renamed, and is re-hashed before the registry row is committed, so a crash or an iCloud upload never sees half a file.
 */

const execFileAsync = promisify(execFile);

/** Everything the cabinet needs from the OS and the clock, replaceable in tests. */
export interface CabinetRuntime {
  exec(file: string, args: string[], options?: { timeout?: number }): Promise<{ stdout: string; stderr: string }>;
  now(): number;
  sleep(ms: number): Promise<void>;
  platform: NodeJS.Platform;
  warn(message: string, cause?: unknown): void;
}
const runtime: CabinetRuntime = {
  exec: (file, args, options) => execFileAsync(file, args, { timeout: options?.timeout ?? 0, windowsHide: true }),
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  platform: process.platform,
  warn: (message, cause) => console.warn(`[cabinet] ${message}`, cause ?? ''),
};
const exec = (file: string, args: string[], options?: { timeout?: number }) => runtime.exec(file, args, options);
/** Replaces parts of the runtime (tests); returns the function that restores the previous one. */
export function setCabinetRuntime(patch: Partial<CabinetRuntime>): () => void {
  const previous = { ...runtime };
  Object.assign(runtime, patch);
  return () => { Object.assign(runtime, previous); };
}

/** Logs through the cabinet's (replaceable) logger. */
export const cabinetWarn = (message: string, cause?: unknown) => runtime.warn(message, cause);

/** A write failure as a FeatureError with a Korean message that names the cause. */
function writeFailure(error: unknown, target: string): unknown {
  if (error instanceof FeatureError) return error;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EACCES' || code === 'EPERM') return new FeatureError(403, `서류함(Documents 폴더)에 쓸 권한이 없습니다(${code}). 시스템 설정의 개인정보 보호 및 보안에서 My-bot의 파일 접근을 허용하세요: ${target}`);
  if (code === 'ENOSPC') return new FeatureError(507, `디스크 공간이 부족해 서류함에 저장하지 못했습니다(ENOSPC): ${target}`);
  if (code === 'EEXIST') return error;
  return new FeatureError(500, `서류함에 저장하지 못했습니다(${code ?? (error instanceof Error ? error.message : String(error))}): ${target}`);
}
export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const MAX_TITLE = 60, MAX_FILE = 120, MAX_WIN_PATH = 240;
const PREFIX = /^\s*(?:(?:re|fw|fwd)\s*:|답장\s*:|전달\s*:|\[(?:외부|external)\])\s*/i;

function clean(value: string): string {
  return value.normalize('NFC').replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '');
}

/** A request title for a folder name: reply/forward prefixes and external tags removed, never the sender. */
export function cleanTitle(raw: string | null | undefined): string {
  let value = String(raw ?? '');
  for (let previous = ''; previous !== value;) { previous = value; value = value.replace(PREFIX, ''); }
  value = clean(value);
  if (value.length > MAX_TITLE) value = clean(value.slice(0, MAX_TITLE));
  return !value || isUnsafeWindowsName(value) ? '제목 없음' : value;
}

/** A file name safe on macOS and Windows, keeping the extension; empty or reserved names become `파일<ext>`. */
export function cleanFileName(raw: string): string {
  const base = path.posix.basename(String(raw).replaceAll('\\', '/'));
  const rawExt = clean(path.extname(base).slice(1)).replace(/\s/g, '').slice(0, 15);
  const ext = rawExt ? `.${rawExt}` : '';
  let stem = clean(base.slice(0, base.length - path.extname(base).length));
  if (stem.length + ext.length > MAX_FILE) stem = clean(stem.slice(0, MAX_FILE - ext.length));
  const name = `${stem || '파일'}${ext}`;
  return isUnsafeWindowsName(name) || name.startsWith('.') ? `파일 ${name.replace(/^\.+/, '')}`.trim() : name;
}

/** Local calendar date of `date` in `timeZone`. */
function localDate(date: Date, timeZone: string): { year: string; month: string; day: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date).map(part => [part.type, part.value]));
  return { year: parts.year, month: parts.month, day: parts.day };
}

/** `YYYY-MM/MM-DD <제목>` (relative to the cabinet root). */
export function requestFolder(dated: Date, title: string, timeZone: string): string {
  const { year, month, day } = localDate(dated, timeZone);
  return path.join(`${year}-${month}`, `${month}-${day} ${cleanTitle(title)}`);
}

/** `name`, then `name (2)`, `name (3)`… (before the extension when `file`) until `taken` says no. */
export function withSuffix(name: string, taken: (candidate: string) => boolean, file = false): string {
  // `.visual.html` is one extension: the numbered copy must stay a visual document (`보고 (2).visual.html`).
  const ext = file ? (name.toLowerCase().endsWith('.visual.html') ? name.slice(-'.visual.html'.length) : path.extname(name)) : '';
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? name : `${stem} (${n})${ext}`;
    if (!taken(candidate)) return candidate;
  }
  throw new Error('같은 이름이 너무 많습니다.');
}

function assertPathLength(full: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32' && full.length > MAX_WIN_PATH) throw new FeatureError(400, `서류함 경로가 너무 깁니다(${full.length}자). 제목이나 파일 이름을 줄이세요.`);
}

/** Every component from `root` down to `dir` must be a real folder (created when missing), never a link. */
export async function realFolder(root: string, relative: string): Promise<string> {
  const parts = relative.split(/[\\/]/).filter(Boolean);
  if (path.isAbsolute(relative) || parts.some(part => part === '.' || part === '..')) throw new FeatureError(409, `서류함 밖의 경로입니다: ${relative}`);
  try { await mkdir(root, { recursive: true }); } catch (error) { throw writeFailure(error, root); }
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const info = await lstat(current).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw writeFailure(error, current); });
    if (!info) {
      try { await mkdir(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw writeFailure(error, current); }
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new FeatureError(409, `서류함 폴더가 실제 폴더가 아닙니다(링크이거나 같은 이름의 파일이 있음): ${current}`);
  }
  if (runtime.platform === 'win32' && path.basename(current).startsWith('.')) await exec('attrib', ['+h', current]).catch(error => runtime.warn(`숨김 속성을 지정하지 못했습니다: ${current}`, error));
  return current;
}

/** Marks a received file as downloaded from the internet, so macOS/Windows warn before running anything in it. */
async function quarantine(file: string): Promise<void> {
  // A failure here only loses the warning marker, never the file; it is logged with the path instead of hidden.
  try {
    if (runtime.platform === 'darwin') {
      const flags = `0081;${Math.floor(runtime.now() / 1000).toString(16)};My-bot;`;
      await exec('/usr/bin/xattr', ['-w', 'com.apple.quarantine', flags, file]);
    } else if (runtime.platform === 'win32') {
      await writeFile(`${file}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    }
  } catch (error) { runtime.warn(`받은 파일에 인터넷 표시(격리/Mark-of-the-Web)를 남기지 못했습니다: ${file}`, error); }
}

/**
 * Writes `bytes` as `dir/name` through `.name.partial` (exclusive, no symlink follow), fsync and rename. The target must
 * not exist (callers pick the name). Returns the hash of what was read back.
 */
export async function writeAtomic(dir: string, name: string, bytes: Uint8Array, options: { received?: boolean } = {}): Promise<string> {
  const staged = await stageAtomic(dir, name, bytes);
  await commitStaged(staged, path.join(dir, name), options);
  return staged.sha;
}

/** A verified hidden `.partial` copy that has not been moved to its final name yet. */
export interface Staged { partial: string; sha: string }

/** Writes `bytes` to `dir/.name.partial` (exclusive, no symlink follow), fsyncs and re-reads it; leaves nothing behind on failure. */
export async function stageAtomic(dir: string, name: string, bytes: Uint8Array): Promise<Staged> {
  const target = path.join(dir, name), partial = path.join(dir, `.${name}.partial`);
  assertPathLength(target);
  try {
    await rm(partial, { force: true });
    const handle = await open(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    const written = sha256(await readFile(partial));
    if (written !== sha256(bytes)) throw new FeatureError(500, `서류함에 쓴 파일을 다시 읽어 보니 내용이 다릅니다(쓰기 중 손상): ${target}`);
    return { partial, sha: written };
  } catch (error) {
    await rm(partial, { force: true }).catch(cleanup => runtime.warn(`임시 파일을 지우지 못했습니다: ${partial}`, cleanup));
    throw writeFailure(error, target);
  }
}

/** Moves a staged file to `target` (which must not exist). The staged file is removed when this fails. */
export async function commitStaged(staged: Staged, target: string, options: { received?: boolean } = {}): Promise<void> {
  try {
    if (await lstat(target).then(() => true, error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; })) throw Object.assign(new Error(`이미 있는 파일입니다: ${target}`), { code: 'EEXIST' });
    await rename(staged.partial, target);
  } catch (error) {
    await rm(staged.partial, { force: true }).catch(cleanup => runtime.warn(`임시 파일을 지우지 못했습니다: ${staged.partial}`, cleanup));
    throw writeFailure(error, target);
  }
  if (options.received) await quarantine(target);
}

/** Drops a staged file that will not be committed. */
export async function discardStaged(staged: Staged): Promise<void> {
  await rm(staged.partial, { force: true }).catch(error => runtime.warn(`임시 파일을 지우지 못했습니다: ${staged.partial}`, error));
}

const SF_DATALESS = 0x40000000;
/** FILE_ATTRIBUTE_OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS: OneDrive keeps only a placeholder on disk. */
const WINDOWS_PLACEHOLDER = 0x1000 | 0x40000 | 0x400000;
const POWERSHELL = 'powershell.exe';
/** Runs a PowerShell script passed as UTF-16LE base64, so Korean paths survive without any quoting rules. */
const powershell = (script: string, timeout: number) =>
  exec(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeout });
const psLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** True when iCloud (macOS) or OneDrive (Windows) has evicted the file and only a placeholder is on disk. */
export async function isDataless(file: string, platform: NodeJS.Platform = runtime.platform): Promise<boolean> {
  if (platform === 'darwin') {
    const { stdout } = await exec('/usr/bin/stat', ['-f', '%Xf', file]);
    return (Number.parseInt(stdout.trim(), 16) & SF_DATALESS) !== 0;
  }
  if (platform === 'win32') {
    const { stdout } = await powershell(`[int](Get-Item -LiteralPath ${psLiteral(file)} -Force).Attributes`, 15_000);
    const attributes = Number.parseInt(stdout.trim(), 10);
    if (!Number.isFinite(attributes)) throw new Error(`파일 속성을 읽지 못했습니다: ${stdout.trim() || '(빈 출력)'}`);
    return (attributes & WINDOWS_PLACEHOLDER) !== 0;
  }
  return false;
}

/** Windows compares paths case-insensitively; elsewhere the path is the key. */
const placeholderKey = (file: string) => runtime.platform === 'win32' ? path.win32.normalize(file).toLowerCase() : file;
/**
 * Windows only: every OneDrive placeholder under `root`, found by ONE PowerShell walk of the folder's metadata (a process
 * per file would make startup scale with the cabinet). Other platforms return undefined (macOS: see `datalessFiles`,
 * elsewhere nothing is ever evicted). Throws when the walk fails.
 */
export async function windowsPlaceholders(root: string): Promise<Set<string> | undefined> {
  if (runtime.platform !== 'win32') return undefined;
  const { stdout } = await powershell([
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    `Get-ChildItem -LiteralPath ${psLiteral(root)} -Recurse -File -Force -ErrorAction Stop | Where-Object { ([int]$_.Attributes -band ${WINDOWS_PLACEHOLDER}) -ne 0 } | ForEach-Object { $_.FullName }`,
  ].join('; '), 120_000);
  return new Set(stdout.split(/\r?\n/).filter(line => line.trim()).map(placeholderKey));
}

/** Bytes of file names handed to one `stat` process; far below ARG_MAX (1 MiB on macOS, shared with the environment). */
const STAT_ARGUMENT_BYTES = 128 * 1024;
/**
 * macOS only: which of `files` iCloud has evicted, from one `stat` process per chunk of names instead of one per file (a
 * process per file made startup scale with the cabinet). Files that do not exist are simply absent from the answer.
 * Other platforms return undefined. Throws when `stat` fails for any other reason.
 */
export async function datalessFiles(files: string[]): Promise<Set<string> | undefined> {
  if (runtime.platform !== 'darwin') return undefined;
  const dataless = new Set<string>();
  for (let start = 0; start < files.length;) {
    let end = start, bytes = 0;
    do bytes += Buffer.byteLength(files[end++]) + 1; while (end < files.length && bytes + Buffer.byteLength(files[end]) + 1 <= STAT_ARGUMENT_BYTES);
    const chunk = files.slice(start, end);
    start = end;
    let stdout: string;
    try { ({ stdout } = await exec('/usr/bin/stat', ['-f', '%Xf %N', '--', ...chunk])); }
    catch (error) {
      // stat exits 1 when some names are gone and still prints the others.
      const failure = error as { stdout?: unknown; stderr?: unknown };
      const other = String(failure.stderr ?? '').split('\n').filter(line => line.trim() && !/No such file or directory/.test(line));
      if (typeof failure.stdout !== 'string' || other.length) throw error;
      stdout = failure.stdout;
    }
    const asked = new Set(chunk);
    for (const line of stdout.split('\n')) {
      const space = line.indexOf(' ');
      const file = line.slice(space + 1);
      if (space > 0 && asked.has(file) && (Number.parseInt(line.slice(0, space), 16) & SF_DATALESS) !== 0) dataless.add(file);
    }
  }
  return dataless;
}

/** Starts the platform download of an evicted file; on Windows the read itself recalls it, bounded by `timeoutMs`. */
async function recall(file: string, timeoutMs: number): Promise<void> {
  const windows = runtime.platform === 'win32';
  const service = windows ? 'OneDrive' : 'iCloud';
  try {
    if (windows) await powershell(`$s = [IO.File]::OpenRead(${psLiteral(file)}); try { $s.CopyTo([IO.Stream]::Null) } finally { $s.Close() }`, timeoutMs);
    else await exec('/usr/bin/brctl', ['download', file]);
  } catch (error) {
    const failure = error as { code?: unknown; stderr?: unknown; message?: string; killed?: boolean };
    if (failure.killed) throw new FeatureError(503, `${service}에서 파일을 내려받지 못했습니다(${Math.round(timeoutMs / 1000)}초). 네트워크를 확인하고 파일을 한 번 열어 본 뒤 다시 시도하세요: ${path.basename(file)}`);
    const detail = String(failure.stderr ?? '').trim() || failure.message || String(error);
    throw new FeatureError(503, `${service} 내려받기 명령(${windows ? 'PowerShell' : 'brctl'})이 실패했습니다(종료 코드 ${failure.code ?? '알 수 없음'}): ${detail} — ${path.basename(file)}`);
  }
}

/**
 * Reads a cabinet file, downloading it first when iCloud or OneDrive has evicted it. Throws with a clear message when
 * the download does not finish within `timeoutMs`. With `limit`, only the first `limit` bytes are read.
 */
export async function readVerified(file: string, timeoutMs = 120_000, limit?: number): Promise<Buffer> {
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) throw new FeatureError(409, `서류함 파일이 일반 파일이 아닙니다: ${file}`);
  if (await isDataless(file)) {
    const deadline = runtime.now() + timeoutMs;
    await recall(file, timeoutMs);
    while (await isDataless(file)) {
      if (runtime.now() > deadline) throw new FeatureError(503, `${runtime.platform === 'win32' ? 'OneDrive' : 'iCloud'}에서 파일을 내려받지 못했습니다(${Math.round(timeoutMs / 1000)}초). 네트워크를 확인하고 파일을 한 번 열어 본 뒤 다시 시도하세요: ${path.basename(file)}`);
      await runtime.sleep(500);
    }
  }
  if (limit === undefined) return readFile(file);
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(Math.min(limit, info.size));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return head.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

export type DiskState = 'ok' | 'evicted' | 'missing';
/**
 * Presence and iCloud/OneDrive state of a file from its metadata only (never reads content). Only ENOENT means `missing`;
 * other errors propagate. `placeholders` (from `windowsPlaceholders` or `datalessFiles`) answers the evicted question without
 * a probe per file; a single read passes none and probes that file.
 */
export async function diskState(file: string, placeholders?: Set<string>): Promise<{ state: DiskState; size: number; mtimeMs: number }> {
  const info = await stat(file).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; });
  if (!info?.isFile()) return { state: 'missing', size: 0, mtimeMs: 0 };
  const evicted = placeholders ? placeholders.has(placeholderKey(file)) : await isDataless(file);
  return { state: evicted ? 'evicted' : 'ok', size: info.size, mtimeMs: info.mtimeMs };
}

/** Removes `.partial` leftovers of interrupted writes anywhere in the cabinet. */
export async function removeStalePartials(root: string, depth = 4): Promise<number> {
  let removed = 0;
  const entries = await readdir(root, { withFileTypes: true }).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && entry.name.startsWith('.') && entry.name.endsWith('.partial')) { await rm(full, { force: true }); removed++; }
    else if (entry.isDirectory() && !entry.isSymbolicLink() && depth > 0) removed += await removeStalePartials(full, depth - 1);
  }
  return removed;
}

/** `<stem> (YYYY-MM-DD HHmm)<ext>` for a replaced version moved into `.이전 판/`. */
export function previousName(name: string, at: Date, timeZone: string): string {
  const { year, month, day } = localDate(at, timeZone);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map(part => [part.type, part.value]));
  const ext = path.extname(name);
  return `${name.slice(0, name.length - ext.length)} (${year}-${month}-${day} ${parts.hour}${parts.minute})${ext}`;
}
