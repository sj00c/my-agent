import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DELIVERABLE_REF, LEGACY_DIR, OUTPUT_DIR, PREVIOUS_DIR, RECEIVED_DIR, formatDay, formatDeadline, outputDay,
  type CabinetActor, type CabinetFile, type CabinetHistoryEntry, type CabinetRole, type CabinetStatus, type CabinetSweep, type CabinetTask, type CabinetTaskDetail, type CabinetTaskKind, type FileState } from '../shared/cabinet.js';
import { resolveTimezone } from '../shared/preferences.js';
import { extractArchive } from './archive-extract.js';
import { cabinetWarn, cleanFileName, cleanTitle, commitStaged, diskState, discardStaged, previousName, readVerified, realFolder, requestFolder, sha256, stageAtomic, withSuffix, writeAtomic, datalessFiles, windowsPlaceholders } from './cabinet.js';
import { FeatureError } from './feature-context.js';
import { FileAccessError, readWorkspaceFile, writeNewWorkspaceFile } from './files.js';
import { copyToWorkFolder, hostSettings } from './host-policy.js';
import type { Store } from './store.js';
import { reservedParts, type ScanBudget, workspaceMount } from './workspace-files.js';

const sendRefusal = (name: string) => `한글 문서는 받은 원본이나 서류함에 등록된 결과물 그대로만 내보낼 수 있습니다(수정했다면 서류함에서 수정본 등록): ${name}`;
const opaqueRefusal = (name: string) => `안을 확인할 수 없는 압축 파일이라 내보낼 수 없습니다(풀어서 보내거나 zip·tar.gz로 다시 묶으세요): ${name}`;
const sourceRefusal = (name: string) => `한글 문서는 받은 원본이나 등록된 결과물에서만 작업을 시작할 수 있습니다(직접 만든 HWP는 쓸 수 없음): ${name}`;
const plainSource = '일반 파일';

interface TaskRow {
  id: string; owner: string; session_id: string | null; kind: CabinetTaskKind; key: string; title: string; folder: string;
  status: CabinetStatus; deadline: string | null; summary: string | null; proposed: string; confirm: string; reply_draft: string | null;
  goal_id: string | null; dated: string; created_at: string; updated_at: string; owner_title: string | null;
}
interface FileRow {
  id: string; task_id: string; owner: string; role: CabinetRole; name: string; path: string | null; workspace_path: string | null;
  sha256: string; size: number; mtime_ms: number | null; tool: string; source: string; turn_id: string | null; state: FileState; created_at: string;
}

const toTask = (row: TaskRow): CabinetTask => ({
  id: row.id, owner: row.owner, ownerTitle: row.owner_title, kind: row.kind, key: row.key, title: row.title, folder: row.folder,
  status: row.status, deadline: row.deadline, summary: row.summary, proposed: JSON.parse(row.proposed) as string[], confirm: JSON.parse(row.confirm) as string[],
  replyDraft: row.reply_draft, goalId: row.goal_id, dated: row.dated, createdAt: row.created_at, updatedAt: row.updated_at,
});
const toFile = (row: FileRow): CabinetFile => ({
  id: row.id, taskId: row.task_id, owner: row.owner, role: row.role, name: row.name, path: row.path, workspacePath: row.workspace_path,
  sha256: row.sha256, size: row.size, tool: row.tool, source: row.source, turnId: row.turn_id, state: row.state, createdAt: row.created_at,
});

/** `createdBy`: who the creation is recorded under (default the owning bot), with `reason` instead of the kind's default. */
export interface TaskInput { kind: CabinetTaskKind; key: string; title?: string | null; dated?: Date; createdBy?: { actor: CabinetActor; reason: string } }
export interface ReceivedInput {
  turnId?: string; task?: CabinetTask; name: string; bytes: Uint8Array; source: string; tool: string;
  /** The file is already in the workspace here (upload, download); no `in/` copy is made. */
  workspacePath?: string;
  /** False: register the bytes only (provenance), without a cabinet copy. */
  cabinet?: boolean;
}
export interface DeliverableInput { turnId?: string; task?: CabinetTask; name: string; bytes: Uint8Array; tool: string; source: string }
/** Who changed a request's status and why; every status write carries one, and it lands in the request's history. */
export interface StatusChange { actor: CabinetActor; reason: string }
export interface TaskPatch { status?: CabinetStatus; deadline?: string | null; summary?: string | null; proposed?: string[]; confirm?: string[]; replyDraft?: string | null; goalId?: string | null; title?: string }
/** A filed received file; `archive` is set when it was a zip/tar and its contents were filed as received files of their own. */
export type ReceivedFile = CabinetFile & { archive?: { files: number; skipped: { path: string; reason: string }[] } };
export interface Outgoing { bytes: Buffer; filename: string; source: string; fileId?: string }

