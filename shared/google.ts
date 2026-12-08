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
  routeSessionId: string | null;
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
}
/** Body of `POST /api/google/login`. `accountId` re-signs an existing account (sent to Google as `login_hint`). */
export interface GoogleLoginRequest { accountId?: string }
export interface GoogleLoginAttempt { attemptId: string; authorizationUrl: string }
export interface GoogleLoginState { state: 'waiting' | 'connected' | 'failed' | 'cancelled' | 'expired'; message: string | null; accountId: string | null }
