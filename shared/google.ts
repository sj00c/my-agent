/** Google sign-in (Gmail · Calendar · Drive). Metadata only: the client secret and OAuth tokens never appear here. */
export type GoogleProduct = 'gmail' | 'calendar' | 'drive';
export const googleProducts: readonly GoogleProduct[] = ['gmail', 'calendar', 'drive'];
export const googleProductLabels: Record<GoogleProduct, string> = { gmail: 'Gmail', calendar: 'Google 캘린더', drive: 'Google 드라이브' };

export interface GoogleAccountInfo {
  id: string;
  email: string;
  name: string | null;
  pictureUrl: string | null;
  /** Granted scopes mapped to products. */
  products: GoogleProduct[];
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
export interface GoogleLoginRequest { products?: GoogleProduct[]; accountId?: string }
export interface GoogleLoginAttempt { attemptId: string; authorizationUrl: string }
export interface GoogleLoginState { state: 'waiting' | 'connected' | 'failed' | 'cancelled' | 'expired'; message: string | null; accountId: string | null }
