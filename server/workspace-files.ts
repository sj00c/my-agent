import { randomUUID } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { FeatureError } from './feature-context.js';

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

export interface StagedCall {
  /** Tool arguments with every path pointing into this call's staging folder. */
  arguments: Record<string, unknown>;
  /** Copies files the server created, or changed at an output path, back into the workspace. Paths are as the bot sees them. */
  collect(): Promise<{ saved: string[]; skipped: string[] }>;
  /** Replaces staging, workspace, and other host folders in server text with what the bot sees. */
  text(value: string): string;
  /** Removes the staging folder. */
  dispose(): Promise<void>;
}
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
      await pipeline(input.createReadStream({ autoClose: false }), output.createWriteStream());
      const copied = await lstat(target);
      staged.set(relative, { size: copied.size, mtimeMs: copied.mtimeMs });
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
    if (parameter.output) outputs.add(relativeHost);
    const info = rest.length ? undefined : await lstat(host);
    if (!info) await mkdir(path.dirname(local), { recursive: true, mode: 0o700 });
    else if (info.isFile()) await stageFile(host, relativeHost);
    else if (info.isDirectory()) {
      if (parameter.output) await mkdir(local, { recursive: true, mode: 0o700 });
      else await stageTree(host, relativeHost);
    } else throw refuse('일반 파일이나 폴더가 아닙니다.');
    return local;
  }
  /** Writes one staged file into the workspace without following symlinks at the destination or its folders. */
  async function copyBack(relative: string): Promise<void> {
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
      const output = await open(path.join(current, parts.at(-1)!), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
      await pipeline(source.createReadStream({ autoClose: false }), output.createWriteStream());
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
      const saved: string[] = [], skipped: string[] = [];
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
            if (!outputs.has(child) || (now.size === before.size && now.mtimeMs === before.mtimeMs)) continue;
          }
          const shown = path.posix.join(workspaceMount, ...child.split(path.sep));
          try { await copyBack(child); saved.push(shown); } catch { skipped.push(shown); }
        }
      };
      await walk('');
      return { saved, skipped };
    },
    text(value) {
      let result = value;
      for (const [from, to] of replacements) result = result.split(from).join(to);
      return result;
    },
    dispose,
  };
}
