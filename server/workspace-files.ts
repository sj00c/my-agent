import { randomUUID } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { gunzipSync as zlibGunzip } from 'node:zlib';
import { unzipSync } from 'fflate';
import { FeatureError } from './feature-context.js';
import { reservedDocuments } from '../shared/connectors.js';

/** Where a bot sees its own workspace inside its container. */
export const workspaceMount = '/workspace';
/** Bytes of workspace files one call may hand to a server. */
export const stageLimit = 100 * 1024 * 1024;
const stageEntryLimit = 5000;

interface Schema { type?: unknown; description?: unknown; properties?: unknown; items?: unknown; anyOf?: unknown; oneOf?: unknown; allOf?: unknown }
/** A tool argument that names a file or folder; `output` when the server writes there. */
export interface PathParameter { name: string; output: boolean }

const words = (list: string) => new Set(list.split(' '));
/** Name words that make a string argument a file or folder path. */
const pathWords = words('path paths file files filepath filepaths dir dirs directory directories folder folders src dest destination outdir outfile infile');
/** Name words that are a path only when the description says so (`output` may be a format, `template` a built-in name). */
const weakWords = words('input output out source target template into');
/** Name words that describe something about a file rather than its location (`file_name`, `output_format`). */
const qualifierWords = words('name names type types format formats ext extension extensions size count id ids url urls uri content contents data text mode kind encoding pattern patterns glob mime');
const outputWords = words('output outputs out outdir outfile dest destination target into save export');
const pathDescription = /\b(?:file|folder|directory)\b|(?:^|[^\w])path\b|경로|폴더|디렉토리|디렉터리/i;

function variants(schema: unknown): Schema[] {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [];
  const node = schema as Schema;
  return [node, ...[node.anyOf, node.oneOf, node.allOf].flatMap(list => Array.isArray(list) ? list.flatMap(variants) : [])];
}
const acceptsString = (schema: unknown): boolean => variants(schema).some(node => node.type === 'string' || (Array.isArray(node.type) && node.type.includes('string'))
  || (node.type === undefined && node.properties === undefined && node.items === undefined && node.anyOf === undefined && node.oneOf === undefined && node.allOf === undefined));
function itemsOf(schema: unknown): unknown {
  const items = variants(schema).map(node => node.items).filter(item => item && typeof item === 'object' && !Array.isArray(item));
  return items.length > 1 ? { anyOf: items } : items[0];
}
function propertiesOf(schema: unknown): Record<string, unknown> {
  return Object.assign({}, ...variants(schema).map(node => node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties) ? node.properties : {})) as Record<string, unknown>;
}

/** Whether a property (by name, description, and type) holds file or folder paths. */
export function pathParameter(name: string, schema: unknown): PathParameter | undefined {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (parts.some(part => qualifierWords.has(part)) || !(acceptsString(schema) || acceptsString(itemsOf(schema)))) return;
  const description = variants(schema).map(node => typeof node.description === 'string' ? node.description : '').join(' ');
  if (!parts.some(part => pathWords.has(part)) && !(parts.some(part => weakWords.has(part)) && pathDescription.test(description))) return;
  return { name, output: parts.some(part => outputWords.has(part)) };
}
/** Every file or folder parameter of an input schema, nested objects and arrays included (`a.b`, `list[].c`). */
export function pathParameters(schema: unknown, prefix = ''): (PathParameter & { location: string })[] {
  const found: (PathParameter & { location: string })[] = [];
  for (const [key, child] of Object.entries(propertiesOf(schema))) {
    const parameter = pathParameter(key, child);
    if (parameter) { found.push({ ...parameter, location: `${prefix}${key}` }); continue; }
    found.push(...pathParameters(child, `${prefix}${key}.`), ...pathParameters(itemsOf(child), `${prefix}${key}[].`));
  }
  return found;
}
/** The tool names a file or folder it writes to. */
export const writesFiles = (schema: unknown): boolean => pathParameters(schema).some(parameter => parameter.output);