export interface TaskRegistry {
  readonly cabinetRoot: string;
  setTimeZone(zone: () => string): void;
  ensureTask(owner: string, input: TaskInput): CabinetTask;
  /** Ties `owner`'s turn to a request (on a shared request this is how a bot takes part). */
  bindTurn(turnId: string, taskId: string, owner: string): void;
  /** The turn's request, else today's `output/<날짜>` chat folder (shared by every bot; the turn is bound to it). */
  taskFor(owner: string, turnId: string | undefined): CabinetTask;
  /** The request this turn is bound to, if any (creates nothing). */
  boundTask(owner: string, turnId: string): CabinetTask | undefined;
  task(id: string): CabinetTask | undefined;
  /** Records that the request's mail moved from a routine to the 받은 요청 bot (history action `handed`; the status stays). */
  recordHandOver(taskId: string, actor: CabinetActor, reason: string): void;
  /** The request named by a tool's optional `task` input; it must belong to `owner` or be a shared request `owner` takes part in (400 bad id, 404 unknown, 403 another bot's). */
  ownedTask(owner: string, value: unknown): CabinetTask | undefined;
  /** A `chat:`, `mail:` or `gmail:` key names the one shared request (the oldest row); any other key is `owner`'s own. */
  taskByKey(owner: string, key: string): CabinetTask | undefined;
  /** Moves this turn's files filed in a chat folder into `task` (a request was recognised after they arrived). */
  refileTurn(owner: string, turnId: string, task: CabinetTask): Promise<number>;
  /** Binds this bot's chat uploads (any day) that came in without a turn to `turnId` (a user message started it); returns how many. */
  claimUnboundUploads(owner: string, turnId: string): number;
  fileReceived(owner: string, input: ReceivedInput): Promise<ReceivedFile>;
  saveDeliverable(owner: string, input: DeliverableInput): Promise<CabinetFile>;
  /** Files a migrated file of unknown provenance (role `legacy`: filed, never sendable until 수정본 등록). */
  fileLegacy(owner: string, input: { task: CabinetTask; subdir: string; name: string; bytes: Uint8Array; source: string }): Promise<CabinetFile>;
  /** A sendable registration (received original or deliverable) of these exact bytes. */
  lookup(owner: string, sha: string): CabinetFile | undefined;
  file(id: string): CabinetFile | undefined;
  assertSendable(owner: string, name: string, bytes: Uint8Array, budget?: ScanBudget): string;
  assertKoreanSource(owner: string, name: string, bytes: Uint8Array): void;
  resolveOutgoing(owner: string, value: string, limit: number, budget?: ScanBudget): Promise<Outgoing>;
  /** A patch that sets `status` needs the `change` (actor and reason) recorded in the history when the status differs. */
  updateTask(id: string, patch: Omit<TaskPatch, 'status'>): CabinetTask;
  updateTask(id: string, patch: TaskPatch, change: StatusChange): CabinetTask;
  /** The open `message` request of this bot that was updated within `withinMs` (the one a chat turn continues), newest first. */
  recentMessageTask(owner: string, withinMs: number): CabinetTask | undefined;
  /** The automatic cleanup: closes stale, past-deadline and duplicate requests (kinds mail, gmail, imap, message only). Returns the stored record, or null when nothing closed. */
  sweep(at?: Date): CabinetSweep | null;
  /** A mail turn that ended quietly: closes the mail request it is bound to and records it as a one-entry sweep; null when there is nothing to close. */
  closeQuietTurn(turnId: string, at?: Date): CabinetSweep | null;
  /** The most recent sweep that closed at least one request. */
  latestSweep(): CabinetSweep | null;
  reregister(fileId: string): Promise<CabinetFile>;
  /** Moves results kept under a request into output/<day>/; a file that cannot be moved stays and is tried again next start. */
  relocateResults(): Promise<{ moved: number; failed: string[] }>;
  /** Rechecks every filed file from its metadata; `onProgress(checked, total)` follows each row. */
  reconcile(onProgress?: (checked: number, total: number) => void): Promise<{ checked: number; changed: number; missing: number; evicted: number; conflict: number }>;
  listTasks(limit?: number): CabinetTask[];
  detail(id: string): CabinetTaskDetail | undefined;
  absolute(relative: string): string;
  writeRequestNote(task: CabinetTask): Promise<void>;
}

interface HistoryRow { id: number; task_id: string; at: string; actor: CabinetActor; action: CabinetHistoryEntry['action']; from_status: CabinetStatus | null; to_status: CabinetStatus | null; reason: string }
const DAY_MS = 86_400_000;
const DELIVERED_IDLE_DAYS = 3;
const OPEN_IDLE_DAYS = 14;
const DUPLICATE_DAYS = 7;
const SWEEPS_KEPT = 20;
const createdReason: Record<CabinetTaskKind, string> = { mail: '메일 받음', gmail: '메일 받음', imap: '메일 받음', message: '요청 등록', chat: '결과물 폴더 생성', legacy: '이전 작업 가져옴' };
/** Title for duplicate matching: spaces collapsed, leading RE:/FW:/회신:/전달: removed, case ignored. */
const normalizeTitle = (title: string): string => {
  let current = title.replace(/\s+/g, ' ').trim();
  for (;;) {
    const stripped = current.replace(/^(?:re|fwd?|회신|전달)\s*:\s*/i, '').trim();
    if (stripped === current) return current.toLowerCase();
    current = stripped;
  }
};

const registries = new WeakMap<Store, TaskRegistry>();
/** Shared requests: one folder (and one row) for every bot, whichever bot got there first. */
const sharedKinds = new Set<CabinetTaskKind>(['chat', 'mail', 'gmail', 'imap']);
const sharedKey = (key: string) => /^(?:chat|mail|gmail|imap):/.test(key);
const leafOf = (folder: string) => path.basename(folder);
const stripMount = (value: string) => value === workspaceMount ? '' : value.startsWith(`${workspaceMount}/`) ? value.slice(workspaceMount.length + 1) : value;

