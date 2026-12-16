import type { MailResults } from './mail-results.js';

/** IMAP mailboxes (receive and draft only). Metadata only: the password lives in the OS credential store and never appears here. */

export interface ImapAccountInfo {
  id: string;
  label: string;
  host: string;
  port: number;
  user: string;
  mailbox: string;
  pollSeconds: number;
  /** Bot that receives this mailbox's new mail; null = the request bot (default). */
  routeSessionId: string | null;
  /** False: new mail is not handed to any bot. */
  deliver: boolean;
  status: 'connected' | 'error';
  /** Why the account is in error, or why its mail is waiting (no bot, bot not ready). */
  error: string | null;
  /** The newest UIDVALIDITY reset (the mailbox was rebuilt, so the starting point moved), shown for a week. */
  notice: string | null;
  uidValidity: string | null;
  /** Newest UID already looked at; null while nobody takes this mailbox's mail (the starting point is taken again when one does). */
  lastUid: number | null;
  lastPolledAt: string | null;
  log: ImapLogEntry[];
}
export interface ImapLogEntry { at: string; kind: 'added' | 'rebaseline' | 'error'; message: string }
export interface ImapStatus {
  accounts: ImapAccountInfo[];
  /** 'login': mail goes to the request bot, which cannot be made until Claude or Codex is signed in; mail waits and nothing is lost. */
  inboxPending: 'login' | null;
  /** How the turns handed to bots in the last 24 hours ended, over every mailbox. */
  results: MailResults;
}
/** Body of `POST /api/imap/accounts`. TLS (implicit, port 993) is the only transport. */
export interface ImapAccountInput {
  label?: string;
  host: string;
  port?: number;
  user: string;
  password: string;
  mailbox?: string;
  pollSeconds?: number;
  routeSessionId?: string | null;
  deliver?: boolean;
}
/** Body of `PATCH /api/imap/accounts/:id`; a new `password` is verified against the server first. */
export interface ImapAccountPatch { label?: string; routeSessionId?: string | null; deliver?: boolean; pollSeconds?: number; password?: string }