type PathMapper = (value: string, parameter: PathParameter) => Promise<string>;
async function mapValue(schema: unknown, value: unknown, parameter: PathParameter | undefined, map: PathMapper): Promise<unknown> {
  if (typeof value === 'string') return parameter && acceptsString(schema) ? await map(value, parameter) : value;
  if (Array.isArray(value)) {
    const items = itemsOf(schema), mapped: unknown[] = [];
    for (const entry of value) mapped.push(await mapValue(items, entry, parameter, map));
    return mapped;
  }
  if (value && typeof value === 'object') {
    const properties = propertiesOf(schema), mapped: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (!Object.hasOwn(properties, key)) { mapped[key] = entry; continue; }
      const child = pathParameter(key, properties[key]);
      // An empty optional path means "not given"; it must not fall back to the server's own folder.
      if (child && entry === '') continue;
      mapped[key] = await mapValue(properties[key], entry, child, map);
    }
    return mapped;
  }
  return value;
}

/** Removes per-call folders left behind by a crash; live calls finish within minutes, so only older folders are touched. */
export async function clearStaleStages(stageRoot: string, maxAgeMs = 60 * 60 * 1000): Promise<void> {
  for (const entry of await readdir(stageRoot).catch(() => [])) {
    const folder = path.join(stageRoot, entry);
    const info = await lstat(folder).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > maxAgeMs) await rm(folder, { recursive: true, force: true });
  }
}

const inside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

/**
 * Workspace folders holding read-only copies of received files (`in/<요청 폴더>/`). The originals live in the 서류함; only
 * the app writes here, never shell, file writes, transfers, or connectors.
 */
export const readOnlyInputDirs = ['in'] as const;
/** Whether a resolved path is a read-only input folder or inside one (both paths already resolved through symlinks). */
export function isReadOnlyInput(workspaceReal: string, targetReal: string): boolean {
  if (!inside(workspaceReal, targetReal)) return false;
  const first = path.relative(workspaceReal, targetReal).split(path.sep)[0];
  return (readOnlyInputDirs as readonly string[]).includes(first ?? '');
}
/** A workspace-relative path (either separator, optional /workspace/ prefix) that names a read-only input folder or something inside one. */
export const isReadOnlyInputRelative = (relative: string): boolean =>
  (readOnlyInputDirs as readonly string[]).includes(relative.replace(/^\/workspace(?=[\\/]|$)/, '').split(/[\\/]+/).filter(part => part && part !== '.')[0] ?? '');
const reservedExtensions = new Set<string>(reservedDocuments.extensions);
/** The name ends in a Korean document extension (`.hwp`, `.hwpx`, templates). */
export const hasReservedExtension = (name: string): boolean => reservedExtensions.has(path.extname(name).slice(1).toLowerCase());
const cfbMagic = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const zipMagic = Buffer.from('504b0304', 'hex');
const gzipMagic = Buffer.from('1f8b', 'hex');
const appleDoubleMagic = Buffer.from('00051607', 'hex');
/** Compressed or archive formats with no decoder here (bzip2, xz, 7z, rar, zstd, lzip): their content cannot be shown. */
const opaqueArchives = ['425a68', 'fd377a585a00', '377abcaf271c', '52617221', '28b52ffd', '4c5a4950'].map(hex => Buffer.from(hex, 'hex'));
/** Tar entry types that carry no file content of their own (directories, links, pax and GNU long-name records). */
const tarSkipped = new Set(['1', '2', '5', 'x', 'g', 'L', 'K']);
/** Bytes unpacked while looking inside archives (shared by every file of one check), and how deep archives may nest. */
export const archiveScanLimit = 128 * 1024 * 1024;
const archiveDepthLimit = 3;
export interface ScanBudget { left: number }

