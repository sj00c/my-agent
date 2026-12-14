import type { DatabaseSync } from 'node:sqlite';
import type { MailResults } from '../shared/mail-results.js';

/** Results cover the last day; delivery records are kept for 30 days and finished turns stay in task_queue until their bot is deleted. */
export const RESULTS_WINDOW_MS = 24 * 60 * 60_000;

const turnStatus = (db: DatabaseSync, turnId: string) => (db.prepare('SELECT status FROM task_queue WHERE turn_id = ?').get(turnId) as { status: string } | undefined)?.status;
/** A turn that ended without doing its work (failed, cancelled, cut off by a restart): the mail may be handed over again. */
export const isRetryable = (db: DatabaseSync, turnId: string): boolean => { const status = turnStatus(db, turnId); return status === 'failed' || status === 'cancelled'; };

/**
 * Counts the turns that delivered notices, by how their task ended and whether an approval card of theirs expired unanswered.
 * `delivered` selects (turn_id, mail) of the turns delivered since the one `?` it holds; everything is counted in one statement.
 */
export function mailResults(db: DatabaseSync, delivered: string, since: string): MailResults {
  const counts = db.prepare(`SELECT
      COALESCE(SUM(q.status IN ('queued', 'running')), 0) AS running,
      COALESCE(SUM(q.status = 'completed'), 0) AS completed,
      COALESCE(SUM(q.status = 'failed'), 0) AS failed,
      COALESCE(SUM(q.status = 'cancelled'), 0) AS cancelled,
      COALESCE(SUM(EXISTS (SELECT 1 FROM approval_requests a WHERE a.turn_id = d.turn_id AND a.status = 'expired')), 0) AS expired,
      COALESCE(SUM(d.mail AND q.status IN ('failed', 'cancelled')), 0) AS retryable
    FROM (${delivered}) d LEFT JOIN task_queue q ON q.turn_id = d.turn_id`).get(since) as unknown as MailResults;
  return { ...counts };
}
