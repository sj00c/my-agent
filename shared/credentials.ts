/** Metadata shapes only. Secret values (passwords, card numbers, CVCs, app passwords) never appear here. */
export type SetupState = 'idle' | 'installing' | 'ready' | 'failed' | 'cancelled';

export interface OnePasswordAccount { accountUuid: string; email: string; url: string }
export interface OnePasswordVault { vaultId: string; name: string }
export interface OnePasswordItem { itemId: string; vaultId: string; title: string; category: string; urls: string[]; updatedAt: string | null }
export interface OnePasswordStatus {
  supported: boolean;
  cliPath: string | null;
  version: string | null;
  verified: boolean;
  desktopApp: boolean;
  canInstall: boolean;
  setup: { state: SetupState; error?: string };
  connection: (OnePasswordAccount & { connectedAt: string }) | null;
  error?: string;
}
export interface OnePasswordBotVault { sessionId: string; vaultId: string; name: string; grantedAt: string }
export interface OnePasswordGrantInfo { id: string; sessionId: string; itemTitle: string; vaultName: string; field: string; target: string; expiresAt: string }
export type OnePasswordMoveItemStatus = 'pending' | 'moving' | 'moved' | 'failed';
export interface OnePasswordMove {
  id: string;
  accountUuid: string;
  from: OnePasswordVault;
  to: OnePasswordVault;
  state: 'preview' | 'running' | 'completed' | 'partial' | 'cancelled';
  items: { itemId: string; title: string; status: OnePasswordMoveItemStatus; error?: string }[];
  createdAt: string;
  updatedAt: string;
}

export interface BillingAddress {
  id: string;
  label: string;
  name: string;
  line1: string;
  line2: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
  phone: string;
  updatedAt: string;
}
export type CardBrand = 'visa' | 'mastercard' | 'amex' | 'discover' | 'jcb' | 'diners' | 'unionpay' | 'unknown';
export interface CardInfo {
  id: string;
  sessionId: string | null;
  nickname: string;
  holder: string;
  brand: CardBrand;
  last4: string;
  expMonth: number;
  expYear: number;
  hasCvc: boolean;
  addressId: string | null;
  label: string;
  updatedAt: string;
}
export interface CardUse { id: string; cardId: string; sessionId: string; origin: string; filled: string[]; missing: string[]; error: string | null; at: string }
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
