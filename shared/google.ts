import type { MailResults } from './mail-results.js';

/** Google sign-in (Gmail). Metadata only: the client secret and OAuth tokens never appear here. */

export interface GoogleAccountInfo {
  id: string;
  email: string;
  name: string | null;
  pictureUrl: string | null;
  /** Gmail access granted. */
  gmail: boolean;
  status: 'connected' | 'reauth_required' | 'error';
  error: string | null;
  /** Bot that receives new Gmail messages, or null. */
  /** Bot that receives this account's new mail; null = the request bot (default). */
  routeSessionId: string | null;
  /** False: new mail is not handed to any bot. */
  deliver: boolean;
  connectedAt: string;
}
export interface GoogleStatus {
  /** Client ID and secret saved. */
  configured: boolean;
  /** Masked, e.g. "1234…apps.googleusercontent.com". */
  clientIdHint: string | null;
  /** Loopback redirect used for sign-in. Desktop-app clients need no registration; shown for transparency. */
  redirectUri: string;
  accounts: GoogleAccountInfo[];
  /** 'login': mail goes to the request bot, which cannot be made until Claude or Codex is signed in; mail waits and nothing is lost. */
  inboxPending: 'login' | null;
  /** How the turns handed to bots in the last 24 hours ended, over every account. */
  results: MailResults;
}
/** Body of `POST /api/google/login`. `accountId` re-signs an existing account (sent to Google as `login_hint`). */
export interface GoogleLoginRequest { accountId?: string }
export interface GoogleLoginAttempt { attemptId: string; authorizationUrl: string }
export interface GoogleLoginState { state: 'waiting' | 'connected' | 'failed' | 'cancelled' | 'expired'; message: string | null; accountId: string | null }
