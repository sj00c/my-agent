/** How the work handed to bots from mail/work notices ended in the last 24 hours (turn counts, not items). */
export interface MailResults {
  /** Still queued or running. */
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  /** Turns with an approval card that nobody answered in time: the step it guarded (save, send) did not run. */
  expired: number;
  /** Failed or cancelled mail turns that "다시 처리" can hand over again. */
  retryable: number;
}
/** Answer of the "다시 처리" routes: `held` is why the rest was not handed over (bot not ready, queue full), or null. */
export interface MailReprocessResult { requeued: number; held: string | null }
