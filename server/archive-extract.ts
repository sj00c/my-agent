import { gunzipSync } from 'node:zlib';
import { inflateSync } from 'fflate';

/** What an archive holds once unpacked: safe regular files plus every entry that was refused and why. */
export interface ArchiveResult {
  stem: string;
  entries: { path: string; bytes: Uint8Array }[];
  skipped: { path: string; reason: string }[];
}

export const archiveEntryLimit = 500;
const archiveSizeLimit = 200 * 1024 * 1024;

const executableExtensions = new Set(['exe', 'bat', 'cmd', 'com', 'msi', 'ps1', 'sh', 'bash', 'zsh', 'command', 'scpt', 'terminal', 'dmg', 'pkg', 'js', 'vbs', 'jar', 'scr', 'lnk']);
const encryptedReason = '암호가 걸린 압축은 풀지 않습니다';
const entryLimitReason = `파일이 ${archiveEntryLimit}개를 넘어 압축을 풀지 않습니다`;
const sizeLimitReason = `풀린 크기가 ${archiveSizeLimit / 1024 / 1024}MB를 넘어 압축을 풀지 않습니다`;

/** The archive name without its extension(s) and without path separators. */
function archiveStem(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.(?:tar\.gz|tgz|tar|zip)$/i, '').replace(/[\\/:\0]/g, '_').trim();
  return stem || 'archive';
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
const korean = new TextDecoder('euc-kr');
/** Entry names: UTF-8 when flagged or when the bytes are valid UTF-8, else CP949/EUC-KR as old Korean archivers wrote them. */
function decodeName(raw: Uint8Array, flaggedUtf8: boolean): string {
  if (flaggedUtf8) return new TextDecoder('utf-8').decode(raw);
  try { return utf8.decode(raw); } catch { return korean.decode(raw); }
}

/** A cleaned relative POSIX path, or the reason the entry must not be unpacked. */
function cleanPath(name: string): { path: string } | { reason: string } {
  const slashed = name.replace(/\\/g, '/');
  if (slashed.includes('\0')) return { reason: '이름이 올바르지 않습니다' };
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return { reason: '절대 경로는 풀지 않습니다' };
  const parts = slashed.split('/').filter(part => part !== '' && part !== '.');
  if (parts.includes('..')) return { reason: '폴더 밖을 가리키는 경로는 풀지 않습니다' };
  if (!parts.length) return { reason: '이름이 비어 있습니다' };
  return { path: parts.join('/') };
}

/** A reason to leave a validated path out (macOS metadata is dropped silently, executables are listed), or undefined. */
function filterPath(entry: string): { reason?: string } | undefined {
  const parts = entry.split('/');
  if (parts[0] === '__MACOSX' || parts[parts.length - 1]!.startsWith('._')) return {};
  if (parts.some(part => /\.(app|workflow)$/i.test(part))) return { reason: '앱 번들은 풀지 않습니다' };
  const extension = /\.([^./]+)$/.exec(parts[parts.length - 1]!)?.[1]?.toLowerCase();
  if (extension && executableExtensions.has(extension)) return { reason: '실행 파일은 풀지 않습니다' };
}

const emptyResult = (stem: string, reason: string): ArchiveResult => ({ stem, entries: [], skipped: [{ path: '', reason }] });

class Collector {
  readonly result: ArchiveResult;
  private total = 0;
  private count = 0;
  limited?: string;
  constructor(stem: string) { this.result = { stem, entries: [], skipped: [] }; }
  /** Registers a regular file by name; returns the cleaned path when its content should be read. */
  accept(name: string, size: number): string | undefined {
    const cleaned = cleanPath(name);
    if ('reason' in cleaned) { this.result.skipped.push({ path: name, reason: cleaned.reason }); return; }
    const filtered = filterPath(cleaned.path);
    if (filtered) { if (filtered.reason) this.result.skipped.push({ path: cleaned.path, reason: filtered.reason }); return; }
    if (++this.count > archiveEntryLimit) { this.limited = entryLimitReason; return; }
    this.total += size;
    if (this.total > archiveSizeLimit) { this.limited = sizeLimitReason; return; }
    return cleaned.path;
  }
  skip(name: string, reason: string) { this.result.skipped.push({ path: name, reason }); }
  finish(): ArchiveResult {
    return this.limited ? emptyResult(this.result.stem, this.limited) : this.result;
  }
}

