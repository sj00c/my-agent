import { constants, closeSync, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync, openSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { getSystemErrorName } from 'node:util';
import path from 'node:path';
import type * as Koffi from 'koffi';
import type { WorkspaceFile } from '../shared/types.js';

export class FileAccessError extends Error {}

/** My-bot's per-user cache folder: ~/Library/Caches/My-bot (macOS), %LOCALAPPDATA%\My-bot (Windows), ~/.cache/my-bot. */
export function appCacheDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return path.join(homedir(), 'Library', 'Caches', 'My-bot');
  if (platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'My-bot');
  return path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), '.cache'), 'my-bot');
}

/**
 * A private scratch folder (0700) for document builds and one-off model calls. Not under $TMPDIR: Hancom Office for Mac
 * deletes folders there when it quits, which would remove work in progress.
 */
export async function scratchDir(prefix: string): Promise<string> {
  const base = path.join(appCacheDir(), 'work');
  await mkdir(base, { recursive: true, mode: 0o700 });
  return mkdtemp(path.join(base, prefix));
}

// Node has no openat API. Descriptor-relative traversal prevents a concurrently
// replaced ancestor from redirecting a read/write into private application state.
// libc is loaded on first use: Windows has no openat and never loads it.
function loadLibc() {
  const koffi = createRequire(import.meta.url)('koffi') as typeof Koffi;
  const lib = koffi.load(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6');
  return {
    koffi,
    openat: lib.func('int openat(int dirfd, const char *path, int flags, ...)'),
    fdopendir: lib.func('void *fdopendir(int fd)'),
    closedir: lib.func('int closedir(void *dir)'),
    readdir: lib.func(process.platform === 'darwin' && process.arch === 'x64' ? 'readdir$INODE64' : 'readdir', 'void *', ['void *']),
    renameat: lib.func('int renameat(int fromfd, const char *from, int tofd, const char *to)'),
    linkat: lib.func('int linkat(int fromfd, const char *from, int tofd, const char *to, int flags)'),
    unlinkat: lib.func('int unlinkat(int dirfd, const char *path, int flags)'),
  };
}
let libcHandle: ReturnType<typeof loadLibc> | undefined;
const libc = () => libcHandle ??= loadLibc();
/**
 * Windows (or MYBOT_WORKSPACE_FS=path, which tests use to exercise this backend on macOS) has no openat, so every
 * component is lstat-checked (symlinks and junctions refused), files are created with O_EXCL, and each opened handle
 * must match the lstat identity (volume + file index) and resolve via realpath to exactly the expected location below
 * the root's real path (also rejecting 8.3 short-name aliases). Residual race: an ancestor swapped for a junction
 * after the checks and swapped back before the post-open realpath check is not detected; the descriptor backend
 * has no such window.
 */
const pathMode = process.platform === 'win32' || process.env.MYBOT_WORKSPACE_FS === 'path';
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const maxPreviewBytes = 32 * 1024 * 1024;

function fileError(code: string | undefined): NodeJS.ErrnoException {
  return Object.assign(new FileAccessError(code === 'EEXIST' ? '같은 이름의 파일이 이미 있습니다.' : '파일이 없거나 안전하게 접근할 수 없습니다.'), { code });
}
function nativeError(): NodeJS.ErrnoException {
  return fileError(getSystemErrorName(-libc().koffi.errno()));
}
function checked<T>(action: () => T): T {
  try { return action(); }
  catch (error) { throw error instanceof FileAccessError ? error : fileError((error as NodeJS.ErrnoException).code); }
}
function childFd(parent: number, name: string, flags: number, mode = 0): number {
  const fd = libc().openat(parent, name, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 'uint32_t', mode) as number;
  if (fd < 0) throw nativeError();
  return fd;
}

/** Names Windows would alias or misparse: device names (also with an extension), `name:stream`, reserved characters, trailing dots or spaces. */
export function isUnsafeWindowsName(name: string): boolean {
  return /[<>:"|?*]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i.test(name);
}

function partsOf(relative: string): string[] {
  if (!relative || relative.length > 4096 || relative.includes('\\') || /[\x00-\x1f\x7f]/.test(relative) || path.isAbsolute(relative)) throw new FileAccessError('잘못된 파일 경로입니다.');
  const parts = relative.split('/');
  if (parts.length > 20 || parts.some(part => !part || part === '.' || part === '..')) throw new FileAccessError('상위 경로나 빈 경로는 허용되지 않습니다.');
  if (pathMode && parts.some(isUnsafeWindowsName)) throw new FileAccessError('Windows에서 사용할 수 없는 파일 이름입니다.');
  return parts;
}

/** A verified directory; children are opened, created, renamed and linked only by single names inside it. */
interface Directory {
  open(name: string, flags: number, mode?: number): number;
  rename(from: string, to: string): void;
  link(from: string, to: string): void;
  unlink(name: string): void;
  sync(): void;
  close(): void;
}

function descriptorDirectory(fd: number): Directory {
  return {
    open: (name, flags, mode = 0) => childFd(fd, name, flags, mode),
    rename: (from, to) => { if ((libc().renameat(fd, from, fd, to) as number) < 0) throw nativeError(); },
    link: (from, to) => { if ((libc().linkat(fd, from, fd, to, 0) as number) < 0) throw nativeError(); },
    unlink: name => { libc().unlinkat(fd, name, 0); },
    sync: () => fsyncSync(fd),
    close: () => closeSync(fd),
  };
}

/** Case-insensitive like NTFS; a mismatch only ever rejects. */
function assertReal(full: string): void {
  if (realpathSync.native(full).toLowerCase() !== full.toLowerCase()) throw fileError('ELOOP');
}

/** Real path of root/parts after refusing a linked root, any linked or non-directory component, and any alias. */
function verifiedDirectory(root: string, parts: string[]): string {
  return checked(() => {
    const info = lstatSync(root);
    if (info.isSymbolicLink() || !info.isDirectory()) throw fileError('ENOTDIR');
    let directory = realpathSync.native(root);
    for (const part of parts) {
      directory = path.join(directory, part);
      const child = lstatSync(directory);
      if (child.isSymbolicLink() || !child.isDirectory()) throw fileError('ENOTDIR');
    }
    assertReal(directory);
    return directory;
  });
}

function pathDirectory(directory: string): Directory {
  const at = (name: string) => path.join(directory, name);
  return {
    open(name, flags, mode = 0) {
      const full = at(name);
      let before: BigIntStats | undefined;
      try { before = lstatSync(full, { bigint: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !(flags & constants.O_CREAT)) throw fileError((error as NodeJS.ErrnoException).code); }
      if (before && (before.isSymbolicLink() || !before.isFile())) throw fileError('ELOOP');
      const fd = checked(() => openSync(full, flags, mode));
      try {
        const after = fstatSync(fd, { bigint: true });
        if (before && (after.dev !== before.dev || after.ino !== before.ino)) throw fileError('ELOOP');
        checked(() => assertReal(full));
        return fd;
      } catch (error) { closeSync(fd); throw error; }
    },
    rename: (from, to) => { checked(() => { assertReal(directory); renameSync(at(from), at(to)); }); },
    link: (from, to) => { checked(() => { assertReal(directory); linkSync(at(from), at(to)); }); },
    unlink: name => { try { unlinkSync(at(name)); } catch { /* Already gone. */ } },
    sync() { /* Windows cannot fsync a directory handle; file data is flushed before commit. */ },
    close() { /* No handle is held. */ },
  };
}

function openDirectory(root: string, parts: string[]): Directory {
  if (pathMode) return pathDirectory(verifiedDirectory(root, parts));
  let parent = openSync(root, directoryFlags);
  try {
    for (const part of parts) {
      const next = childFd(parent, part, directoryFlags);
      closeSync(parent); parent = next;
    }
    return descriptorDirectory(parent);
  } catch (error) { closeSync(parent); throw error; }
}

/** Caller owns the returned descriptor. Never reopen its pathname. */
export function openWorkspaceFileSync(root: string, relative: string, flags = constants.O_RDONLY, mode = 0o600): number {
  const parts = partsOf(relative);
  const parent = openDirectory(root, parts.slice(0, -1));
  try {
    const fd = parent.open(parts[parts.length - 1]!, flags, mode);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new FileAccessError('작업 폴더의 링크되지 않은 일반 파일만 열 수 있습니다.');
      return fd;
    } catch (error) { closeSync(fd); throw error; }
  } finally { parent.close(); }
}

/**
 * Copies a stable source into an exclusively created sibling temporary file, then commits it.
 * A failed copy never modifies an existing destination. Without overwrite, commit is an atomic no-clobber link.
 */
export function copyWorkspaceFileAtomic(sourceRoot: string, sourceRelative: string, destRoot: string, destRelative: string, options: { overwrite: boolean; maxBytes: number }): number {
  const destParts = partsOf(destRelative);
  const name = destParts[destParts.length - 1]!;
  const source = openWorkspaceFileSync(sourceRoot, sourceRelative);
  try {
    const before = fstatSync(source, { bigint: true });
    if (before.size > BigInt(options.maxBytes)) throw new FileAccessError(`파일은 ${Math.floor(options.maxBytes / 1024 / 1024)}MB 이하만 복사할 수 있습니다.`);
    const parent = openDirectory(destRoot, destParts.slice(0, -1));
    try {
      const temporary = `.${name.slice(0, 200)}.${randomBytes(8).toString('hex')}.mybot-partial`;
      const target = parent.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      let committed = false, open = true;
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        let offset = 0;
        for (;;) {
          const count = readSync(source, buffer, 0, buffer.length, offset);
          if (!count) break;
          if (offset + count > options.maxBytes) throw new FileAccessError('복사 중 원본 크기가 한도를 넘었습니다.');
          let written = 0;
          while (written < count) written += writeSync(target, buffer, written, count - written, offset + written);
          offset += count;
        }
        const after = fstatSync(source, { bigint: true });
        if (BigInt(offset) !== before.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new FileAccessError('복사 중 원본 파일이 변경되었습니다. 기존 대상 파일은 그대로입니다.');
        fsyncSync(target);
        closeSync(target); open = false;
        if (options.overwrite) parent.rename(temporary, name);
        else {
          parent.link(temporary, name);
          parent.unlink(temporary);
        }
        committed = true;
        try { parent.sync(); } catch { /* Directory fsync is unsupported on some filesystems; data is already flushed. */ }
        return offset;
      } finally {
        if (open) closeSync(target);
        if (!committed) parent.unlink(temporary);
      }
    } finally { parent.close(); }
  } finally { closeSync(source); }
}

/**
 * Creates `relative` (folders included) inside the workspace with exclusive create; never follows a symlinked folder out
 * of the workspace. Throws EEXIST when the file already exists.
 */
export async function writeNewWorkspaceFile(root: string, relative: string, bytes: Uint8Array, mode = 0o644): Promise<void> {
  const parts = partsOf(relative);
  const base = await realpath(root);
  let current = base;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const info = await lstat(current).catch(() => null);
    if (!info) { await mkdir(current, { mode: 0o755 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }); continue; }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new FileAccessError(`작업 폴더 안의 실제 폴더가 아닙니다: ${part}`);
  }
  const fd = openWorkspaceFileSync(base, relative, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try {
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset, offset);
  } finally { closeSync(fd); }
}

/** Compatibility path resolver; use openWorkspaceFileSync for actual IO. */
export async function resolveWorkspaceFile(root: string, relative: string): Promise<string> {
  const fd = openWorkspaceFileSync(root, relative);
  closeSync(fd);
  return path.resolve(root, relative);
}

export interface WorkspaceSnapshot { bytes: Buffer; version: string; size: number; modifiedAt: string }
function snapshot(fd: number, maxBytes: number): WorkspaceSnapshot {
  const before = fstatSync(fd, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) throw new FileAccessError('일반 파일만 읽을 수 있습니다.');
  if (before.size > BigInt(maxBytes)) throw new FileAccessError(`미리보기는 ${Math.floor(maxBytes / 1024 / 1024)}MB 이하 파일만 지원합니다.`);
  const bytes = Buffer.alloc(Number(before.size));
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!count) break;
    offset += count;
  }
  const after = fstatSync(fd, { bigint: true });
  if (offset !== bytes.length || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new FileAccessError('파일이 변경 중입니다. 잠시 후 새로고침하세요.');
  return { bytes, version: `"${createHash('sha256').update(bytes).update(`${after.dev}:${after.ino}:${after.mtimeNs}:${after.ctimeNs}`).digest('hex')}"`, size: bytes.length, modifiedAt: new Date(Number(after.mtimeMs)).toISOString() };
}
export function readWorkspaceFile(root: string, relative: string, maxBytes = maxPreviewBytes): WorkspaceSnapshot {
  const fd = openWorkspaceFileSync(root, relative);
  try { return snapshot(fd, maxBytes); } finally { closeSync(fd); }
}

