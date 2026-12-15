import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { isEffort, type Effort } from '../shared/models.js';
import type { EventPayload, Provider, Session, SessionDetail, SessionEvent } from '../shared/types.js';

interface SessionRow {
  id: string; title: string; provider: Provider; model: string | null;
  resolved_model: string | null;
  effort: string | null;
  created_at: string; updated_at: string; status: Session['status'];
  sdk_session_id: string | null; active_turn_id: string | null;
}
const fromRow = (row: SessionRow): Session => ({
  id: row.id, title: row.title, provider: row.provider, createdAt: row.created_at,
  updatedAt: row.updated_at, status: row.status,
  ...(row.model ? { model: row.model } : {}),
  ...(row.effort && isEffort(row.provider, row.effort) ? { effort: row.effort } : {}),
  ...(row.resolved_model ? { resolvedModel: row.resolved_model } : {}),
  ...(row.sdk_session_id ? { sdkSessionId: row.sdk_session_id } : {}),
  ...(row.active_turn_id ? { activeTurnId: row.active_turn_id } : {}),
});

export class ModelChangeError extends Error {
  readonly status = 409;
}

export interface InstanceFile { instanceKey: string; createdAt: string; migratedFrom?: string; migratedAt?: string }
export type InstanceOrigin = 'fresh' | 'adopted' | 'migrated' | 'existing' | 'override';

/** `<root>/instance.json`, or undefined when absent. A malformed file is a hard error: guessing would orphan credentials. */
export function readInstanceFile(root: string): InstanceFile | undefined {
  const file = path.join(root, 'instance.json');
  if (!existsSync(file)) return undefined;
  let value: Partial<InstanceFile>;
  try { value = JSON.parse(readFileSync(file, 'utf8')) as Partial<InstanceFile>; }
  catch { throw new Error(`${file} 파일이 손상되었습니다. 백업에서 복구하세요.`); }
  if (typeof value.instanceKey !== 'string' || !value.instanceKey || typeof value.createdAt !== 'string') throw new Error(`${file} 파일 형식이 올바르지 않습니다.`);
  return value as InstanceFile;
}

