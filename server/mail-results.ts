import type { DatabaseSync } from 'node:sqlite';
import type { MailResults } from '../shared/mail-results.js';

/** Results cover the last day; delivery records are kept for 30 days and finished turns stay in task_queue until their bot is deleted. */
export const RESULTS_WINDOW_MS = 24 * 60 * 60_000;
export interface DeliveredTurn { turn_id: string; mail: number }

const turnStatus = (db: DatabaseSync, turnId: string) => (db.prepare('SELECT status FROM task_queue WHERE turn_id = ?').get(turnId) as { status: string } | undefined)?.status;
/** A turn that ended without doing its work (failed, cancelled, cut off by a restart): the mail may be handed over again. */
export const isRetryable = (db: DatabaseSync, turnId: string): boolean => { const status = turnStatus(db, turnId); return status === 'failed' || status === 'cancelled'; };

/** Counts the turns that delivered notices, by how their task ended and whether an approval card of theirs expired unanswered. */
export function mailResults(db: DatabaseSync, turns: DeliveredTurn[]): MailResults {
  const results: MailResults = { running: 0, completed: 0, failed: 0, cancelled: 0, expired: 0, retryable: 0 };
  for (const turn of turns) {
    const status = turnStatus(db, turn.turn_id);
    if (status === 'queued' || status === 'running') results.running++;
    else if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      results[status]++;
      if (turn.mail && status !== 'completed') results.retryable++;
    }
    if (db.prepare("SELECT 1 FROM approval_requests WHERE turn_id = ? AND status = 'expired' LIMIT 1").get(turn.turn_id)) results.expired++;
  }
  return results;
}
