import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LEGACY_DIR, RECEIVED_DIR } from '../shared/cabinet.js';
import { realFolder, sha256 } from './cabinet.js';
import { DataRootError } from './data-root.js';
import type { Store } from './store.js';
import { foldReceivedDocuments, taskRegistry } from './tasks.js';

const isAbsent = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export interface WorkspaceMoveReport { moved: string[]; orphans: string[] }

/**
 * Phase C: every bot's scratch folder moves from `sessions/<id>/workspace` to `workspaces/<id>`, including folders of
 * bots that no longer exist in the database (kept, listed as orphans, never deleted). Idempotent: an already moved
 * workspace is skipped. Both locations existing at once is refused, because merging could overwrite a bot's files.
 */
export async function moveWorkspaces(root: string, knownIds: ReadonlySet<string>): Promise<WorkspaceMoveReport> {
  const sessions = path.join(root, 'sessions');
  const workspaces = path.join(root, 'workspaces');
  const report: WorkspaceMoveReport = { moved: [], orphans: [] };
  if (!existsSync(sessions)) return report;
  await mkdir(workspaces, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(sessions, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const from = path.join(sessions, entry.name, 'workspace');
    let stat;
    try { stat = await lstat(from); }
    catch (error) {
      if (isAbsent(error)) continue;
      throw new DataRootError(`${from}을(를) 확인하지 못했습니다: ${message(error)}`, { cause: error });
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DataRootError(`${from}이(가) 실제 폴더가 아닙니다. 직접 확인하세요.`);
    const to = path.join(workspaces, entry.name);
    if (existsSync(to)) {
      // An empty leftover (e.g. created by an older build after the move) is harmless; anything else is ambiguous.
      if (!(await readdir(from)).length) { await rmdir(from); continue; }
      throw new DataRootError(`작업 폴더가 두 곳에 있습니다: ${from}와 ${to}. 하나로 정리한 뒤 다시 여세요.`);
    }
    await rename(from, to);
    report.moved.push(entry.name);
    if (!knownIds.has(entry.name)) report.orphans.push(entry.name);
  }
  return report;
}

export interface LegacyFiled { owner: string; from: string; to: string; role: 'legacy' | 'received'; workspacePath?: string }
export interface LegacyReport { at: string; dryRun: boolean; filed: LegacyFiled[]; failed: { owner: string; from: string; error: string }[]; skipped: boolean }

const LEGACY_DIRS = ['forms', 'reports'] as const;
const MAIL_FILE = /^g?mail-/;
const LEGACY_GATE = 3;

async function walkFiles(dir: string, relative = ''): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try { entries = await readdir(path.join(dir, relative), { withFileTypes: true }); }
  catch (error) { if (isAbsent(error)) return out; throw error; }
  for (const entry of entries) {
    const name = path.join(relative, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) out.push(...await walkFiles(dir, name));
    else if (entry.isFile()) out.push(name);
  }
  return out;
}

/** An existing `dir` must be a real folder (a symlink could redirect the move out of the workspace); absent is fine. */
async function requireRealFolder(dir: string): Promise<void> {
  let stat;
  try { stat = await lstat(dir); }
  catch (error) { if (isAbsent(error)) return; throw error; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${dir}이(가) 실제 폴더가 아닙니다`);
}

async function removeEmptyFolders(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) if (entry.isDirectory() && !entry.isSymbolicLink()) await removeEmptyFolders(path.join(dir, entry.name));
  if (!(await readdir(dir).catch(() => ['x'])).length) await rmdir(dir).catch(() => undefined);
}

/**
 * Phase B (user_version 3): files each bot's pre-redesign deliverable folders and saved mail attachments in the 서류함
 * under `이전 작업/<봇>/`. `forms/` and `reports/` files have unknown provenance and are filed as `legacy` (never sendable
 * until the user presses 수정본 등록); the workspace copy is removed once the cabinet copy is verified. Top-level
 * `mail-*`/`gmail-*` attachments are received originals: filed as `received`, and the workspace file moves to
 * `in/이전/`. Everything else stays. A failed file keeps its source and holds the gate, so the next start retries it.
 */
export async function fileLegacy(store: Store, options: { dryRun?: boolean; now?: Date; onProgress?: (done: number, total: number) => void } = {}): Promise<LegacyReport> {
  const now = options.now ?? new Date();
  const report: LegacyReport = { at: now.toISOString(), dryRun: !!options.dryRun, filed: [], failed: [], skipped: false };
  const version = Number((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  if (version >= LEGACY_GATE) return { ...report, skipped: true };
  foldReceivedDocuments(store);
  const registry = taskRegistry(store);
  const workspaces = path.join(store.root, 'workspaces');
  const notes = new Map<string, string[]>();
  const plans: { owner: string; workspace: string; candidates: string[] }[] = [];
  let workspaceEntries: import('node:fs').Dirent[] = [];
  try { workspaceEntries = await readdir(workspaces, { withFileTypes: true }); }
  catch (error) { if (!isAbsent(error)) report.failed.push({ owner: '', from: workspaces, error: message(error) }); }
  for (const entry of workspaceEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const owner = entry.name, workspace = path.join(workspaces, owner);
    try {
      const candidates = [
        ...(await Promise.all(LEGACY_DIRS.map(async dir => (await walkFiles(path.join(workspace, dir))).map(file => path.join(dir, file))))).flat(),
        ...(await readdir(workspace, { withFileTypes: true })).filter(item => item.isFile() && MAIL_FILE.test(item.name)).map(item => item.name),
      ];
      if (candidates.length) plans.push({ owner, workspace, candidates });
    } catch (error) {
      report.failed.push({ owner, from: workspace, error: message(error) });
    }
  }
  const total = plans.reduce((sum, plan) => sum + plan.candidates.length, 0);
  let done = 0;
  for (const { owner, workspace, candidates } of plans) {
    const task = registry.ensureTask(owner, { kind: 'legacy', key: `legacy:${owner}` });
    for (const relative of candidates) {
      const from = path.join(workspace, relative);
      const mail = !relative.includes(path.sep);
      try {
        if (options.dryRun) { report.filed.push({ owner, from: relative, to: path.join(task.folder, mail ? RECEIVED_DIR : relative), role: mail ? 'received' : 'legacy' }); continue; }
        const bytes = await readFile(from);
        if (mail) {
          const inDir = path.join(workspace, 'in'), moved = path.join(inDir, '이전');
          await requireRealFolder(inDir);
          await requireRealFolder(moved);
          const workspacePath = path.posix.join('in', '이전', relative);
          const target = path.join(workspace, workspacePath);
          if (existsSync(target)) throw new Error(`이미 있는 파일: ${workspacePath}`);
          const before = new Set((store.db.prepare('SELECT id FROM cabinet_files WHERE task_id = ?').all(task.id) as { id: string }[]).map(row => row.id));
          // Registry and cabinet copy first, verified, and only then the workspace file moves; a failure rolls the new row back.
          const filed = await registry.fileReceived(owner, { task, name: relative, bytes, source: '이전 메일 첨부', tool: 'migration', workspacePath });
          try {
            if (sha256(await readFile(registry.absolute(filed.path!))) !== sha256(bytes)) throw new Error('서류함 사본 확인 실패');
            await mkdir(moved, { recursive: true });
            await rename(from, target);
          } catch (error) {
            // Everything this file added goes: its row and copy, and for an archive every extracted entry (row, cabinet
            // copy and its in/ copy). The attachment's own in/이전 target is never written before the rename.
            const added = (store.db.prepare('SELECT id, path, workspace_path FROM cabinet_files WHERE task_id = ?').all(task.id) as { id: string; path: string | null; workspace_path: string | null }[]).filter(row => !before.has(row.id));
            for (const row of added) {
              store.db.prepare('DELETE FROM cabinet_files WHERE id = ?').run(row.id);
              if (row.path) await rm(registry.absolute(row.path), { force: true });
              if (row.workspace_path && row.id !== filed.id) await rm(path.join(workspace, row.workspace_path), { force: true });
            }
            if (added.length > 1) {
              await removeEmptyFolders(registry.absolute(path.join(task.folder, RECEIVED_DIR)));
              await removeEmptyFolders(path.join(workspace, 'in', path.basename(task.folder)));
            }
            throw error;
          }
          // A pre-registry record of the same bytes (registry-only) is superseded by the filed copy.
          store.db.prepare('DELETE FROM cabinet_files WHERE task_id = ? AND sha256 = ? AND path IS NULL AND id != ?').run(task.id, filed.sha256, filed.id);
          report.filed.push({ owner, from: relative, to: filed.path!, role: 'received', workspacePath });
          (notes.get(owner) ?? notes.set(owner, []).get(owner)!).push(`${relative} → ${workspacePath}`);
        } else {
          const filed = await registry.fileLegacy(owner, { task, subdir: path.dirname(relative), name: path.basename(relative), bytes, source: '이전 작업 폴더(출처 미확인)' });
          if (sha256(await readFile(registry.absolute(filed.path!))) !== sha256(bytes)) throw new Error('서류함 사본 확인 실패');
          await unlink(from);
          report.filed.push({ owner, from: relative, to: filed.path!, role: 'legacy' });
          (notes.get(owner) ?? notes.set(owner, []).get(owner)!).push(`${relative} → 서류함 ${filed.path} (보내려면 서류함에서 수정본 등록)`);
        }
      } catch (error) {
        report.failed.push({ owner, from: relative, error: message(error) });
      } finally {
        options.onProgress?.(++done, total);
      }
    }
    if (!options.dryRun) for (const dir of LEGACY_DIRS) await removeEmptyFolders(path.join(workspace, dir));
  }
  if (!options.dryRun) {
    store.db.exec('CREATE TABLE IF NOT EXISTS cabinet_notes(session_id TEXT PRIMARY KEY, text TEXT NOT NULL)');
    for (const [owner, lines] of notes) {
      if (!store.get(owner)) continue;
      store.db.prepare('INSERT INTO cabinet_notes(session_id, text) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET text = excluded.text').run(owner, lines.join('\n'));
    }
    if (!report.failed.length) store.db.exec(`PRAGMA user_version = ${LEGACY_GATE}`);
  }
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  await mkdir(path.join(store.root, 'migrations'), { recursive: true });
  await writeFile(path.join(store.root, 'migrations', `${stamp}-storage.json`), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  if (!options.dryRun && report.filed.length) {
    const dir = await realFolder(store.cabinetRoot, LEGACY_DIR);
    const lines = ['# 이동 기록', '', `${now.toISOString()} — My-bot 저장 구조 변경으로 옮긴 파일입니다. forms·reports 파일은 출처를 확인할 수 없어, 보내려면 서류함에서 "수정본 등록"을 누르세요.`, ''];
    for (const item of report.filed) lines.push(`- [${store.get(item.owner)?.title ?? item.owner.slice(0, 8)}] ${item.from} → ${item.to}${item.workspacePath ? ` (봇은 /workspace/${item.workspacePath})` : ''}`);
    if (report.failed.length) lines.push('', '## 실패 (원본 그대로, 다음 시작 때 다시 시도)', '', ...report.failed.map(item => `- ${item.owner.slice(0, 8)} ${item.from}: ${item.error}`));
    await writeFile(path.join(dir, '이동 기록.md'), `${lines.join('\n')}\n`);
  }
  return report;
}

/** One-time per-bot note about moved files, consumed by the first prompt after the migration. */
export function takeMigrationNote(store: Store, sessionId: string): string | undefined {
  const exists = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cabinet_notes'").get();
  if (!exists) return undefined;
  const row = store.db.prepare('SELECT text FROM cabinet_notes WHERE session_id = ?').get(sessionId) as { text: string } | undefined;
  if (!row) return undefined;
  store.db.prepare('DELETE FROM cabinet_notes WHERE session_id = ?').run(sessionId);
  return row.text;
}