function extractZip(stem: string, data: Buffer): ArchiveResult {
  const end = data.lastIndexOf(Buffer.from('504b0506', 'hex'));
  if (end < 0 || end + 22 > data.length) throw new Error('zip 끝 디렉터리를 찾을 수 없습니다');
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) return emptyResult(stem, 'ZIP64 압축은 풀지 않습니다');
  interface Central { name: string; flags: number; method: number; compressed: number; size: number; local: number; mode: number; unix: boolean }
  const central: Central[] = [];
  for (let index = 0; index < count; index++) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) throw new Error('zip 디렉터리가 손상되었습니다');
    const flags = data.readUInt16LE(offset + 8), nameLength = data.readUInt16LE(offset + 28);
    const next = offset + 46 + nameLength + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
    if (next > data.length) throw new Error('zip 디렉터리가 손상되었습니다');
    central.push({
      name: decodeName(data.subarray(offset + 46, offset + 46 + nameLength), (flags & 0x800) !== 0),
      flags, method: data.readUInt16LE(offset + 10), compressed: data.readUInt32LE(offset + 20), size: data.readUInt32LE(offset + 24),
      local: data.readUInt32LE(offset + 42), mode: data.readUInt32LE(offset + 38) >>> 16, unix: data.readUInt16LE(offset + 4) >> 8 === 3,
    });
    offset = next;
  }
  if (central.some(entry => entry.flags & 1)) return emptyResult(stem, encryptedReason);
  const collector = new Collector(stem);
  const reads: { path: string; entry: Central }[] = [];
  for (const entry of central) {
    if (entry.name.endsWith('/')) continue;
    const type = entry.unix ? entry.mode & 0o170000 : 0;
    if (type === 0o120000) { collector.skip(entry.name, '심볼릭 링크는 풀지 않습니다'); continue; }
    if (type !== 0 && type !== 0o100000 && type !== 0o040000) { collector.skip(entry.name, '장치·특수 파일은 풀지 않습니다'); continue; }
    if (entry.size === 0xffffffff || entry.compressed === 0xffffffff) { collector.skip(entry.name, 'ZIP64 항목은 풀지 않습니다'); continue; }
    const accepted = collector.accept(entry.name, entry.size);
    if (accepted) reads.push({ path: accepted, entry });
    if (collector.limited) return collector.finish();
  }
  for (const { path: entryPath, entry } of reads) {
    const at = entry.local;
    if (at + 30 > data.length || data.readUInt32LE(at) !== 0x04034b50) throw new Error(`zip 항목이 손상되었습니다: ${entry.name}`);
    const start = at + 30 + data.readUInt16LE(at + 26) + data.readUInt16LE(at + 28);
    if (start + entry.compressed > data.length) throw new Error(`zip 항목이 손상되었습니다: ${entry.name}`);
    const packed = data.subarray(start, start + entry.compressed);
    let bytes: Uint8Array;
    if (entry.method === 0) bytes = Uint8Array.from(packed);
    else if (entry.method === 8) {
      try { bytes = inflateSync(packed, { out: new Uint8Array(entry.size + 1) }); }
      catch (cause) { throw new Error(`zip 항목을 풀 수 없습니다: ${entry.name}`, { cause }); }
    } else { collector.skip(entry.name, `지원하지 않는 압축 방식입니다 (${entry.method})`); continue; }
    if (bytes.length !== entry.size) throw new Error(`zip 항목 크기가 맞지 않습니다: ${entry.name}`);
    collector.result.entries.push({ path: entryPath, bytes });
  }
  return collector.finish();
}

const isTar = (data: Buffer) => data.length >= 512 && data.subarray(257, 262).toString('latin1') === 'ustar';