/** An HWP 5 compound file (FileHeader signature) or an older HWP that starts with the signature itself. */
const isHwpBinary = (data: Buffer) => data.subarray(0, reservedDocuments.hwpSignature.length).toString('latin1') === reservedDocuments.hwpSignature
  || (data.subarray(0, 8).equals(cfbMagic) && data.includes(reservedDocuments.hwpSignature, 0, 'latin1'));
const view = (data: Uint8Array) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);
/** Whether any entry in a zip's central directory is encrypted (general-purpose flag bit 0); the unzip library would return ciphertext. */
function zipEncrypted(data: Buffer): boolean {
  const end = data.lastIndexOf(Buffer.from('504b0506', 'hex'));
  if (end < 0 || end + 22 > data.length) return false;
  let offset = data.readUInt32LE(end + 16);
  for (let index = 0, count = data.readUInt16LE(end + 10); index < count && offset + 46 <= data.length; index++) {
    if (data.readUInt32LE(offset) !== 0x02014b50) return false;
    if (data.readUInt16LE(offset + 8) & 1) return true;
    offset += 46 + data.readUInt16LE(offset + 28) + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
  }
  return false;
}

/**
 * The Korean documents (HWP/HWPX) a file is or carries: the file itself when it is one by extension or content (so a renamed
 * file still counts), else every one inside zip, gzip and tar archives, nested ones included. Fails closed: `null` stands for
 * content that could not be established (an archive format with no decoder here, damaged or encrypted data, an entry over the
 * scan budget, nesting deeper than three), which no provenance can match. Empty: no Korean document.
 */
