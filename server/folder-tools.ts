import { randomUUID } from 'node:crypto';
import { open, lstat, mkdir, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FeatureError, requireSession, type FeatureContext, type FeatureService, type LocalTool, type PreparedCall, type ToolContext, type ToolResult } from './feature-context.js';
import { hostSettings, resolveConnectedPath } from './host-policy.js';
import { readWorkspaceFile } from './files.js';
import { taskRegistry } from './tasks.js';

const listLimit = 500;
const readLimit = 256 * 1024;
const contentLimit = 60_000;
const transferLimit = 100 * 1024 * 1024;
const reach = 'These work on macOS and Windows, only inside the folders the user connected to this bot (call folder_list without a path to see them). Credential folders, .env files, private keys and certificates are never readable or writable, nor are the user\'s 서류함 and the My-bot data folder.';

const json = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const integer = (value: unknown, name: string, fallback: number, min: number, max: number): number => {
  const n = value === undefined ? fallback : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw new FeatureError(400, `${name} must be an integer between ${min} and ${max}.`);
  return n;
};

const continuation = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;
/** The UTF-8 character boundary at or before `end` in `bytes` (never 0), so a chunk never ends inside a character. */
function boundary(bytes: Buffer, end: number): number {
  let cut = end;
  while (cut > 0 && continuation(bytes[cut])) cut--;
  if (cut > 0) return cut;
  cut = 1;
  while (continuation(bytes[cut])) cut++;
  return cut;
}