/** Synchronous bounded transaction: SDK launch cannot interleave on this event loop. */
export function editWorkspaceText(root: string, relative: string, text: string, version: string, assertIdle: () => void): WorkspaceSnapshot {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > 2 * 1024 * 1024) throw new FileAccessError('편집은 2MB 이하 텍스트만 지원합니다.');
  assertIdle();
  const fd = openWorkspaceFileSync(root, relative, constants.O_RDWR);
  try {
    const current = snapshot(fd, 2 * 1024 * 1024);
    if (current.version !== version) throw Object.assign(new FileAccessError('파일이 변경되었습니다. 편집 내용을 복사한 뒤 최신 파일을 다시 불러오세요.'), { status: 412 });
    if (decodeWorkspaceText(current.bytes) === null) throw new FileAccessError('바이너리 파일은 텍스트로 편집할 수 없습니다.');
    assertIdle();
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset, offset);
    ftruncateSync(fd, bytes.length);
    fsyncSync(fd);
    return snapshot(fd, 2 * 1024 * 1024);
  } finally { closeSync(fd); }
}

export function decodeWorkspaceText(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return /[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text) ? null : text;
  } catch { return null; }
}

/** PNG, JPEG, WebP or GIF from the first 12 bytes (the formats a model reads as an image), else null. */
export function imageMimeType(head: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null {
  if (head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (head[0] === 255 && head[1] === 216 && head[2] === 255) return 'image/jpeg';
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (head.toString('ascii', 0, 6) === 'GIF87a' || head.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  return null;
}

export async function listFiles(root: string): Promise<WorkspaceFile[]> {
  const files: WorkspaceFile[] = [];
  let visited = 0;
  const add = (child: string, size: number, modified: Date) => {
    if (files.length >= 1000) throw new FileAccessError('파일이 1,000개를 초과하여 목록을 표시할 수 없습니다.');
    files.push({ path: child, size, modifiedAt: modified.toISOString() });
  };
  const count = () => { if (++visited > 10000) throw new FileAccessError('폴더 항목이 10,000개를 초과하여 목록을 표시할 수 없습니다.'); };
  function walkPaths(directory: string, prefix: string, depth: number): void {
    for (const name of checked(() => readdirSync(directory))) {
      count();
      if (/[\\/\x00-\x1f\x7f]/.test(name) || isUnsafeWindowsName(name)) continue;
      const full = path.join(directory, name);
      const child = prefix ? `${prefix}/${name}` : name;
      // lstat is authoritative: symlinks and junctions are neither files nor directories here.
      let stat;
      try { stat = lstatSync(full); } catch { continue; }
      if (stat.isDirectory() && depth < 20) {
        try { assertReal(full); } catch { continue; }
        walkPaths(full, child, depth + 1);
      } else if (stat.isFile() && stat.nlink === 1) add(child, stat.size, stat.mtime);
    }
  }
  function walk(fd: number, prefix: string, depth: number): void {
    const { koffi, fdopendir, readdir, closedir } = libc();
    const scanFd = childFd(fd, '.', directoryFlags);
    const dir = fdopendir(scanFd);
    if (!dir) { const error = nativeError(); closeSync(scanFd); throw error; }
    try {
      for (;;) {
        koffi.errno(0);
        const pointer = readdir(dir);
        if (!pointer) { if (koffi.errno()) throw nativeError(); break; }
        const nameOffset = process.platform === 'darwin' ? 21 : 19;
        const recordLength = koffi.decode(pointer, 16, 'uint16_t') as number;
        const entryType = koffi.decode(pointer, nameOffset - 1, 'uint8_t') as number;
        const nameLength = process.platform === 'darwin' ? koffi.decode(pointer, 18, 'uint16_t') as number : recordLength - nameOffset;
        if (nameLength < 1 || nameLength > 1024 || nameLength > recordLength - nameOffset) throw new FileAccessError('잘못된 디렉터리 항목입니다.');
        const nameBytes = Buffer.from(koffi.decode(pointer, nameOffset, 'uint8_t', nameLength) as number[]);
        const name = nameBytes.subarray(0, nameBytes.indexOf(0) < 0 ? nameBytes.length : nameBytes.indexOf(0)).toString('utf8');
        if (name === '.' || name === '..') continue;
        count();
        if (/[\\/\x00-\x1f\x7f]/.test(name)) continue;
        const child = prefix ? `${prefix}/${name}` : name;
        // d_type is only a hint; every descriptor is checked after opening.
        if (entryType !== 4 && entryType !== 8 && entryType !== 0) continue;
        let target: number;
        try { target = childFd(fd, name, constants.O_RDONLY); } catch { continue; }
        try {
          const stat = fstatSync(target);
          if (stat.isDirectory() && depth < 20) walk(target, child, depth + 1);
          else if (stat.isFile() && stat.nlink === 1) add(child, stat.size, stat.mtime);
        } finally { closeSync(target); }
      }
    } finally { closedir(dir); }
  }
  if (pathMode) walkPaths(verifiedDirectory(root, []), '', 1);
  else {
    const rootFd = openSync(root, directoryFlags);
    try { walk(rootFd, '', 1); } finally { closeSync(rootFd); }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export async function uploadFile(root: string, name: string, bytes: Buffer): Promise<void> {
  if (!name || name.length > 240 || name === '.' || name === '..' || /[/\\\x00-\x1f\x7f]/.test(name) || (pathMode && isUnsafeWindowsName(name))) throw new FileAccessError('파일명에 경로나 제어 문자를 사용할 수 없습니다.');
  const parent = openDirectory(root, []);
  try {
    const fd = parent.open(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset, offset);
    } finally { closeSync(fd); }
  } finally { parent.close(); }
}
