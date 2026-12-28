import { lstat, mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { FeatureError } from './feature-context.js';
import { defaultHostCommandMode, hostCommandModes, MAX_WORK_FOLDERS, type HostCommandMode } from '../shared/host-command.js';
import { credentialHomePaths, isSecretFileName } from './host-sandbox.js';

/**
 * A bot's host-command setting (shared/host-command.ts): how commands are approved and the work folders the user chose.
 * Read by host tools (sandbox write roots, default cwd) and by `deliver` (a copy of each result in the first folder).
 */
const ready = new WeakSet<DatabaseSync>();
function table(db: DatabaseSync): DatabaseSync {
  if (!ready.has(db)) {
    db.exec("CREATE TABLE IF NOT EXISTS host_command_policy(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, mode TEXT NOT NULL, folders TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL)");
    ready.add(db);
  }
  return db;
}
export interface HostSettings { mode: HostCommandMode; folders: string[] }
export function hostSettings(db: DatabaseSync, sessionId: string): HostSettings {
  const row = table(db).prepare('SELECT mode, folders FROM host_command_policy WHERE session_id=?').get(sessionId) as { mode: string; folders: string } | undefined;
  const mode = hostCommandModes.includes(row?.mode as HostCommandMode) ? row!.mode as HostCommandMode : defaultHostCommandMode;
  return { mode, folders: row ? JSON.parse(row.folders) as string[] : [] };
}
export function saveHostSettings(db: DatabaseSync, sessionId: string, settings: HostSettings): void {
  table(db).prepare('INSERT INTO host_command_policy(session_id,mode,folders,updated_at) VALUES(?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET mode=excluded.mode,folders=excluded.folders,updated_at=excluded.updated_at')
    .run(sessionId, settings.mode, JSON.stringify(settings.folders), new Date().toISOString());
}

/**
 * Writes a copy of a filed result into `<work folder>/<subdir>/` (subdir: the result's `output/<day>` folder), never
 * overwriting: a taken name gets " (2)", " (3)", .... The folder is re-resolved, so a symlinked `output` that leads out of
 * the work folder or into the app's folders is refused. Returns the absolute path written.
 */
export async function copyToWorkFolder(folder: string, subdir: string, name: string, bytes: Uint8Array, appRoots: string[]): Promise<string> {
  const root = await realpath(folder);
  const target = path.join(root, subdir);
  if (!within(root, target) || path.basename(name) !== name || !name || name.startsWith('.')) throw new FeatureError(400, 'Invalid result location.');
  await mkdir(target, { recursive: true });
  const real = await realpath(target);
  const owned = await Promise.all(appRoots.map(item => realpath(item).catch(() => path.resolve(item))));
  if (!within(root, real) || owned.some(item => within(item, real))) throw new FeatureError(403, 'The work folder\'s output folder leads outside the work folder.');
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
  for (let n = 1; n < 1000; n++) {
    const file = path.join(real, n === 1 ? name : `${stem} (${n})${ext}`);
    try { await writeFile(file, bytes, { flag: 'wx', mode: 0o644 }); return file; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  throw new FeatureError(409, 'Too many files with the same name.');
}

const within = (root: string, target: string) => target === root || target.startsWith(`${root}${path.sep}`);
const HERE = '봇 설정 › 지식 › 참고 자료 › 연결된 폴더';
const expandHome = (value: string, home: string) => value.replace(/^~(?=$|[\\/])/, home);

export interface ConnectedPath {
  /** The real absolute path (for a write to a new file: the real parent plus the missing names). */
  path: string;
  /** The real connected folder it is inside. */
  root: string;
  /** Whether the path exists now. For a write this is a regular, unlinked, non-symlink file. */
  exists: boolean;
  stat?: Stats;
}
/**
 * The one gate for the folder tools: resolves `target` to a real path inside one of the bot's connected folders, or throws a
 * FeatureError that names the folders and where to change them. Every folder is resolved again here (one moved or deleted
 * is skipped). Refused: a relative path, the app's data folder and 서류함, credential folders, secret files (.env, keys), and
 * for writes a `.git` segment, a symlink or non-regular final target and a file with several names. A write validates the
 * nearest existing ancestor, so the caller can create the missing folders and call again to re-check the result.
 * `directory` accepts the connected folder itself (listing); a file is never the folder itself.
 */
export async function resolveConnectedPath(folders: string[], target: unknown, appRoots: string[], options: { write?: boolean; directory?: boolean } = {}): Promise<ConnectedPath> {
  const roots = (await Promise.all(folders.map(folder => realpath(folder).catch(() => undefined)))).filter((root): root is string => !!root);
  if (!roots.length) throw new FeatureError(409, `연결된 폴더가 없습니다. 사용자가 ${HERE}에서 폴더를 연결해야 합니다.`);
  const where = `연결된 폴더: ${roots.join(', ')} (바꾸려면 ${HERE})`;
  if (typeof target !== 'string' || !target.trim() || target.length > 4096 || target.includes('\0')) throw new FeatureError(400, `절대 경로가 필요합니다. ${where}`);
  const home = await realpath(homedir());
  const given = expandHome(target.trim(), home);
  if (!path.isAbsolute(given)) throw new FeatureError(400, `절대 경로가 아닙니다: ${target}. folder_list로 연결된 폴더를 확인하세요. ${where}`);
  const resolved = path.resolve(given);
  let real: string;
  let info: Stats | undefined;
  if (options.write) {
    // The final name may itself be a symlink: look at it without following it.
    info = await lstat(resolved).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw new FeatureError(400, `경로를 열 수 없습니다: ${target}`); });
    if (info?.isSymbolicLink()) throw new FeatureError(403, `바로가기(심볼릭 링크)에는 쓸 수 없습니다: ${target}`);
    const missing: string[] = [];
    let ancestor = resolved;
    for (;;) {
      try { real = path.join(await realpath(ancestor), ...missing); break; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') throw new FeatureError(400, `경로를 열 수 없습니다: ${target}`);
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw new FeatureError(400, `경로를 열 수 없습니다: ${target}`);
        missing.unshift(path.basename(ancestor)); ancestor = parent;
      }
    }
    // The name that exists is a real, final file or folder: its real path equals the resolved one (a symlinked parent was followed above).
    if (info) info = await lstat(real).catch(() => undefined);
  } else {
    real = await realpath(resolved).catch(() => { throw new FeatureError(404, `경로를 찾을 수 없습니다: ${target}. ${where}`); });
    info = await stat(real);
  }
  const root = roots.find(item => options.directory ? within(item, real) : real !== item && within(item, real));
  if (!root) throw new FeatureError(403, `연결된 폴더 밖의 경로입니다: ${target}. ${where}`);
  const owned = await Promise.all(appRoots.map(item => realpath(item).catch(() => path.resolve(item))));
  if (owned.some(item => within(item, real))) throw new FeatureError(403, '서류함과 My-bot 데이터 폴더는 앱만 씁니다. 서류함 파일은 deliverable:<id> 참조로 쓰세요.');
  if (credentialHomePaths(home).some(item => within(item, real))) throw new FeatureError(403, `자격 증명 폴더는 열 수 없습니다: ${target}`);
  if (!options.directory && isSecretFileName(path.basename(real))) throw new FeatureError(403, `비밀 파일(.env·개인 키·인증서)은 읽거나 쓸 수 없습니다: ${path.basename(real)}`);
  if (options.write) {
    if (path.relative(root, real).split(path.sep).some(part => part.toLowerCase() === '.git')) throw new FeatureError(403, `.git 폴더 안에는 쓸 수 없습니다: ${target}`);
    if (info && (!info.isFile() || info.nlink > 1)) throw new FeatureError(403, `일반 파일만 덮어쓸 수 있습니다 (폴더·여러 이름으로 연결된 파일 불가): ${target}`);
  }
  return { path: real, root, exists: !!info, ...(info ? { stat: info } : {}) };
}

/**
 * Resolves the user's work folders to real, existing directories. Refused: the filesystem root, the home folder itself,
 * the app's data folder and 서류함 (and anything inside them), and credential folders.
 */
export async function normalizeWorkFolders(value: unknown, appRoots: string[]): Promise<string[]> {
  if (!Array.isArray(value) || value.length > MAX_WORK_FOLDERS || value.some(item => typeof item !== 'string')) throw new FeatureError(400, `연결된 폴더는 최대 ${MAX_WORK_FOLDERS}개의 절대 경로 목록입니다.`);
  const home = await realpath(homedir());
  const owned = await Promise.all(appRoots.map(root => realpath(root).catch(() => path.resolve(root))));
  const credentials = credentialHomePaths(home);
  const result: string[] = [];
  for (const raw of value as string[]) {
    const given = expandHome(raw.trim(), home);
    if (!given) continue;
    if (!path.isAbsolute(given) || given.includes('\0')) throw new FeatureError(400, `절대 경로가 아닙니다: ${raw}`);
    const real = await realpath(given).catch(() => { throw new FeatureError(400, `폴더를 찾을 수 없습니다: ${raw}`); });
    if (!(await stat(real)).isDirectory()) throw new FeatureError(400, `폴더가 아닙니다: ${raw}`);
    if (real === path.parse(real).root || real === home) throw new FeatureError(400, '디스크 맨 위나 홈 폴더 전체는 연결된 폴더로 쓸 수 없습니다. 프로젝트 폴더를 고르세요.');
    if (owned.some(root => within(root, real))) throw new FeatureError(400, '서류함과 My-bot 데이터 폴더는 연결된 폴더로 쓸 수 없습니다.');
    if (credentials.some(root => within(root, real))) throw new FeatureError(400, `자격 증명이 있는 폴더는 연결된 폴더로 쓸 수 없습니다: ${raw}`);
    if (!result.includes(real)) result.push(real);
  }
  return result;
}