/** Creates the registry tables and adds columns introduced later. */
function migrate(store: Store): void {
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS cabinet_tasks(id TEXT PRIMARY KEY,
      owner TEXT NOT NULL, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      kind TEXT NOT NULL CHECK(kind IN('mail','gmail','imap','message','chat','legacy')), key TEXT NOT NULL,
      title TEXT NOT NULL, folder TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK(status IN('received','in_progress','delivered','done')),
      deadline TEXT, summary TEXT, proposed TEXT NOT NULL DEFAULT '[]', confirm TEXT NOT NULL DEFAULT '[]', reply_draft TEXT, goal_id TEXT,
      dated TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, owner_title TEXT, UNIQUE(owner, key));
    CREATE TABLE IF NOT EXISTS cabinet_task_history(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES cabinet_tasks(id) ON DELETE CASCADE,
      at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, from_status TEXT, to_status TEXT, reason TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS cabinet_task_history_task ON cabinet_task_history(task_id);
    CREATE TABLE IF NOT EXISTS cabinet_sweeps(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, closed TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cabinet_files(id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES cabinet_tasks(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      role TEXT NOT NULL CHECK(role IN('received','deliverable','previous','legacy')),
      name TEXT NOT NULL, path TEXT, workspace_path TEXT, sha256 TEXT NOT NULL, size INTEGER NOT NULL, tool TEXT NOT NULL, source TEXT NOT NULL,
      turn_id TEXT, state TEXT NOT NULL DEFAULT 'ok', created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS cabinet_files_sha ON cabinet_files(owner, sha256);
    CREATE INDEX IF NOT EXISTS cabinet_files_task ON cabinet_files(task_id, role);
    CREATE TABLE IF NOT EXISTS cabinet_turns(turn_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES cabinet_tasks(id) ON DELETE CASCADE);`);
  // Reconcile hashes a file only when its size or modification time differs from what was registered.
  const columns = db.prepare('PRAGMA table_info(cabinet_files)').all() as unknown as { name: string }[];
  if (!columns.some(column => column.name === 'mtime_ms')) db.exec('ALTER TABLE cabinet_files ADD COLUMN mtime_ms REAL');
  // The name a deliverable was saved under before any " (2)" suffix: a later save of that name replaces this bot's own file.
  if (!columns.some(column => column.name === 'requested_name')) db.exec('ALTER TABLE cabinet_files ADD COLUMN requested_name TEXT');
  // The bot a turn belongs to: shared requests (chat day, mail, gmail) have one row for every bot, so the row's owner is not enough.
  const turnColumns = db.prepare('PRAGMA table_info(cabinet_turns)').all() as unknown as { name: string }[];
  if (!turnColumns.some(column => column.name === 'owner')) db.exec('ALTER TABLE cabinet_turns ADD COLUMN owner TEXT');
}

export function taskRegistry(store: Store): TaskRegistry {
  const existing = registries.get(store);
  if (existing) return existing;
  migrate(store);
  const db = store.db;
  const root = store.cabinetRoot;
  let zone = () => resolveTimezone({ timezone: '' });
  const now = () => new Date().toISOString();
  const taskSelect = 'SELECT t.*, COALESCE(t.owner_title, s.title) AS owner_title FROM cabinet_tasks t LEFT JOIN sessions s ON s.id = t.owner';
  const getTask = (id: string) => { const row = db.prepare(`${taskSelect} WHERE t.id = ?`).get(id) as unknown as TaskRow | undefined; return row && toTask(row); };
  const getFile = (id: string) => { const row = db.prepare('SELECT * FROM cabinet_files WHERE id = ?').get(id) as unknown as FileRow | undefined; return row && toFile(row); };
  const folderTaken = (folder: string) => !!db.prepare('SELECT 1 FROM cabinet_tasks WHERE folder = ?').get(folder) || existsSync(path.join(root, folder));
  const botName = (owner: string) => {
    const title = store.get(owner)?.title;
    return title ? cleanTitle(title) : `삭제된 봇 ${owner.slice(0, 8)}`;
  };
  const sessionRef = (owner: string) => store.get(owner) ? owner : null;
  const fileTaken = (dir: string, extra: Set<string> = new Set()) => (name: string) => extra.has(name) || existsSync(path.join(dir, name));
  /** The one way a path stored in the registry becomes a disk path: it must resolve inside the cabinet. */
  function absolute(relative: string): string {
    const full = path.resolve(root, relative);
    const inside = path.relative(path.resolve(root), full);
    if (!relative || path.isAbsolute(relative) || !inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw new FeatureError(409, `서류함 밖의 경로라 사용할 수 없습니다: ${relative}`);
    return full;
  }
  /** `<request folder>/<sub>`, created as real folders; the request folder itself is checked first. */
  async function taskDir(task: CabinetTask, sub = ''): Promise<string> {
    absolute(task.folder);
    return realFolder(root, path.join(task.folder, sub));
  }

  function recordHistory(taskId: string, actor: CabinetActor, action: CabinetHistoryEntry['action'], from: CabinetStatus | null, to: CabinetStatus | null, reason: string, at = now()): void {
    db.prepare('INSERT INTO cabinet_task_history(task_id, at, actor, action, from_status, to_status, reason) VALUES (?, ?, ?, ?, ?, ?, ?)').run(taskId, at, actor, action, from, to, reason);
  }
  const actorName = (actor: CabinetActor, task: CabinetTask) => {
    if (actor === 'user') return '나';
    if (actor === 'auto') return '자동 정리';
    if (actor.startsWith('routine:')) return '자동화';
    const id = actor.slice('bot:'.length);
    return id === task.owner && task.ownerTitle ? task.ownerTitle : botName(id);
  };

  /** Stores a sweep record (the last SWEEPS_KEPT stay) and returns it. */
  function recordSweep(at: string, closed: CabinetSweep['closed']): CabinetSweep {
    db.prepare('INSERT INTO cabinet_sweeps(at, closed) VALUES (?, ?)').run(at, JSON.stringify(closed));
    db.prepare('DELETE FROM cabinet_sweeps WHERE id NOT IN (SELECT id FROM cabinet_sweeps ORDER BY id DESC LIMIT ?)').run(SWEEPS_KEPT);
    return { at, closed };
  }
  /** The automatic close: status `done`, written to the history as the cleanup. */
  function closeAuto(task: CabinetTask, action: 'status' | 'merged', reason: string, at: string): CabinetSweep['closed'][number] {
    db.prepare("UPDATE cabinet_tasks SET status = 'done', updated_at = ? WHERE id = ?").run(at, task.id);
    recordHistory(task.id, 'auto', action, task.status, 'done', reason, at);
    return { taskId: task.id, title: task.title, ownerTitle: task.ownerTitle ?? task.owner, reason };
  }
  const monthDay = (iso: string) => { const [, month, day] = formatDay(iso, zone()).split('-'); return `${Number(month)}/${Number(day)}`; };
  const isOpen = (task: CabinetTask) => task.status === 'received' || task.status === 'in_progress';
  const newReceivedFile = db.prepare("SELECT 1 FROM cabinet_files WHERE task_id = ? AND role = 'received' AND sha256 NOT IN (SELECT sha256 FROM cabinet_files WHERE task_id = ? AND role = 'received') LIMIT 1");
  const hasReceivedFile = db.prepare("SELECT 1 FROM cabinet_files WHERE task_id = ? AND role = 'received' LIMIT 1");

  function sweep(at = new Date()): CabinetSweep | null {
    const ms = at.getTime(), iso = at.toISOString();
    const rows = (db.prepare(`${taskSelect} WHERE t.kind IN ('mail', 'gmail', 'imap', 'message') AND t.status <> 'done' ORDER BY t.created_at, t.id`).all() as unknown as TaskRow[]).map(toTask);
    const closed: CabinetSweep['closed'] = [];
    const duplicatable: CabinetTask[] = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const task of rows) {
        if (isOpen(task) && (task.goalId || (task.deadline && Date.parse(task.deadline) >= ms - DAY_MS))) continue;
        const idle = ms - Date.parse(task.updatedAt);
        let reason: string | undefined;
        if (isOpen(task) && task.deadline && Date.parse(task.deadline) < ms - DAY_MS) reason = `마감 ${monthDay(task.deadline)} 지남`;
        else if (task.status === 'delivered' && idle > DELIVERED_IDLE_DAYS * DAY_MS) reason = `회신 전달 후 ${DELIVERED_IDLE_DAYS}일 동안 변화 없음`;
        else if (isOpen(task) && idle > OPEN_IDLE_DAYS * DAY_MS) reason = `${OPEN_IDLE_DAYS}일 동안 변화 없음`;
        if (reason) closed.push(closeAuto(task, 'status', reason, iso));
        else if (task.status === 'received' && (task.kind === 'mail' || task.kind === 'gmail') && hasReceivedFile.get(task.id)) duplicatable.push(task);
      }
      // A repeated subject alone is not a resend. Require matching nonempty
      // attachment sets within the same bot and provider.
      const keepers = new Map<string, CabinetTask>();
      for (const task of duplicatable) {
        const title = normalizeTitle(task.title);
        if (!title) continue;
        const key = JSON.stringify([task.owner, task.kind, title]);
        const keeper = keepers.get(key);
        if (!keeper || Date.parse(task.createdAt) - Date.parse(keeper.createdAt) > DUPLICATE_DAYS * DAY_MS) { keepers.set(key, task); continue; }
        if (newReceivedFile.get(task.id, keeper.id) || newReceivedFile.get(keeper.id, task.id)) continue;
        closed.push(closeAuto(task, 'merged', `같은 요청과 중복: ${keeper.title} (${monthDay(keeper.createdAt)})`, iso));
      }
      const record = closed.length ? recordSweep(iso, closed) : null;
      db.exec('COMMIT');
      return record;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function closeQuietTurn(turnId: string, at = new Date()): CabinetSweep | null {
    const row = db.prepare(`${taskSelect} JOIN cabinet_turns b ON b.task_id = t.id WHERE b.turn_id = ?`).get(turnId) as unknown as TaskRow | undefined;
    const task = row && toTask(row);
    if (!task || !['mail', 'gmail', 'imap'].includes(task.kind) || !isOpen(task)) return null;
    const iso = at.toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const record = recordSweep(iso, [closeAuto(task, 'status', '할 일 없는 메일(봇 판단)', iso)]);
      db.exec('COMMIT');
      return record;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function ensureTask(owner: string, input: TaskInput): CabinetTask {
    const found = (sharedKinds.has(input.kind)
      ? db.prepare(`${taskSelect} WHERE t.kind = ? AND t.key = ? ORDER BY t.created_at LIMIT 1`).get(input.kind, input.key)
      : db.prepare(`${taskSelect} WHERE t.owner = ? AND t.key = ?`).get(owner, input.key)) as unknown as TaskRow | undefined;
    if (found) return toTask(found);
    const dated = input.dated && !Number.isNaN(input.dated.getTime()) ? input.dated : new Date();
    const ownerTitle = botName(owner);
    const day = outputDay(dated, zone());
    const title = input.kind === 'chat' ? `${day} 결과물` : input.kind === 'legacy' ? `${ownerTitle} 이전 작업` : cleanTitle(input.title);
    const base = input.kind === 'chat' ? path.join(OUTPUT_DIR, day) : input.kind === 'legacy' ? path.join(LEGACY_DIR, ownerTitle) : requestFolder(dated, title, zone());
    const folder = input.kind === 'chat' ? base : withSuffix(base, folderTaken);
    const id = randomUUID(), at = now();
    db.prepare(`INSERT INTO cabinet_tasks(id, owner, session_id, kind, key, title, folder, status, dated, created_at, updated_at, owner_title)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, owner, sessionRef(owner), input.kind, input.key, title, folder, 'received', dated.toISOString(), at, at, ownerTitle);
    recordHistory(id, input.createdBy?.actor ?? `bot:${owner}`, 'created', null, 'received', input.createdBy?.reason ?? createdReason[input.kind], at);
    return getTask(id)!;
  }

  function boundTask(owner: string, turnId: string): CabinetTask | undefined {
    // Rows bound before turns recorded their bot (owner NULL) belong to the request's own bot.
    const bound = db.prepare(`${taskSelect} JOIN cabinet_turns b ON b.task_id = t.id WHERE b.turn_id = ? AND (b.owner = ? OR (b.owner IS NULL AND t.owner = ?))`).get(turnId, owner, owner) as unknown as TaskRow | undefined;
    return bound ? toTask(bound) : undefined;
  }
  const chatKey = (date: Date) => `chat:${outputDay(date, zone())}`;
  function bindTurn(turnId: string, taskId: string, owner: string): void {
    db.prepare('INSERT INTO cabinet_turns(turn_id, task_id, owner) VALUES (?, ?, ?) ON CONFLICT(turn_id) DO UPDATE SET task_id = excluded.task_id, owner = excluded.owner').run(turnId, taskId, owner);
  }
  function taskFor(owner: string, turnId: string | undefined): CabinetTask {
    const bound = turnId ? boundTask(owner, turnId) : undefined;
    if (bound) return bound;
    const at = new Date();
    const chat = ensureTask(owner, { kind: 'chat', key: chatKey(at), dated: at });
    // Bound on first use, so a turn that runs past midnight keeps filing under the day it started.
    if (turnId) bindTurn(turnId, chat.id, owner);
    return chat;
  }
  /** A bot takes part in a shared request through a turn bound to it or a file it filed there. */
  const participates = (owner: string, taskId: string) => !!db.prepare('SELECT 1 FROM cabinet_turns WHERE owner = ? AND task_id = ? UNION ALL SELECT 1 FROM cabinet_files WHERE owner = ? AND task_id = ? LIMIT 1').get(owner, taskId, owner, taskId);
  /** Every result goes to `output/<day>/` at the cabinet root, one place to find what the bots made: a chat result to its
   * day folder (the day its turn started), a request's result to the day it was saved. */
  const outputFolder = (task: CabinetTask) => task.kind === 'chat' ? task.folder : path.join(OUTPUT_DIR, outputDay(new Date(), zone()));

  /** Writes a file into `<task>/<sub>/`, choosing a free name. */
  async function place(task: CabinetTask, sub: string, name: string, bytes: Uint8Array, received: boolean): Promise<string> {
    const dir = await taskDir(task, sub);
    const chosen = withSuffix(cleanFileName(name), fileTaken(dir), true);
    await writeAtomic(dir, chosen, bytes, { received });
    return path.join(task.folder, sub, chosen);
  }

  /** A read-only copy for the sandbox at `in/<request leaf>/<name>`. */
  async function workspaceCopy(owner: string, task: CabinetTask, name: string, bytes: Uint8Array, subdir = ''): Promise<string> {
    const workspace = store.workspace(owner);
    const clean = cleanFileName(name), ext = path.extname(clean), stem = clean.slice(0, clean.length - ext.length);
    for (let n = 1; n < 1000; n++) {
      const candidate = path.posix.join('in', leafOf(task.folder), subdir, n === 1 ? clean : `${stem} (${n})${ext}`);
      try { await writeNewWorkspaceFile(workspace, candidate, bytes); return candidate; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        try { if (sha256(readWorkspaceFile(workspace, candidate, bytes.length + 1).bytes) === sha256(bytes)) return candidate; } catch { /* Not the same file; try the next name. */ }
      }
    }
    throw new FeatureError(409, '같은 이름 파일이 너무 많습니다.');
  }

  function insertFile(owner: string, task: CabinetTask, role: CabinetRole, fields: { name: string; path: string | null; workspacePath: string | null; sha: string; size: number; tool: string; source: string; turnId?: string; requestedName?: string }): CabinetFile {
    const id = randomUUID();
    const mtime = fields.path ? statSync(absolute(fields.path)).mtimeMs : null;
    db.prepare(`INSERT INTO cabinet_files(id, task_id, owner, session_id, role, name, path, workspace_path, sha256, size, mtime_ms, tool, source, turn_id, requested_name, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?)`).run(id, task.id, owner, sessionRef(owner), role, fields.name, fields.path, fields.workspacePath, fields.sha, fields.size, mtime, fields.tool, fields.source, fields.turnId ?? null, fields.requestedName ?? null, now());
    db.prepare('UPDATE cabinet_tasks SET updated_at = ? WHERE id = ?').run(now(), task.id);
    return getFile(id)!;
  }

  const lookup = (owner: string, sha: string) => {
    const row = db.prepare("SELECT * FROM cabinet_files WHERE owner = ? AND sha256 = ? AND role IN ('received','deliverable') ORDER BY role = 'received' DESC, created_at DESC LIMIT 1").get(owner, sha) as unknown as FileRow | undefined;
    return row && toFile(row);
  };
  const sourceLabel = (file: CabinetFile) => file.role === 'received' ? `받은 원본(${file.source})` : `등록된 결과물(${file.source})`;

  const receivedLocks = new Map<string, Promise<void>>();
  async function fileReceivedLocked(owner: string, input: ReceivedInput, task: CabinetTask, sha: string): Promise<ReceivedFile> {
      const mine = db.prepare("SELECT * FROM cabinet_files WHERE task_id = ? AND owner = ? AND sha256 = ? AND role = 'received' LIMIT 1").get(task.id, owner, sha) as unknown as FileRow | undefined;
    const inCabinet = db.prepare("SELECT 1 FROM cabinet_files WHERE task_id = ? AND sha256 = ? AND role = 'received' AND path IS NOT NULL LIMIT 1").get(task.id, sha);
    if (mine && (input.cabinet === false || inCabinet) && (input.workspacePath === undefined || mine.workspace_path === input.workspacePath)) return toFile(mine);
    // The original is already in this request's folder (another bot on the same mail filed it): no second copy
    // there; this bot only gets its own sandbox copy and a row of its own.
    const filedAlready = input.cabinet !== false && !!inCabinet;
    let archive: ReturnType<typeof extractArchive> = null;
    let unreadable: string | undefined;
    // A broken or unsupported archive is still a received original: it is filed whole and the reason is reported.
    if (input.cabinet !== false) {
      try { archive = extractArchive(input.name, input.bytes); }
      catch (error) { unreadable = `압축을 풀 수 없어 파일 그대로 보관했습니다: ${(error as Error).message}`; }
    }
    const workspace = store.workspace(owner);
    const cleanup: string[] = [];
    try {
      const cabinetPath = input.cabinet === false || filedAlready ? null : await place(task, RECEIVED_DIR, input.name, input.bytes, true);
      if (cabinetPath) cleanup.push(absolute(cabinetPath));
      const workspacePath = input.workspacePath ?? (input.cabinet === false ? null : await workspaceCopy(owner, task, input.name, input.bytes));
      if (workspacePath && input.workspacePath === undefined) cleanup.push(path.join(workspace, workspacePath));
      const base = { tool: input.tool, ...(input.turnId ? { turnId: input.turnId } : {}) };
      const own = { name: cleanFileName(input.name), path: cabinetPath, workspacePath, sha, size: input.bytes.length, source: input.source, ...base };
      if (unreadable) return { ...insertFile(owner, task, 'received', own), archive: { files: 0, skipped: [{ path: own.name, reason: unreadable }] } };
      if (!archive) return insertFile(owner, task, 'received', own);
      // Every file inside a zip/tar is filed as a received original of its own, under 받은 파일/<archive name>/<path>.
      const stem = filedAlready ? cleanFileName(archive.stem) : withSuffix(cleanFileName(archive.stem), fileTaken(await taskDir(task, RECEIVED_DIR)));
      if (!filedAlready) cleanup.push(absolute(path.join(task.folder, RECEIVED_DIR, stem)));
      const filed: typeof own[] = [];
      for (const entry of archive.entries) {
        const parts = entry.path.split('/').map(part => cleanFileName(part));
        const leaf = parts.pop()!;
        const sub = path.join(RECEIVED_DIR, stem, ...parts);
        const entryPath = filedAlready ? null : await place(task, sub, leaf, entry.bytes, true);
        const entryWorkspace = await workspaceCopy(owner, task, leaf, entry.bytes, path.posix.join(stem, ...parts));
        cleanup.push(path.join(workspace, entryWorkspace));
        filed.push({ name: entryPath ? path.basename(entryPath) : leaf, path: entryPath, workspacePath: entryWorkspace, sha: sha256(entry.bytes), size: entry.bytes.length, source: `${input.name} 안의 파일`, ...base });
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const file = insertFile(owner, task, 'received', own);
        for (const entry of filed) insertFile(owner, task, 'received', entry);
        db.exec('COMMIT');
        return { ...file, archive: { files: filed.length, skipped: archive.skipped } };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    } catch (error) {
      // Nothing half-filed stays behind: the registry has no row for these files, so a retry starts clean.
      for (const full of cleanup.reverse()) await rm(full, { recursive: true, force: true }).catch(cause => cabinetWarn(`실패한 저장의 파일을 지우지 못했습니다: ${full}`, cause));
      throw error;
    }
  }

  const registry: TaskRegistry = {
    cabinetRoot: root,
    setTimeZone(value) { zone = value; },
    ensureTask,
    bindTurn,
    taskFor,
    boundTask,
    task: getTask,
    recordHandOver(taskId, actor, reason) {
      const task = getTask(taskId);
      if (task) recordHistory(task.id, actor, 'handed', task.status, task.status, reason);
    },
    taskByKey(owner, key) {
      const row = (sharedKey(key)
        ? db.prepare(`${taskSelect} WHERE t.key = ? ORDER BY t.created_at LIMIT 1`).get(key)
        : db.prepare(`${taskSelect} WHERE t.owner = ? AND t.key = ?`).get(owner, key)) as unknown as TaskRow | undefined;
      return row && toTask(row);
    },
    claimUnboundUploads(owner, turnId) {
      return Number(db.prepare("UPDATE cabinet_files SET turn_id = ? WHERE owner = ? AND role = 'received' AND tool = 'upload' AND turn_id IS NULL AND task_id IN (SELECT id FROM cabinet_tasks WHERE kind = 'chat')").run(turnId, owner).changes);
    },
    async refileTurn(owner, turnId, task) {
      const rows = db.prepare("SELECT f.*, t.folder AS chat_folder FROM cabinet_files f JOIN cabinet_tasks t ON t.id = f.task_id WHERE t.kind = 'chat' AND f.owner = ? AND f.turn_id = ? AND f.role = 'received' AND f.task_id <> ?").all(owner, turnId, task.id) as unknown as (FileRow & { chat_folder: string })[];
      for (const row of rows) {
        const chatReceived = path.join(row.chat_folder, RECEIVED_DIR);
        let moved: string | null = row.path;
        if (row.path) {
          // Files extracted from an archive keep their sub-folders (`<stem>/<path>`).
          const inside = path.relative(chatReceived, row.path);
          const sub = inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? path.dirname(inside) : '.';
          const dir = await taskDir(task, sub === '.' ? RECEIVED_DIR : path.join(RECEIVED_DIR, sub));
          const chosen = withSuffix(path.basename(row.path), fileTaken(dir), true);
          await rename(absolute(row.path), path.join(dir, chosen));
          moved = path.join(task.folder, RECEIVED_DIR, sub === '.' ? '' : sub, chosen);
        }
        db.prepare('UPDATE cabinet_files SET task_id = ?, path = ? WHERE id = ?').run(task.id, moved, row.id);
      }
      return rows.length;
    },
    ownedTask(owner, value) {
      if (value === undefined) return undefined;
      if (typeof value !== 'string' || !value.trim()) throw new FeatureError(400, 'task는 서류함 요청 ID여야 합니다.');
      const found = getTask(value.trim());
      if (!found) throw new FeatureError(404, '요청을 찾을 수 없습니다.');
      if (found.owner !== owner && !(sharedKinds.has(found.kind) && participates(owner, found.id))) throw new FeatureError(403, '이 봇의 요청이 아닙니다.');
      return found;
    },
    async fileReceived(owner, input) {
      const task = input.task ?? taskFor(owner, input.turnId);
      const sha = sha256(input.bytes);
      // Two bots filing the same attachment at once must see each other's row: one copy in the cabinet.
      const key = `${task.id}:${sha}`;
      const previous = receivedLocks.get(key) ?? Promise.resolve();
      const run = previous.then(() => fileReceivedLocked(owner, input, task, sha));
      const tail = run.then(() => undefined, () => undefined);
      receivedLocks.set(key, tail);
      void tail.then(() => { if (receivedLocks.get(key) === tail) receivedLocks.delete(key); });
      return run;
    },
    async relocateResults() {
      // Results saved under a request (`<요청>/결과물/`, `채팅/<봇>/결과물/`) move to the day folder of the day they were
      // saved, older versions to that day's `.이전 판`. The request keeps them and its history says where they went.
      const rows = (db.prepare("SELECT * FROM cabinet_files WHERE role IN ('deliverable','previous') AND path IS NOT NULL ORDER BY created_at").all() as unknown as FileRow[])
        .filter(row => row.path!.split(/[\\/]/)[0] !== OUTPUT_DIR);
      const emptied = new Set<string>(), movedBy = new Map<string, string[]>(), failed: string[] = [];
      let moved = 0;
      for (const row of rows) {
        // Open in another program (Windows), no permission, a full disk, a recorded path outside the cabinet: that file and
        // its record stay put for the next start, and the others still move.
        let from: string, target: string, movedTo: string | undefined;
        const created: string[] = [];
        try {
          from = absolute(row.path!);
          // A file no longer on disk stays where it was recorded; the reconcile pass marks it missing.
          if (!existsSync(from)) continue;
          const day = path.join(OUTPUT_DIR, formatDay(row.created_at, zone()));
          const rel = row.role === 'previous' ? path.join(day, PREVIOUS_DIR) : day;
          // Folders this move makes are remembered, so a failure does not leave empty day folders behind.
          const parts = rel.split(path.sep);
          for (let i = 1; i <= parts.length; i++) {
            const folder = path.join(root, ...parts.slice(0, i));
            if (!existsSync(folder)) created.unshift(folder);
          }
          const dir = await realFolder(root, rel);
          const chosen = withSuffix(path.basename(row.path!), fileTaken(dir), true);
          target = path.join(rel, chosen);
          // A move keeps the file's modification time, so it is read before the move.
          const mtime = statSync(from).mtimeMs;
          await rename(from, path.join(dir, chosen));
          movedTo = path.join(dir, chosen);
          db.prepare('UPDATE cabinet_files SET path = ?, mtime_ms = ? WHERE id = ?').run(target, mtime, row.id);
        } catch (cause) {
          cabinetWarn(`결과물을 옮기지 못했습니다: ${row.path}`, cause);
          // A move whose record could not follow goes back, so the record and the file stay together.
          if (movedTo) await rename(movedTo, absolute(row.path!)).catch(undoCause => cabinetWarn(`옮긴 결과물을 되돌리지 못했습니다: ${movedTo}`, undoCause));
          // Only folders this move created and that are still empty go (deepest first); an undo that failed keeps its file's folder.
          for (const folder of created) await rmdir(folder).catch(() => undefined);
          failed.push(row.path!);
          continue;
        }
        emptied.add(path.dirname(from));
        moved += 1;
        if (row.role === 'deliverable') movedBy.set(row.task_id, [...movedBy.get(row.task_id) ?? [], target.split(path.sep).join('/')]);
      }
      const at = now();
      for (const [taskId, paths] of movedBy) recordHistory(taskId, 'auto', 'moved', null, null, paths.join(', '), at);
      // Only folders left empty go; anything else in them (a file the user put there) keeps the folder.
      for (const dir of emptied) await rmdir(dir).catch(() => undefined);
      return { moved, failed };
    },
    async saveDeliverable(owner, input) {
      const task = input.task ?? taskFor(owner, input.turnId);
      const name = cleanFileName(input.name);
      const folder = outputFolder(task);
      absolute(folder);
      const dir = await realFolder(root, folder);
      // The new file is written and verified under a hidden name first; older versions move only after that succeeded.
      const staged = await stageAtomic(dir, name, input.bytes);
      const current = db.prepare("SELECT * FROM cabinet_files WHERE task_id = ? AND owner = ? AND role = 'deliverable' AND COALESCE(requested_name, name) = ? AND path IS NOT NULL").all(task.id, owner, name) as unknown as FileRow[];
      const moves: { row: FileRow; from: string; to: string; toRel: string; sha: string; size: number; mtime: number }[] = [];
      const absent: FileRow[] = [];
      let target: string | null = null;
      let committed!: CabinetFile;
      try {
        for (const row of current) {
          const from = absolute(row.path!);
          if (!existsSync(from)) { absent.push(row); continue; }
          // The row keeps the hash of the bytes that actually move (a hand-edited file is no longer what was registered).
          const moved = await readVerified(from);
          // An older version moves to `.이전 판` beside itself, in the day folder it was saved in.
          const previousRel = path.join(path.dirname(row.path!), PREVIOUS_DIR);
          const previousDir = await realFolder(root, previousRel);
          const to = withSuffix(previousName(path.basename(row.path!), new Date(), zone()), fileTaken(previousDir), true);
          await rename(from, path.join(previousDir, to));
          moves.push({ row, from, to: path.join(previousDir, to), toRel: path.join(previousRel, to), sha: sha256(moved), size: moved.length, mtime: statSync(path.join(previousDir, to)).mtimeMs });
        }
        const chosen = withSuffix(name, fileTaken(dir), true);
        target = path.join(dir, chosen);
        await commitStaged(staged, target);
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const move of moves) db.prepare("UPDATE cabinet_files SET role = 'previous', path = ?, state = 'ok', sha256 = ?, size = ?, mtime_ms = ? WHERE id = ?").run(move.toRel, move.sha, move.size, move.mtime, move.row.id);
          for (const row of absent) db.prepare("UPDATE cabinet_files SET role = 'previous', path = NULL, state = 'missing' WHERE id = ?").run(row.id);
          const file = insertFile(owner, task, 'deliverable', { name: chosen, path: path.join(folder, chosen), workspacePath: null, sha: staged.sha, size: input.bytes.length, tool: input.tool, source: input.source, requestedName: name, ...(input.turnId ? { turnId: input.turnId } : {}) });
          if (task.status === 'received') {
            db.prepare("UPDATE cabinet_tasks SET status = 'in_progress' WHERE id = ?").run(task.id);
            recordHistory(task.id, `bot:${owner}`, 'status', 'received', 'in_progress', '결과물 저장');
          }
          db.exec('COMMIT');
          committed = file;
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      } catch (error) {
        // Undo: drop the new file, then put the older versions back, so the last good deliverable stays in place.
        await discardStaged(staged);
        if (target) await rm(target, { force: true }).catch(cause => cabinetWarn(`새 결과물을 지우지 못했습니다: ${target}`, cause));
        for (const move of moves.reverse()) await rename(move.to, move.from).catch(cause => cabinetWarn(`이전 판을 되돌리지 못했습니다: ${move.to}`, cause));
        throw error;
      }
      // The bot works in a folder of the user's (its first connected folder): a copy lands there too, under the same output/<day>/. The save above already succeeded.
      const [workFolder] = hostSettings(db, owner).folders;
      if (!workFolder || !committed.path) return committed;
      try { return { ...committed, workFolderPath: await copyToWorkFolder(workFolder, path.dirname(committed.path), committed.name, input.bytes, [store.root, root]) }; }
      catch (error) { return { ...committed, workFolderError: error instanceof Error ? error.message : String(error) }; }
    },
    async fileLegacy(owner, input) {
      const sha = sha256(input.bytes);
      const same = db.prepare("SELECT * FROM cabinet_files WHERE task_id = ? AND sha256 = ? AND role = 'legacy' AND name = ? LIMIT 1").get(input.task.id, sha, cleanFileName(input.name)) as unknown as FileRow | undefined;
      if (same) return toFile(same);
      const filed = await place(input.task, input.subdir, input.name, input.bytes, false);
      return insertFile(owner, input.task, 'legacy', { name: cleanFileName(input.name), path: filed, workspacePath: null, sha, size: input.bytes.length, tool: 'migration', source: input.source });
    },
    lookup,
    file: getFile,
    assertSendable(owner, name, bytes, budget) {
      const found = lookup(owner, sha256(bytes));
      if (found) return sourceLabel(found);
      // An archive may carry Korean documents only when each one is itself a registered original or deliverable.
      const parts = reservedParts(name, bytes, budget);
      if (!parts.length) return plainSource;
      if (parts.some(part => part === null)) throw new FeatureError(403, opaqueRefusal(name));
      const whole = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const sources = parts.map(part => part && Buffer.compare(part, whole) !== 0 ? lookup(owner, sha256(part)) : undefined);
      if (sources.some(source => !source)) throw new FeatureError(403, sendRefusal(name));
      return `등록된 한글 문서를 담은 압축 파일(${[...new Set(sources.map(source => source!.source))].join(', ')})`;
    },
    assertKoreanSource(owner, name, bytes) {
      if (!reservedParts(name, bytes).length) return;
      if (!lookup(owner, sha256(bytes))) throw new FeatureError(403, sourceRefusal(name));
    },
    async resolveOutgoing(owner, value, limit, budget) {
      const raw = value.trim();
      if (raw.startsWith(DELIVERABLE_REF)) {
        const file = getFile(raw.slice(DELIVERABLE_REF.length));
        if (file?.owner === owner && file.role === 'previous') {
          // A later save of the same name moved this one to 이전 판: name the version that replaced it.
          const latest = db.prepare("SELECT id FROM cabinet_files WHERE owner = ? AND role = 'deliverable' AND task_id = ? AND name = ? ORDER BY created_at DESC LIMIT 1").get(owner, file.taskId, file.name) as { id: string } | undefined;
          throw new FeatureError(409, `이전 판이 된 결과물입니다(같은 이름으로 다시 저장됨)${latest ? `. 최신 판: ${DELIVERABLE_REF}${latest.id}` : ''}: ${file.name}`);
        }
        if (!file || file.owner !== owner || file.role !== 'deliverable' || !file.path) throw new FeatureError(404, `이 봇의 결과물이 아닙니다: ${raw}`);
        if (file.size > limit) throw new FeatureError(413, `파일이 너무 큽니다: ${file.name}`);
        const full = absolute(file.path);
        let bytes: Buffer;
        try { bytes = await readVerified(full); }
        catch (error) {
          if (error instanceof FeatureError) throw error;
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') { db.prepare("UPDATE cabinet_files SET state = 'missing' WHERE id = ?").run(file.id); throw new FeatureError(409, `서류함에서 파일을 찾지 못했습니다(옮기거나 이름을 바꿨다면 되돌리세요): ${file.path}`); }
          throw new FeatureError(503, error instanceof Error ? error.message : String(error));
        }
        if (sha256(bytes) !== file.sha256) {
          db.prepare("UPDATE cabinet_files SET state = 'changed' WHERE id = ?").run(file.id);
          throw new FeatureError(403, `서류함에서 내용이 바뀐 파일입니다(사람이 고쳤다면 서류함에서 수정본 등록을 누르면 그 내용으로 보내거나 이어서 작성 가능): ${file.name}`);
        }
        return { bytes, filename: file.name, source: sourceLabel(file), fileId: file.id };
      }
      const relative = stripMount(raw);
      let bytes: Buffer;
      try { bytes = readWorkspaceFile(store.workspace(owner), relative, limit).bytes; }
      catch (error) { throw new FeatureError(400, `파일을 읽을 수 없습니다 (${relative}): ${error instanceof FileAccessError || error instanceof Error ? error.message : ''}`); }
      return { bytes, filename: path.posix.basename(relative), source: registry.assertSendable(owner, relative, bytes, budget) };
    },
    recentMessageTask(owner, withinMs) {
      const row = db.prepare(`${taskSelect} WHERE t.owner = ? AND t.kind = 'message' AND t.status IN ('received', 'in_progress') AND t.updated_at > ? ORDER BY t.updated_at DESC LIMIT 1`)
        .get(owner, new Date(Date.now() - withinMs).toISOString()) as unknown as TaskRow | undefined;
      return row && toTask(row);
    },
    sweep,
    closeQuietTurn,
    latestSweep() {
      const row = db.prepare('SELECT at, closed FROM cabinet_sweeps ORDER BY id DESC LIMIT 1').get() as unknown as { at: string; closed: string } | undefined;
      return row ? { at: row.at, closed: JSON.parse(row.closed) as CabinetSweep['closed'] } : null;
    },
    updateTask(id: string, patch: TaskPatch, change?: StatusChange) {
      const task = getTask(id);
      if (!task) throw new FeatureError(404, '요청을 찾을 수 없습니다.');
      const statusChanged = patch.status !== undefined && patch.status !== task.status;
      if (statusChanged && !change) throw new Error('상태를 바꾸려면 변경한 쪽과 이유가 필요합니다.');
      const next = { ...task, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) } as CabinetTask;
      db.prepare(`UPDATE cabinet_tasks SET status = ?, deadline = ?, summary = ?, proposed = ?, confirm = ?, reply_draft = ?, goal_id = ?, title = ?, updated_at = ? WHERE id = ?`)
        .run(next.status, next.deadline, next.summary, JSON.stringify(next.proposed), JSON.stringify(next.confirm), next.replyDraft, next.goalId, next.title, now(), id);
      if (statusChanged) recordHistory(id, change!.actor, 'status', task.status, next.status, change!.reason);
      return getTask(id)!;
    },
    async reregister(fileId) {
      const file = getFile(fileId);
      if (!file?.path) throw new FeatureError(404, '서류함 파일을 찾을 수 없습니다.');
      if (file.role === 'received') throw new FeatureError(400, '받은 원본은 다시 등록할 필요가 없습니다.');
      const task = getTask(file.taskId)!;
      const bytes = await readVerified(absolute(file.path));
      const registered = await registry.saveDeliverable(file.owner, { task, name: file.name, bytes, tool: 'user-confirmed', source: '사용자가 확인한 수정본' });
      if (file.role === 'deliverable' || file.role === 'previous') db.prepare('UPDATE cabinet_files SET state = ? WHERE id = ?').run('ok', file.id);
      return registered;
    },
    async reconcile(onProgress) {
      const counts = { checked: 0, changed: 0, missing: 0, evicted: 0, conflict: 0 };
      // Metadata only: a file is hashed when its size or modification time differs from what was registered, never when
      // iCloud keeps just a placeholder. Missing rows are checked too, so a restored file recovers to ok.
      const rows = db.prepare('SELECT * FROM cabinet_files WHERE path IS NOT NULL').all() as unknown as FileRow[];
      onProgress?.(0, rows.length);
      let placeholders: Set<string> | undefined;
      try {
        placeholders = await windowsPlaceholders(root) ?? await datalessFiles(rows.flatMap(row => { try { return [absolute(row.path!)]; } catch { return []; } }));
      } catch (error) {
        // Without the placeholder list no row's state can be known (hashing a placeholder would download it): keep them all.
        cabinetWarn(`서류함 파일 상태를 확인하지 못했습니다(OneDrive·iCloud 자리표시 목록 실패): ${root}`, error);
        onProgress?.(rows.length, rows.length);
        return counts;
      }
      for (const row of rows) {
        counts.checked++;
        onProgress?.(counts.checked, rows.length);
        try {
          const full = absolute(row.path!);
          const disk = await diskState(full, placeholders);
          let next: FileState = disk.state;
          if (disk.state === 'ok') {
            if (row.mtime_ms !== null && row.size === disk.size && row.mtime_ms === disk.mtimeMs) next = row.state === 'changed' ? 'changed' : 'ok';
            else if (sha256(await readFile(full)) === row.sha256) {
              next = 'ok';
              db.prepare('UPDATE cabinet_files SET size = ?, mtime_ms = ? WHERE id = ?').run(disk.size, disk.mtimeMs, row.id);
            } else next = 'changed';
          }
          // iCloud keeps both sides of a sync conflict as `<stem> 2<ext>` next to the file.
          const ext = path.extname(full);
          if (next === 'ok' && existsSync(`${full.slice(0, full.length - ext.length)} 2${ext}`)) next = 'conflict';
          if (next === 'changed') counts.changed++; else if (next === 'missing') counts.missing++; else if (next === 'evicted') counts.evicted++; else if (next === 'conflict') counts.conflict++;
          if (next !== row.state) db.prepare('UPDATE cabinet_files SET state = ? WHERE id = ?').run(next, row.id);
        } catch (error) {
          // The state cannot be known (probe or read failed): keep the row as it was and say why.
          cabinetWarn(`서류함 파일 상태를 확인하지 못했습니다: ${row.path}`, error);
        }
      }
      return counts;
    },
    listTasks(limit = 500) {
      return (db.prepare(`${taskSelect} ORDER BY t.dated DESC, t.created_at DESC LIMIT ?`).all(limit) as unknown as TaskRow[]).map(toTask);
    },
    detail(id) {
      const task = getTask(id);
      if (!task) return undefined;
      const files = (db.prepare('SELECT * FROM cabinet_files WHERE task_id = ? ORDER BY created_at').all(id) as unknown as FileRow[]).map(toFile);
      const history = (db.prepare('SELECT * FROM cabinet_task_history WHERE task_id = ? ORDER BY id').all(id) as unknown as HistoryRow[]).map(row => ({
        at: row.at, actor: row.actor, actorName: actorName(row.actor, task), action: row.action, from: row.from_status, to: row.to_status, reason: row.reason,
      }));
      return { task, files, history };
    },
    absolute,
    async writeRequestNote(task) {
      // A chat day folder is only a place for results: no 요청.md next to them.
      if (task.kind === 'chat') return;
      const detail = registry.detail(task.id)!;
      const rowBot = task.ownerTitle ?? task.owner;
      const botOf = (owner: string) => owner === task.owner ? rowBot : botName(owner);
      const fileOwners = [...new Set(detail.files.map(file => file.owner))];
      const bots = [...new Set([rowBot, ...fileOwners.map(botOf)])];
      const lines = ['자동 생성 — 직접 고치지 마세요', '', `# ${task.title}`, '', `- 봇: ${bots.join(', ')}`, `- 상태: ${({ received: '받음', in_progress: '작업 중', delivered: '전달함', done: '완료' } as const)[task.status]}`];
      if (task.deadline) lines.push(`- 마감: ${formatDeadline(task.deadline, zone())}`);
      if (task.summary) lines.push('', '## 요청', '', task.summary);
      if (task.proposed.length) lines.push('', '## 제안값', '', ...task.proposed.map(item => `- ${item}`));
      if (task.confirm.length) lines.push('', '## 확인 필요', '', ...task.confirm.map(item => `- ${item}`));
      // Received files are listed inside 받은 파일; results by their path from the cabinet root (output/<day>/…).
      const list = (role: CabinetRole, base: string) => detail.files.filter(file => file.role === role && file.path).map(file => `- ${path.relative(base, file.path!).split(path.sep).join('/')}${fileOwners.length > 1 ? ` (${botOf(file.owner)})` : ''}`);
      const received = list('received', path.join(task.folder, RECEIVED_DIR)), delivered = list('deliverable', '');
      if (received.length) lines.push('', `## ${RECEIVED_DIR}`, '', ...received);
      if (delivered.length) lines.push('', '## 결과물', '', ...delivered);
      if (task.replyDraft) lines.push('', '## 회신 초안', '', task.replyDraft);
      const dir = await taskDir(task);
      const partial = path.join(dir, '.요청.md.partial');
      try {
        await writeFile(partial, `${lines.join('\n')}\n`, { mode: 0o644 });
        await rename(partial, path.join(dir, '요청.md'));
      } catch (error) {
        await rm(partial, { force: true });
        throw error;
      }
    },
  };
  registries.set(store, registry);
  return registry;
}
