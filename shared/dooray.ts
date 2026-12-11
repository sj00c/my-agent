import type { MailResults } from './mail-results.js';

/** Dooray (NHN) work account. Metadata only: the personal API token never appears here. */
export const DOORAY_DEFAULT_BASE_URL = 'https://api.dooray.com';

export interface DoorayStreamStatus {
  /** off: delivery toggle disabled or no bot routed; idle: not polled yet; ok / error: last poll result. */
  state: 'off' | 'idle' | 'ok' | 'error';
  lastPolledAt: string | null;
  /** Korean message for the last failure, e.g. "메신저 읽기 실패: …". */
  error: string | null;
  /** Items handed to the bot by the last successful poll. */
  delivered: number;
  /** True once the first poll recorded the starting point (no backlog is delivered). */
  baselined: boolean;
}
export type DoorayMessengerScope = 'mentions' | 'mentions_dm' | 'all';
export const DOORAY_MESSENGER_SCOPES: readonly DoorayMessengerScope[] = ['mentions', 'mentions_dm', 'all'];
export interface DoorayAccountInfo {
  baseUrl: string;
  /** Web address used for links, e.g. https://mycompany.dooray.com; null when not derivable. */
  webUrl: string | null;
  memberId: string;
  name: string;
  email: string | null;
  status: 'connected' | 'auth_failed';
  error: string | null;
  /** Bot that receives new Dooray work, or null. */
  routeSessionId: string | null;
  /** Bot that receives new-mail notices instead of routeSessionId; null = same bot as routeSessionId. */
  mailRouteSessionId: string | null;
  deliverTasks: boolean;
  /** Messenger reading uses endpoints missing from Dooray's official docs; it may stop working without notice. */
  deliverMessenger: boolean;
  /** Which messenger messages reach the bot: only ones mentioning me, mentions plus 1:1 rooms, or everything. */
  messengerScope: DoorayMessengerScope;
  /** New-mail alerts read from the "Dooray! News" notification room (undocumented endpoint, no browser needed). */
  deliverMail: boolean;
  /** 'login': mail is on but the request bot cannot be made until Claude or Codex is signed in; mail waits and nothing is lost. */
  inboxPending: 'login' | null;
  /**
   * The bot browser's Dooray web sign-in (mail read, draft, send): `ready` once a web call worked or the SSO page it was sent to
   * has a saved login the mail bot may use; `missing` when that SSO page has none; `unknown` until a mail call has shown the SSO page.
   */
  webLogin: 'unknown' | 'ready' | 'missing';
  /** The SSO page the web app sent the bot browser to, when known: where the saved web login must apply. */
  webLoginOrigin: string | null;
  /** How the turns handed to bots in the last 24 hours ended. */
  results: MailResults;
  pollMinutes: number;
  tasks: DoorayStreamStatus;
  messenger: DoorayStreamStatus;
  mail: DoorayStreamStatus;
  connectedAt: string;
}
export interface DoorayStatus {
  account: DoorayAccountInfo | null;
  defaultBaseUrl: string;
}
/** Body of `PUT /api/dooray/account` (connect or replace the token). */
export interface DoorayConnectRequest { baseUrl?: string; token: string; tenant?: string }
/** Body of `PUT /api/dooray/settings`; omitted fields stay unchanged. */
export interface DooraySettingsRequest {
  routeSessionId?: string | null;
  mailRouteSessionId?: string | null;
  deliverTasks?: boolean;
  deliverMessenger?: boolean;
  messengerScope?: DoorayMessengerScope;
  deliverMail?: boolean;
  pollMinutes?: number;
  tenant?: string;
}
