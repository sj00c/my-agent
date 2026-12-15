/** Mailboxes whose new mail can go to a routine or to the 받은 요청 bot. */
export type MailSource = 'gmail' | 'dooray' | 'imap';
/** Who handles one received mail: a routine, the 받은 요청 bot, or nobody yet while a routine's condition is checked. */
export type MailOwner = 'parked' | 'routine' | 'inbox';
/**
 * `judging`: a routine's condition is being checked. Routine: `queued` (run reserved), `done`, `denied` (the user refused
 * the run), `failed` (the run failed after a tool ran). Inbox: `inbox` (no routine took it), `transferred` (handed back,
 * waiting to reach the 받은 요청 bot), `delivered`, `skipped_automated` (handed back but automated, so not delivered),
 * `orphaned` (handed back after its account was removed).
 */
export type MailOwnerState = 'judging' | 'queued' | 'done' | 'denied' | 'failed' | 'inbox' | 'transferred' | 'delivered' | 'skipped_automated' | 'orphaned';
export type MailOwnerActor = 'auto' | 'user' | `routine:${string}`;
/** A received mail a routine works on: the routine run's turn is a mail turn bound to the request `taskId`. */
/** `address`: the mailbox as its tools name it (Gmail: the account's email). */
export interface ReceivedMail { source: MailSource; account: string; address: string; mailKey: string; taskId: string }
/** One ownership decision or change; `notify`: the user is told (mail handed back to the inbox, a routine run that failed after acting). */
export interface MailOwnerHistoryEntry {
  id: number; mailKey: string; at: string; actor: MailOwnerActor; from: MailOwner | null; to: MailOwner; state: MailOwnerState;
  subject: string; reason: string; notify: boolean;
}