/** Lists, reads and writes files in the folders the user connected to a bot (host_command's work folders), on every platform. */
export function installFolderTools(context: FeatureContext): FeatureService {
  const db = context.store.db;
  const appRoots = () => [context.store.root, context.store.cabinetRoot];
  const folders = (sessionId: string) => hostSettings(db, sessionId).folders;
  const available = (sessionId: string) => folders(sessionId).length > 0;

  async function list(raw: Record<string, unknown>, execution: ToolContext): Promise<ToolResult> {
    requireSession(context, execution.sessionId);
    const connected = folders(execution.sessionId);
    if (raw.path === undefined || raw.path === '') {
      const rows = await Promise.all(connected.map(async folder => ({ path: folder, exists: await realpath(folder).then(() => true, () => false) })));
      return json({ connectedFolders: rows });
    }
    const { path: dir } = await resolveConnectedPath(connected, raw.path, appRoots(), { directory: true });
    if (!(await lstat(dir)).isDirectory()) throw new FeatureError(400, `Not a folder: ${dir}`);
    const names = (await readdir(dir)).sort((a, b) => a.localeCompare(b));
    const entries = (await Promise.all(names.slice(0, listLimit).map(async name => {
      const info = await lstat(path.join(dir, name)).catch(() => undefined);
      if (!info) return undefined;
      return { name, type: info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other', size: info.isFile() ? info.size : undefined, modified: info.mtime.toISOString() };
    }))).filter(entry => !!entry);
    return json({ path: dir, entries, ...(names.length > listLimit ? { truncated: `Showing the first ${listLimit} of ${names.length} entries; list a subfolder for the rest.` } : {}) });
  }

  async function read(raw: Record<string, unknown>, execution: ToolContext): Promise<ToolResult> {
    requireSession(context, execution.sessionId);
    const offset = integer(raw.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const maxBytes = integer(raw.maxBytes, 'maxBytes', readLimit, 1, readLimit);
    const resolved = await resolveConnectedPath(folders(execution.sessionId), raw.path, appRoots());
    if (!resolved.stat?.isFile()) throw new FeatureError(400, `Not a file: ${resolved.path}. Use folder_list to see a folder's entries.`);
    const handle = await open(resolved.path, 'r');
    try {
      const size = (await handle.stat()).size;
      // Up to 3 bytes past the limit show whether the cut falls inside a character.
      const buffer = Buffer.alloc(Math.min(maxBytes + 3, Math.max(0, size - offset)));
      const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, offset) : { bytesRead: 0 };
      const end = Math.min(maxBytes, bytesRead);
      const chunk = buffer.subarray(0, offset + end < size ? boundary(buffer.subarray(0, bytesRead), end) : end);
      if (chunk.includes(0)) throw new FeatureError(400, `${resolved.path} is not a text file (it contains NUL bytes). Copy it into the workspace with host_transfer (to-workspace) and use a document tool there.`);
      const nextOffset = offset + chunk.length;
      return json({ path: resolved.path, size, offset, nextOffset, hasMore: nextOffset < size, content: chunk.toString('utf8') });
    } finally { await handle.close(); }
  }

  /** content xor workspacePath, validated alike for the approval card and the run. */
  function writeSource(raw: Record<string, unknown>): { content: string } | { workspacePath: string } {
    const hasContent = raw.content !== undefined, hasWorkspace = raw.workspacePath !== undefined;
    if (hasContent === hasWorkspace) throw new FeatureError(400, 'Give exactly one of content (text) or workspacePath (a workspace file to copy).');
    if (hasContent) {
      if (typeof raw.content !== 'string' || raw.content.includes('\0')) throw new FeatureError(400, 'content must be text without NUL bytes.');
      if (Buffer.byteLength(raw.content) > contentLimit) throw new FeatureError(400, `content is limited to ${contentLimit} bytes. Write the file in the workspace and pass workspacePath instead.`);
      return { content: raw.content };
    }
    const workspacePath = raw.workspacePath;
    if (typeof workspacePath !== 'string' || !workspacePath.trim() || workspacePath.includes('\0') || path.isAbsolute(workspacePath) || workspacePath.split(/[\\/]/).includes('..')) throw new FeatureError(400, 'workspacePath must be a workspace-relative path inside the workspace.');
    return { workspacePath };
  }

  const prepareWrite = async (raw: Record<string, unknown>, scope: ToolContext): Promise<PreparedCall> => {
    const source = writeSource(raw);
    const { mode, folders: connected } = hostSettings(db, scope.sessionId);
    const resolved = await resolveConnectedPath(connected, raw.path, appRoots(), { write: true });
    // The card shows the resolved path and whether the call creates or replaces; execute() ignores `effect`.
    const input = { path: resolved.path, effect: resolved.exists ? 'replace' : 'create', ...source };
    return mode === 'ask' ? { input, requireHuman: true } : { input, hostAutonomous: 'sandbox' };
  };

  async function write(raw: Record<string, unknown>, execution: ToolContext): Promise<ToolResult> {
    requireSession(context, execution.sessionId);
    const source = writeSource(raw);
    let bytes: Buffer;
    if ('content' in source) bytes = Buffer.from(source.content, 'utf8');
    else {
      const workspace = await realpath(context.store.workspace(execution.sessionId));
      const file = path.resolve(workspace, source.workspacePath);
      if (!file.startsWith(`${workspace}${path.sep}`)) throw new FeatureError(400, 'Workspace path escapes the workspace.');
      const real = await realpath(file).catch(() => { throw new FeatureError(404, `Workspace file not found: ${source.workspacePath}`); });
      if (!real.startsWith(`${workspace}${path.sep}`)) throw new FeatureError(400, 'Source symlink escapes the workspace.');
      // files.ts takes '/'-separated workspace-relative paths on every platform.
      const relative = path.relative(workspace, real).split(path.sep).join('/');
      try { bytes = readWorkspaceFile(workspace, relative, transferLimit).bytes; }
      catch (error) { throw new FeatureError(400, `Cannot read the workspace file (${source.workspacePath}): ${error instanceof Error ? error.message : ''}`); }
      // A Korean document leaves the workspace only as a Hancom final or the received original, byte for byte.
      taskRegistry(context.store).assertSendable(execution.sessionId, relative, bytes);
    }
    const connected = folders(execution.sessionId);
    const first = await resolveConnectedPath(connected, raw.path, appRoots(), { write: true });
    await mkdir(path.dirname(first.path), { recursive: true });
    // The created folders are checked again: the result must still be the validated path.
    const target = await resolveConnectedPath(connected, first.path, appRoots(), { write: true });
    if (target.path !== first.path) throw new FeatureError(403, `The folder leads somewhere else than expected: ${first.path}`);
    if (execution.signal.aborted) throw new FeatureError(409, 'Write cancelled.');
    const temporary = path.join(path.dirname(target.path), `.${path.basename(target.path).slice(0, 100)}.${randomUUID().slice(0, 8)}.mybot-partial`);
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: target.stat ? target.stat.mode & 0o777 : 0o644 });
      await rename(temporary, target.path);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    return { content: [{ type: 'text', text: `${target.exists ? 'Replaced' : 'Created'} ${target.path} (${bytes.length} bytes).` }] };
  }

  const tools: LocalTool[] = [
    { name: 'folder_list', risk: 'read', available, description: `Without path: list the folders the user connected to this bot. With an absolute folder path inside one of them: list its entries (name, type file/dir/link, size, modified; sorted, at most ${listLimit}). ${reach}`, inputSchema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', description: 'Absolute folder path inside a connected folder; omit to list the connected folders.' } } }, execute: list },
    { name: 'folder_read', risk: 'read', available, description: `Read a UTF-8 text file by absolute path from a connected folder, up to ${readLimit} bytes per call; continue with nextOffset while hasMore is true. A file with NUL bytes is not text: copy it into the workspace with host_transfer. ${reach}`, inputSchema: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string' }, offset: { type: 'integer', minimum: 0, default: 0, description: 'Byte offset; use nextOffset of the previous call.' }, maxBytes: { type: 'integer', minimum: 1, maximum: readLimit, default: readLimit } } }, execute: read },
    { name: 'folder_write', risk: 'host', available, description: `Create or replace one file by absolute path inside a connected folder; missing folders are created, an existing regular file is replaced atomically. Give exactly one of content (UTF-8 text, at most ${contentLimit} bytes) or workspacePath (a file in your workspace, copied byte for byte, up to 100 MiB; Korean documents (.hwp/.hwpx) only as a registered deliverable or the unchanged received original). Never writes into .git folders or over symlinks. ${reach} Writes inside connected folders run without asking unless the user chose to be asked every time. Edit the user's own files in place here; hand a finished result over with deliver instead, which files it in the 서류함 and copies it to <first connected folder>/output/<date>/.`, inputSchema: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string' }, content: { type: 'string', maxLength: contentLimit }, workspacePath: { type: 'string', description: 'Workspace-relative file to copy.' } } }, prepare: prepareWrite, execute: write },
  ];
  for (const tool of tools) context.tools.set(tool.name, tool);
  return { async close() { for (const tool of tools) if (context.tools.get(tool.name) === tool) context.tools.delete(tool.name); } };
}