export function reservedParts(name: string, bytes?: Uint8Array, budget: ScanBudget = { left: archiveScanLimit }): (Buffer | null)[] {
  const scan = (entry: string, data: Buffer, depth: number): (Buffer | null)[] => {
    // macOS archivers add `._name` AppleDouble files (extended attributes) beside each file; they hold no document.
    if (path.basename(entry).startsWith('._') && data.subarray(0, 4).equals(appleDoubleMagic)) return [];
    if (hasReservedExtension(entry) || isHwpBinary(data)) return [data];
    const zip = data.length >= 30 && data.subarray(0, 4).equals(zipMagic), gzip = data.length >= 18 && data.subarray(0, 2).equals(gzipMagic);
    const tar = data.length >= 512 && data.subarray(257, 262).toString('latin1') === 'ustar';
    if (opaqueArchives.some(magic => data.subarray(0, magic.length).equals(magic))) return [null];
    if ((zip || gzip || tar) && depth >= archiveDepthLimit) return [null];
    if (zip) {
      // The HWPX layout: a leading stored `mimetype` entry (checked from the local header, so a damaged file still counts).
      const nameLength = data.readUInt16LE(26), start = 30 + nameLength + data.readUInt16LE(28);
      if (data.subarray(30, 30 + nameLength).toString('latin1') === 'mimetype'
        && data.subarray(start, start + reservedDocuments.hwpxMimetype.length).toString('latin1') === reservedDocuments.hwpxMimetype) return [data];
      if (zipEncrypted(data)) return [null];
      let files: Record<string, Uint8Array>, skipped = false;
      try {
        files = unzipSync(data, { filter(file) {
          if (file.originalSize > budget.left) { skipped = true; return false; }
          budget.left -= file.originalSize;
          return true;
        } });
      } catch { return [null]; }
      const mimetype = files.mimetype;
      // An HWPX is itself a zip; its mimetype entry may be stored or compressed.
      if (mimetype && view(mimetype).toString('latin1').trim() === reservedDocuments.hwpxMimetype) return [data];
      return [...(skipped ? [null] : []), ...Object.entries(files).flatMap(([entryName, content]) => scan(entryName, view(content), depth + 1))];
    }
    if (gzip) {
      let unpacked: Buffer;
      try { unpacked = zlibGunzip(data, { maxOutputLength: Math.max(1, budget.left) }); } catch { return [null]; }
      budget.left -= unpacked.length;
      return scan(entry.replace(/\.(?:gz|tgz)$/i, match => match.toLowerCase() === '.tgz' ? '.tar' : ''), unpacked, depth + 1);
    }
    if (tar) {
      const parts: (Buffer | null)[] = [];
      for (let offset = 0; offset + 512 <= data.length;) {
        const header = data.subarray(offset, offset + 512);
        if (header.every(byte => byte === 0)) break;
        const field = (at: number, length: number) => header.subarray(at, at + length).toString('utf8').replace(/\0.*$/s, '');
        const entryName = `${field(345, 155) ? `${field(345, 155)}/` : ''}${field(0, 100)}`;
        const size = Number.parseInt(field(124, 12).trim() || '0', 8);
        const start = offset + 512;
        if (!Number.isSafeInteger(size) || size < 0 || start + size > data.length) { parts.push(null); break; }
        const type = String.fromCharCode(header[156] ?? 0);
        if (type === '0' || type === '\0' || type === '7') parts.push(...scan(entryName, data.subarray(start, start + size), depth + 1));
        else if (!tarSkipped.has(type)) parts.push(null);
        offset = start + Math.ceil(size / 512) * 512;
      }
      return parts;
    }
    return [];
  };
  if (!bytes) return hasReservedExtension(name) ? [null] : [];
  return scan(name, view(bytes), 0);
}
export interface StagedCall {
  /** Tool arguments with every path pointing into this call's staging folder. */
  arguments: Record<string, unknown>;
  /**
   * Copies files the server created, or changed at an output path, back into the workspace under new names (existing files are
   * never replaced). Paths are as the bot sees them. `refused`: files aimed at the read-only received-file folder `in/`, never copied back. `discarded`: inputs the server changed in place, left as they were in the workspace.
   */
  collect(): Promise<CollectedFiles>;
  /** Replaces staging, workspace, and other host folders in server text with what the bot sees. */
  text(value: string): string;
  /** Removes the staging folder. */
  dispose(): Promise<void>;
}
export interface CollectedFiles { saved: string[]; skipped: string[]; refused: string[]; discarded: string[] }
export interface StageOptions {
  /** The calling bot's workspace on this Mac. */
  workspace: string;
  /** Parent of per-call folders: not under TMPDIR (Hancom Office for Mac clears it) and without dot folders (kordoc refuses to write there). */
  stageRoot: string;
  schema: unknown;
  input: Record<string, unknown>;
  limit?: number;
  /** Host folders never shown to the bot, with their replacement label. */
  hide?: [folder: string, label: string][];
  /**
   * Set for tools that are not read-only (the server may send or publish what it gets): called with every staged input file
   * as the bot names it (`/`-separated) and its bytes; throwing refuses the call before the server sees it.
   */
  sendable?: (relative: string, bytes: Buffer) => unknown;
}

/**
 * Prepares a tool call whose path arguments refer to the calling bot's workspace. Paths may be workspace-relative or
 * `/workspace/...`; anything else (host paths, `..` escapes, symlinks leaving the workspace) is refused before the server sees
 * it. Named inputs are copied (without following symlinks) into a fresh per-call folder that the server works in, so it
 * never touches the workspace itself; `collect` copies results back.
 */