/** The value of a pax record (`<length> <key>=<value>\n`), by key. */
function paxValue(block: Buffer, key: string): Uint8Array | undefined {
  for (let offset = 0; offset < block.length;) {
    const space = block.indexOf(0x20, offset);
    if (space < 0) return;
    const length = Number.parseInt(block.subarray(offset, space).toString('latin1'), 10);
    if (!Number.isSafeInteger(length) || length <= space - offset + 1) return;
    const record = block.subarray(space + 1, offset + length - 1);
    const equals = record.indexOf(0x3d);
    if (equals >= 0 && record.subarray(0, equals).toString('latin1') === key) return record.subarray(equals + 1);
    offset += length;
  }
}

function extractTar(stem: string, data: Buffer): ArchiveResult {
  const collector = new Collector(stem);
  const text = (header: Buffer, from: number, length: number) => {
    const slice = header.subarray(from, from + length), zero = slice.indexOf(0);
    return zero < 0 ? slice : slice.subarray(0, zero);
  };
  let longName: Uint8Array | undefined, paxName: Uint8Array | undefined;
  for (let offset = 0; offset + 512 <= data.length;) {
    const header = data.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const size = Number.parseInt(text(header, 124, 12).toString('latin1').trim() || '0', 8);
    const start = offset + 512;
    if (!Number.isSafeInteger(size) || size < 0 || start + size > data.length) throw new Error('tar 항목이 손상되었습니다');
    offset = start + Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(header[156] ?? 0);
    const body = data.subarray(start, start + size);
    if (type === 'L') { longName = text(body, 0, body.length); continue; }
    if (type === 'x') { paxName = paxValue(body, 'path') ?? paxName; continue; }
    if (type === 'g' || type === 'K') continue;
    const prefix = text(header, 345, 155);
    const raw = paxName ?? longName ?? Buffer.concat(prefix.length ? [prefix, Buffer.from('/'), text(header, 0, 100)] : [text(header, 0, 100)]);
    paxName = longName = undefined;
    const name = decodeName(raw, false);
    if (type === '5') continue;
    if (type === '2' || type === '1') { collector.skip(name, type === '2' ? '심볼릭 링크는 풀지 않습니다' : '하드 링크는 풀지 않습니다'); continue; }
    if (type !== '0' && type !== '\0' && type !== '7') { collector.skip(name, '장치·특수 파일은 풀지 않습니다'); continue; }
    const accepted = collector.accept(name, size);
    if (collector.limited) return collector.finish();
    if (accepted) collector.result.entries.push({ path: accepted, bytes: Uint8Array.from(body) });
  }
  return collector.finish();
}

/**
 * Unpacks a file named .zip, .tar, .tgz or .tar.gz (and whose content is that format) into safe relative files; zip-container
 * documents such as hwpx/docx/xlsx are never unpacked.
 * Returns `null` when the bytes are none of those. Unsafe entries (traversal, absolute paths, links, devices),
 * macOS metadata, executables and nested content beyond one level are never extracted; nested archives stay as entries.
 * Malformed archives throw with the cause.
 */
/** Names the user would call an archive. Documents that are zip containers (hwpx, docx, xlsx, pptx, odt, epub…) never are. */
export const isArchiveName = (name: string): boolean => /\.(zip|tar|tgz|tar\.gz)$/i.test(name);

export function extractArchive(name: string, bytes: Uint8Array): ArchiveResult | null {
  if (!isArchiveName(name)) return null;
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stem = archiveStem(name);
  if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50 || data.length >= 22 && data.readUInt32LE(0) === 0x06054b50) return extractZip(stem, data);
  if (isTar(data)) return extractTar(stem, data);
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
    let inner: Buffer;
    try { inner = gunzipSync(data, { maxOutputLength: archiveSizeLimit + 1024 * 1024 }); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') return emptyResult(stem, sizeLimitReason);
      throw new Error('gzip 압축을 풀 수 없습니다', { cause });
    }
    return isTar(inner) ? extractTar(stem, inner) : null;
  }
  return null;
}