export function writeInstanceFile(root: string, value: InstanceFile): void {
  const file = path.join(root, 'instance.json');
  writeFileSync(`${file}.partial`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.partial`, file);
}

export interface StoreOptions {
  /** The human filing cabinet. A Store opened without one (tests, tools) files into `<root>/cabinet`, never Documents. */
  cabinetRoot?: string;
  /** Test/e2e override of the credential identity (`MYBOT_INSTANCE_KEY`). */
  instanceKey?: string;
}

export class Store {
  readonly db: DatabaseSync;
  /**
   * Stable identity of this data folder: it names the Keychain/Credential Manager service, the Claude login item and
   * the Docker computer namespace. It is saved in `instance.json`, so moving the folder keeps every credential.
   */
  readonly instanceKey: string;
  readonly instanceOrigin: InstanceOrigin;
  readonly cabinetRoot: string;
  /** Hot statements, prepared once: node:sqlite has no statement cache. */
  private readonly eventRows: StatementSync;
  private readonly sql: Record<'insertEvent' | 'setStatus' | 'setSdkSession' | 'setResolvedModel' | 'setModel' | 'resetContext' | 'touchUser' | 'turnRows' | 'updatePayload' | 'deleteEvent', StatementSync>;
  constructor(readonly root: string, options: StoreOptions = {}) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    // The data folder holds conversations and the history index: only this user, also for a folder created or copied
    // with looser modes. The database files get the same (SQLite creates its -wal/-shm with the database's mode).
    if (process.platform !== 'win32') chmodSync(root, 0o700);
    this.cabinetRoot = path.resolve(options.cabinetRoot ?? path.join(root, 'cabinet'));
    const hadDb = existsSync(path.join(root, 'sessions.sqlite'));
    const instance = readInstanceFile(root);
    if (options.instanceKey) { this.instanceKey = options.instanceKey; this.instanceOrigin = 'override'; }
    else if (instance) { this.instanceKey = instance.instanceKey; this.instanceOrigin = instance.migratedFrom ? 'migrated' : 'existing'; }
    else {
      this.instanceKey = path.resolve(root);
      this.instanceOrigin = hadDb ? 'adopted' : 'fresh';
      writeInstanceFile(root, { instanceKey: this.instanceKey, createdAt: new Date().toISOString() });
    }
    this.db = new DatabaseSync(path.join(root, 'sessions.sqlite'));
    if (process.platform !== 'win32') for (const file of ['sessions.sqlite', 'sessions.sqlite-wal', 'sessions.sqlite-shm']) if (existsSync(path.join(root, file))) chmodSync(path.join(root, file), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, status TEXT NOT NULL,
        sdk_session_id TEXT, active_turn_id TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id),
        turn_id TEXT NOT NULL, at TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_session ON events(session_id, id);
      CREATE INDEX IF NOT EXISTS events_turn ON events(turn_id);`);
    const columns = this.db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
    if (!columns.some(column => column.name === 'resolved_model')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN resolved_model TEXT');
    }
    if (!columns.some(column => column.name === 'effort')) this.db.exec('ALTER TABLE sessions ADD COLUMN effort TEXT');
    // The models an SDK listed for this account during a run (server/models.ts).
    this.db.exec('CREATE TABLE IF NOT EXISTS model_catalogs(provider TEXT PRIMARY KEY, models TEXT NOT NULL, fetched_at TEXT NOT NULL)');
    this.eventRows = this.db.prepare('SELECT id, turn_id, at, payload FROM events WHERE session_id = ? AND id > ? ORDER BY id');
    this.sql = {
      insertEvent: this.db.prepare('INSERT INTO events(session_id, turn_id, at, payload) VALUES (?, ?, ?, ?)'),
      setStatus: this.db.prepare('UPDATE sessions SET status = ?, updated_at = ?, active_turn_id = ? WHERE id = ?'),
      setSdkSession: this.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?'),
      setResolvedModel: this.db.prepare('UPDATE sessions SET resolved_model = ? WHERE id = ?'),
      setModel: this.db.prepare('UPDATE sessions SET model = ?, effort = ?, resolved_model = NULL, updated_at = ? WHERE id = ?'),
      resetContext: this.db.prepare('UPDATE sessions SET sdk_session_id = NULL WHERE id = ?'),
      touchUser: this.db.prepare("UPDATE sessions SET updated_at = ?, title = CASE WHEN title = '새 작업' THEN ? ELSE title END WHERE id = ?"),
      turnRows: this.db.prepare("SELECT id, payload FROM events WHERE session_id = ? AND turn_id = ? AND json_extract(payload,'$.type') IN ('text','tool') ORDER BY id"),
      updatePayload: this.db.prepare('UPDATE events SET payload = ? WHERE id = ?'),
      deleteEvent: this.db.prepare('DELETE FROM events WHERE id = ?'),
    };
    // One-time: compact streamed deltas of turns finished before compaction existed (user_version 1).
    const version = this.db.prepare('PRAGMA user_version').get();
    if (!version || Number(version.user_version) < 1) {
      const turns = this.db.prepare("SELECT DISTINCT e.session_id, e.turn_id FROM events e JOIN sessions s ON s.id = e.session_id WHERE json_extract(e.payload,'$.type') IN ('text','tool') AND e.turn_id IS NOT s.active_turn_id").all() as { session_id: string; turn_id: string }[];
      this.db.exec('BEGIN IMMEDIATE');
      try { for (const turn of turns) this.compactTurn(turn.session_id, turn.turn_id); this.db.exec('PRAGMA user_version = 1; COMMIT'); }
      catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
  }
  list(): Session[] {
    return (this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all() as unknown as SessionRow[]).map(fromRow);
  }
  get(id: string): Session | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as unknown as SessionRow | undefined;
    return row && fromRow(row);
  }
  create(provider: Provider, model?: string, title = '새 작업', effort?: Effort): SessionDetail {
    const id = randomUUID();
    const at = new Date().toISOString();
    mkdirSync(this.workspace(id), { recursive: true, mode: 0o700 });
    mkdirSync(this.state(id), { recursive: true, mode: 0o700 });
    this.db.prepare('INSERT INTO sessions (id, title, provider, model, effort, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, title, provider, model ?? null, effort ?? null, at, at, 'idle');
    return { session: this.get(id)!, events: [] };
  }
  setModel(id: string, model: string | undefined, effort: Effort | undefined): { session: Session; event?: SessionEvent } {
    const session = this.get(id);
    if (!session) throw new Error('Session not found.');
    if (session.status === 'running') throw new ModelChangeError('실행이 끝난 후 모델을 변경하세요.');
    if (session.model === model && session.effort === effort) return { session };
    const event = this.append(id, randomUUID(), { type: 'model-selection', model: model ?? null, effort: effort ?? null });
    return { session: this.get(id)!, event };
  }
  events(id: string, after = 0): SessionEvent[] { return [...this.iterateEvents(id, after)]; }
  /** Rows are parsed one at a time, so a caller that stops early (a slow SSE client) does not pay for the rest. */
  *iterateEvents(id: string, after = 0): Generator<SessionEvent> {
    for (const row of this.eventRows.iterate(id, after) as unknown as Iterable<{ id: number; turn_id: string; at: string; payload: string }>) {
      yield { ...JSON.parse(row.payload), id: row.id, turnId: row.turn_id, at: row.at };
    }
  }
  append(id: string, turnId: string, payload: EventPayload): SessionEvent {
    const at = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.sql.insertEvent.run(id, turnId, at, JSON.stringify(payload));
      if (payload.type === 'status') {
        this.sql.setStatus.run(payload.status, at, payload.status === 'running' ? turnId : null, id);
        if (payload.status !== 'running') this.compactTurn(id, turnId);
      } else if (payload.type === 'session') {
        this.sql.setSdkSession.run(payload.sdkSessionId, id);
      } else if (payload.type === 'model') {
        this.sql.setResolvedModel.run(payload.model, id);
      } else if (payload.type === 'model-selection') {
        this.sql.setModel.run(payload.model, payload.effort ?? null, at, id);
      } else if (payload.type === 'context-reset') {
        this.sql.resetContext.run(id);
      } else if (payload.type === 'user') {
        this.sql.touchUser.run(at, payload.text.replace(/\s+/g, ' ').slice(0, 48), id);
      }
      this.db.exec('COMMIT');
      return { ...payload, id: Number(result.lastInsertRowid), turnId, at };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /**
   * A finished turn keeps one event per streamed message and per tool call: the first row (its id anchors reactions,
   * threads and replies) receives the final text/state and the later delta rows are dropped. Long conversations then
   * load and replay in a fraction of the rows.
   */
  compactTurn(sessionId: string, turnId: string): void {
    const rows = this.sql.turnRows.all(sessionId, turnId) as unknown as { id: number; payload: string }[];
    const groups = new Map<string, { first: number; rest: number[]; payload: Record<string, unknown> }>();
    for (const row of rows) {
      const event = JSON.parse(row.payload) as Record<string, unknown>;
      const key = event.type === 'text' ? `text:${String(event.messageId)}` : `tool:${String(event.toolId)}`;
      const group = groups.get(key);
      if (!group) { groups.set(key, { first: row.id, rest: [], payload: event }); continue; }
      group.rest.push(row.id);
      if (event.type === 'text') group.payload = { ...group.payload, text: event.mode === 'replace' ? event.text : `${String(group.payload.text ?? '')}${String(event.text ?? '')}`, mode: 'replace' };
      else group.payload = { ...group.payload, ...Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined)) };
    }
    const { updatePayload: update, deleteEvent: remove } = this.sql;
    for (const group of groups.values()) {
      if (!group.rest.length) continue;
      update.run(JSON.stringify(group.payload), group.first);
      for (const id of group.rest) remove.run(id);
    }
  }
  rename(id: string, title: string): Session {
    if (!this.get(id)) throw new Error('Session not found.');
    this.db.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?').run(title, new Date().toISOString(), id);
    return this.get(id)!;
  }
  /** Caller owns the transaction and dependent-feature cleanup. */
  deleteIdle(id: string): void {
    const session = this.get(id);
    if (!session) throw new Error('Session not found.');
    if (session.status === 'running') throw new ModelChangeError('실행 중인 봇은 삭제할 수 없습니다.');
    this.db.prepare('DELETE FROM events WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }
  /** The bot's scratch folder, mounted as `/workspace`. Kept apart from `sessions/<id>` (app state never mounted). */
  workspace(id: string): string { return path.join(this.root, 'workspaces', id); }
  /** Every folder owned by one bot, as `[parent, folder]`; deleting a bot removes these and never the 서류함. */
  ownedDirectories(id: string): [string, string][] {
    return ['sessions', 'workspaces'].map(name => [path.join(this.root, name), path.join(this.root, name, id)]);
  }
  state(id: string): string { return path.join(this.root, 'sessions', id, 'state'); }
  close(): void { this.db.close(); }
}
