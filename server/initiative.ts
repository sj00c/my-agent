import { randomUUID } from 'node:crypto';
import { FeatureError, route, type FeatureContext, type FeatureService } from './feature-context.js';
import type { InitiativeActor, InitiativeHistoryEntry, Suggestion, SuggestionStatus, SuggestionTarget } from '../shared/initiative.js';

/**
 * Health cards: every 10 minutes each registered source reports what is broken now (no model call). A new problem becomes
 * one pending `다시 연결` card per fingerprint; a problem its source no longer reports is resolved by itself; a dismissed
 * fingerprint is never offered again. Every status change is appended to `initiative_history`.
 */

/** One broken connection, as its source sees it now. `fingerprint` names the problem, e.g. `google:<account>:reauth`. */
export interface HealthItem { fingerprint: string; title: string; reason: string; target: SuggestionTarget; action?: Suggestion['action'] }
export interface HealthSource { id: string; probe(): HealthItem[] }

const sources = new WeakMap<FeatureContext, Map<string, HealthSource>>();
/** Sources register from their own install, in any order relative to installInitiative. */
export function registerHealthSource(context: FeatureContext, source: HealthSource): () => void {
  const registered = sources.get(context) ?? new Map<string, HealthSource>();
  sources.set(context, registered);
  registered.set(source.id, source);
  return () => { if (registered.get(source.id) === source) registered.delete(source.id); };
}

const PROBE_MS = 10 * 60_000;
const FIRST_PROBE_MS = 5_000;
const HISTORY_KEEP = 2_000;
const now = () => new Date().toISOString();

interface Row { id: string; session_id: string | null; kind: string; fingerprint: string; status: SuggestionStatus; data: string; created_at: string; resolved_at: string | null }
const toSuggestion = (row: Row): Suggestion => {
  const data = JSON.parse(row.data) as Pick<Suggestion, 'title' | 'reason' | 'target' | 'action'>;
  return { id: row.id, sessionId: row.session_id, kind: 'reconnect', title: data.title, reason: data.reason, target: data.target, ...(data.action ? { action: data.action } : {}), status: row.status, fingerprint: row.fingerprint, createdAt: row.created_at, resolvedAt: row.resolved_at };
};

export function installInitiative(context: FeatureContext, options: { probeMs?: number; firstProbeMs?: number } = {}): FeatureService & { probe(): void } {
  const { db } = context.store;
  db.exec(`CREATE TABLE IF NOT EXISTS initiative_suggestions (id TEXT PRIMARY KEY, session_id TEXT, kind TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE, status TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT);
    CREATE TABLE IF NOT EXISTS initiative_history (id INTEGER PRIMARY KEY AUTOINCREMENT, suggestion_id TEXT NOT NULL, title TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL, from_status TEXT NOT NULL, to_status TEXT NOT NULL, reason TEXT NOT NULL);`);
  let closed = false;
  const record = (suggestion: Pick<Suggestion, 'id' | 'title'>, actor: InitiativeActor, from: SuggestionStatus | '', to: SuggestionStatus, reason: string) => {
    db.prepare('INSERT INTO initiative_history(suggestion_id,title,at,actor,from_status,to_status,reason) VALUES(?,?,?,?,?,?,?)').run(suggestion.id, suggestion.title, now(), actor, from, to, reason);
    db.prepare('DELETE FROM initiative_history WHERE id <= (SELECT max(id) FROM initiative_history) - ?').run(HISTORY_KEEP);
  };
  const setStatus = (row: Row, to: SuggestionStatus, actor: InitiativeActor, reason: string) => {
    db.prepare('UPDATE initiative_suggestions SET status=?,resolved_at=? WHERE id=?').run(to, to === 'pending' ? null : now(), row.id);
    record(toSuggestion(row), actor, row.status, to, reason);
  };

  const probe = () => {
    if (closed) return;
    let touched = false;
    for (const source of sources.get(context)?.values() ?? []) {
      let items: HealthItem[];
      // A source that cannot answer leaves its cards as they are: only a working probe resolves anything.
      try { items = source.probe(); } catch (error) { console.error(`연결 상태 확인 실패 (${source.id})`, error); continue; }
      const current = new Map(items.map(item => [`${source.id}:${item.fingerprint}`, item]));
      for (const [fingerprint, item] of current) {
        const data = JSON.stringify({ title: item.title, reason: item.reason, target: item.target, action: item.action });
        const row = db.prepare('SELECT * FROM initiative_suggestions WHERE fingerprint=?').get(fingerprint) as Row | undefined;
        if (!row) {
          const id = randomUUID();
          db.prepare('INSERT INTO initiative_suggestions(id,session_id,kind,fingerprint,status,data,created_at) VALUES(?,NULL,?,?,?,?,?)').run(id, 'reconnect', fingerprint, 'pending', data, now());
          record({ id, title: item.title }, 'auto', '', 'pending', item.reason); touched = true;
        } else if (row.status === 'resolved') {
          db.prepare('UPDATE initiative_suggestions SET data=? WHERE id=?').run(data, row.id);
          setStatus({ ...row, data }, 'pending', 'auto', `다시 끊김: ${item.reason}`); touched = true;
        } else if (row.status === 'pending' && row.data !== data) {
          db.prepare('UPDATE initiative_suggestions SET data=? WHERE id=?').run(data, row.id); touched = true;
        }
      }
      const open = db.prepare("SELECT * FROM initiative_suggestions WHERE status='pending' AND fingerprint LIKE ?").all(`${source.id}:%`) as unknown as Row[];
      for (const row of open) if (!current.has(row.fingerprint)) { setStatus(row, 'resolved', 'auto', '다시 연결됨'); touched = true; }
    }
    if (touched) context.changed('initiative');
  };
  const first = setTimeout(probe, options.firstProbeMs ?? FIRST_PROBE_MS); first.unref();
  const timer = setInterval(probe, options.probeMs ?? PROBE_MS); timer.unref();

  const find = (id: string): Row => {
    const row = db.prepare('SELECT * FROM initiative_suggestions WHERE id=?').get(id) as Row | undefined;
    if (!row) throw new FeatureError(404, '제안을 찾을 수 없습니다.');
    return row;
  };
  const { app } = context;
  app.get('/api/initiative/suggestions', route((req, res) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : null;
    const rows = db.prepare("SELECT * FROM initiative_suggestions WHERE status='pending' AND (session_id IS NULL OR session_id=?) ORDER BY created_at").all(sessionId) as unknown as Row[];
    res.json({ suggestions: rows.map(toSuggestion) });
  }));
  app.post('/api/initiative/suggestions/:id/dismiss', route((req, res) => {
    const row = find(String(req.params.id));
    if (row.status !== 'pending') throw new FeatureError(409, '이미 처리된 제안입니다.');
    setStatus(row, 'dismissed', 'user', '무시');
    context.changed('initiative');
    res.json({ suggestion: toSuggestion(find(row.id)) });
  }));
  app.get('/api/initiative/history', route((req, res) => {
    const after = Number(req.query.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw new FeatureError(400, 'after must be a nonnegative integer.');
    const rows = db.prepare('SELECT id,suggestion_id AS suggestionId,title,at,actor,from_status AS "from",to_status AS "to",reason FROM initiative_history WHERE id>? ORDER BY id DESC LIMIT 200').all(after) as unknown as InitiativeHistoryEntry[];
    res.json({ history: rows });
  }));

  return { probe, close() { closed = true; clearTimeout(first); clearInterval(timer); } };
}
