/** Metadata shapes only. Secret values (passwords, app passwords) never appear here. */
/** Saved web login metadata. Username and password live only in Keychain; `usernameHint` shows at most the first two characters. */
export interface WebLoginInfo {
  id: string;
  label: string;
  /** Exact https origins where the login may be filled, e.g. https://nsso.kist.re.kr */
  origins: string[];
  /** True: every bot may use it. False: only `botIds` (which may become empty when those bots are deleted). */
  allBots: boolean;
  botIds: string[];
  usernameHint: string;
  updatedAt: string;
}

export interface MailEndpoint { host: string; port: number; secure: boolean; user: string }
export interface MailInboxInfo {
  id: string;
  sessionId: string;
  address: string;
  displayName: string;
  imap: MailEndpoint;
  smtp: MailEndpoint;
  mailbox: string;
  pollSeconds: number;
  routeIncoming: boolean;
  enabled: boolean;
  status: 'idle' | 'polling' | 'error' | 'disabled';
  lastError: string | null;
  lastPolledAt: string | null;
  createdAt: string;
}
export interface MailAttachmentInfo { name: string; size: number; contentType: string; path: string | null; skipped?: string }
export interface MailMessageInfo {
  id: string;
  inboxId: string;
  uid: number;
  from: string;
  to: string;
  subject: string;
  date: string | null;
  snippet: string;
  attachments: MailAttachmentInfo[];
  direction: 'incoming' | 'outgoing';
  turnId: string | null;
  receivedAt: string;
}