export async function stageWorkspaceFiles(options: StageOptions): Promise<StagedCall> {
  const limit = options.limit ?? stageLimit;
  let workspace: string;
  try { workspace = await realpath(options.workspace); } catch { throw new FeatureError(409, '이 봇의 작업 폴더를 찾을 수 없습니다.'); }
  await mkdir(options.stageRoot, { recursive: true, mode: 0o700 });
  const stageRoot = await realpath(options.stageRoot);
  const folder = path.join(stageRoot, randomUUID());
  await mkdir(folder, { mode: 0o700 });
  /** Workspace-relative files copied in, with their state right after copying. */
  const staged = new Map<string, { size: number; mtimeMs: number }>();
  const outputs = new Set<string>();
  let bytes = 0, entries = 0;

  async function stageFile(source: string, relative: string): Promise<void> {
    if (staged.has(relative)) return;
    if (++entries > stageEntryLimit) throw new FeatureError(413, `한 번에 넘길 수 있는 파일은 최대 ${stageEntryLimit}개입니다.`);
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await input.stat();
      if (!info.isFile()) throw new FeatureError(400, `${path.join(workspaceMount, relative)}: 일반 파일이 아닙니다.`);
      bytes += info.size;
      if (bytes > limit) throw new FeatureError(413, `넘길 파일이 너무 큽니다. 한 번에 최대 ${Math.round(limit / 1024 / 1024)}MB까지 넘길 수 있습니다.`);
      const target = path.join(folder, relative);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const output = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      // The sendable check needs the bytes: read the source once and write that same buffer.
      let content: Buffer | undefined;
      if (options.sendable) {
        content = await input.readFile();
        try { await output.writeFile(content); } finally { await output.close(); }
      } else await pipeline(input.createReadStream({ autoClose: false }), output.createWriteStream());
      const copied = await lstat(target);
      staged.set(relative, { size: copied.size, mtimeMs: copied.mtimeMs });
      if (options.sendable && content) options.sendable(relative.split(path.sep).join('/'), content);
    } finally { await input.close(); }
  }
  /** Copies a folder's regular files; symlinks inside are skipped, never followed. */
  async function stageTree(source: string, relative: string): Promise<void> {
    await mkdir(path.join(folder, relative), { recursive: true, mode: 0o700 });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (++entries > stageEntryLimit) throw new FeatureError(413, `한 번에 넘길 수 있는 파일은 최대 ${stageEntryLimit}개입니다.`);
      if (entry.isFile()) await stageFile(path.join(source, entry.name), path.join(relative, entry.name));
      else if (entry.isDirectory()) await stageTree(path.join(source, entry.name), path.join(relative, entry.name));
    }
  }
  async function stagePath(value: string, parameter: PathParameter): Promise<string> {
    const refuse = (reason: string) => new FeatureError(400, `${parameter.name} ${JSON.stringify(value.slice(0, 200))}: ${reason} 봇 작업 폴더 기준 상대 경로나 ${workspaceMount}/... 경로만 쓸 수 있습니다.`);
    if (!value || value.includes('\0')) throw refuse('잘못된 경로입니다.');
    let relative: string;
    if (value === workspaceMount || value.startsWith(`${workspaceMount}/`)) relative = value.slice(workspaceMount.length);
    else if (path.isAbsolute(value) || value.startsWith('~')) throw refuse('이 Mac의 경로는 쓸 수 없습니다.');
    else relative = value;
    const target = path.resolve(workspace, `.${path.sep}${relative}`);
    if (!inside(workspace, target)) throw refuse('작업 폴더 밖을 가리킵니다.');
    // The deepest existing part decides where the path really leads; a file that does not exist yet is checked by its folder.
    let existing = target;
    const rest: string[] = [];
    while (!(await lstat(existing).catch(() => undefined))) { rest.unshift(path.basename(existing)); existing = path.dirname(existing); }
    let real: string;
    try { real = await realpath(existing); } catch { throw refuse('대상이 없는 바로가기(심볼릭 링크)입니다.'); }
    if (!inside(workspace, real)) throw refuse('작업 폴더 밖을 가리키는 바로가기(심볼릭 링크)입니다.');
    const host = path.join(real, ...rest), relativeHost = path.relative(workspace, host), local = path.join(folder, relativeHost);
    if (parameter.output) {
      // in/ holds read-only copies of received files; connector results go elsewhere.
      if (isReadOnlyInput(workspace, host)) throw refuse(`${readOnlyInputDirs.join('/·')}/ 폴더는 받은 파일의 읽기 전용 사본이라 연결 도구가 쓸 수 없습니다. 다른 폴더에 저장하세요.`);
      outputs.add(relativeHost);
    }
    const info = rest.length ? undefined : await lstat(host);
    if (!info) await mkdir(path.dirname(local), { recursive: true, mode: 0o700 });
    else if (info.isFile()) await stageFile(host, relativeHost);
    else if (info.isDirectory()) {
      if (parameter.output) await mkdir(local, { recursive: true, mode: 0o700 });
      else await stageTree(host, relativeHost);
    } else throw refuse('일반 파일이나 폴더가 아닙니다.');
    return local;
  }
  /**
   * Writes one staged file into the workspace without following symlinks at the destination or its folders. An existing file is
   * never replaced: the copy gets the first free `name-2.ext`, `name-3.ext`, … Returns the workspace-relative path written.
   */
  async function copyBack(relative: string): Promise<string> {
    const parts = relative.split(path.sep);
    let current = workspace;
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      const info = await lstat(current).catch(() => undefined);
      if (!info) await mkdir(current);
      else if (!info.isDirectory()) throw new Error('Not a folder.');
    }
    const source = await open(path.join(folder, relative), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const name = parts.at(-1)!, extension = path.extname(name), stem = name.slice(0, name.length - extension.length);
      for (let index = 1; index <= 100; index++) {
        const chosen = index === 1 ? name : `${stem}-${index}${extension}`;
        let output;
        try { output = await open(path.join(current, chosen), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue; throw error; }
        await pipeline(source.createReadStream({ autoClose: false }), output.createWriteStream());
        return path.join(...parts.slice(0, -1), chosen);
      }
      throw new Error('No free name.');
    } finally { await source.close(); }
  }
  const dispose = () => rm(folder, { recursive: true, force: true });
  let mapped: Record<string, unknown>;
  try { mapped = await mapValue(options.schema, options.input, undefined, stagePath) as Record<string, unknown>; } catch (error) { await dispose(); throw error; }

  const replacements = ([[folder, workspaceMount], [workspace, workspaceMount], [options.workspace, workspaceMount], [stageRoot, '[My-bot 임시 폴더]'], [options.stageRoot, '[My-bot 임시 폴더]'], ...(options.hide ?? [])] as [string, string][])
    .filter(([from]) => from && from !== path.sep);
  return {
    arguments: mapped,
    async collect() {
      const saved: string[] = [], skipped: string[] = [], refused: string[] = [], discarded: string[] = [];
      const show = (relative: string) => path.posix.join(workspaceMount, ...relative.split(path.sep));
      const walk = async (relative: string): Promise<void> => {
        let list: Dirent[];
        try { list = await readdir(path.join(folder, relative), { withFileTypes: true }); } catch { return; }
        for (const entry of list) {
          const child = path.join(relative, entry.name);
          if (entry.isDirectory()) { await walk(child); continue; }
          if (!entry.isFile()) continue;
          const before = staged.get(child);
          if (before) {
            const now = await lstat(path.join(folder, child));
            if (now.size === before.size && now.mtimeMs === before.mtimeMs) continue;
            // An input the server edited in place: the workspace original stays as it was.
            if (!outputs.has(child)) { discarded.push(show(child)); continue; }
          }
          if (isReadOnlyInputRelative(child)) { refused.push(show(child)); continue; }
          try { saved.push(show(await copyBack(child))); } catch { skipped.push(show(child)); }
        }
      };
      await walk('');
      return { saved, skipped, refused, discarded };
    },
    text(value) {
      let result = value;
      for (const [from, to] of replacements) {
        // On Windows the rest of a replaced path still has backslashes; show it with the same forward slashes as the mount.
        if (path.sep !== '\\') { result = result.split(from).join(to); continue; }
        const parts = result.split(from);
        result = parts.reduce((text, part) => {
          // Segments may contain spaces ("My Documents"); a line break, quote or a character Windows forbids in names ends the path.
          const rest = /^(?:\\[^\r\n"'<>|*?:\\]+)*/.exec(part)![0];
          return text + to + rest.replaceAll('\\', '/') + part.slice(rest.length);
        });
      }
      return result;
    },
    dispose,
  };
}
