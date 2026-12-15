import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { FeatureError } from './feature-context.js';
import { defaultHostCommandMode, hostCommandModes, MAX_WORK_FOLDERS, type HostCommandMode } from '../shared/host-command.js';
import { credentialHomePaths } from './host-sandbox.js';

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
/**
 * Resolves the user's work folders to real, existing directories. Refused: the filesystem root, the home folder itself,
 * the app's data folder and 서류함 (and anything inside them), and credential folders.
 */
export async function normalizeWorkFolders(value: unknown, appRoots: string[]): Promise<string[]> {
  if (!Array.isArray(value) || value.length > MAX_WORK_FOLDERS || value.some(item => typeof item !== 'string')) throw new FeatureError(400, `작업 폴더는 최대 ${MAX_WORK_FOLDERS}개의 절대 경로 목록입니다.`);
  const home = await realpath(homedir());
  const owned = await Promise.all(appRoots.map(root => realpath(root).catch(() => path.resolve(root))));
  const credentials = credentialHomePaths(home);
  const result: string[] = [];
  for (const raw of value as string[]) {
    const given = raw.trim().replace(/^~(?=$|\/)/, home);
    if (!given) continue;
    if (!path.isAbsolute(given) || given.includes('\0')) throw new FeatureError(400, `절대 경로가 아닙니다: ${raw}`);
    const real = await realpath(given).catch(() => { throw new FeatureError(400, `폴더를 찾을 수 없습니다: ${raw}`); });
    if (!(await stat(real)).isDirectory()) throw new FeatureError(400, `폴더가 아닙니다: ${raw}`);
    if (real === path.parse(real).root || real === home) throw new FeatureError(400, '디스크 맨 위나 홈 폴더 전체는 작업 폴더로 쓸 수 없습니다. 프로젝트 폴더를 고르세요.');
    if (owned.some(root => within(root, real))) throw new FeatureError(400, '서류함과 My-bot 데이터 폴더는 작업 폴더로 쓸 수 없습니다.');
    if (credentials.some(root => within(root, real))) throw new FeatureError(400, `자격 증명이 있는 폴더는 작업 폴더로 쓸 수 없습니다: ${raw}`);
    if (!result.includes(real)) result.push(real);
  }
  return result;
}
