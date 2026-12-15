/**
 * Cards the app offers on its own ("봇이 먼저 제안"). `reconnect`: a connection that stopped working (always on, no
 * model), resolved by itself once the connection works again. Nothing changes without the user's click, and every status
 * change is recorded in the history.
 */
export type SuggestionKind = 'reconnect';
export type SuggestionStatus = 'pending' | 'dismissed' | 'resolved';
/** Where the card's button leads: a Plugins or Settings page, or a tab of the card's bot. */
export type SuggestionTarget = { surface: 'plugins'; page: 'google' | 'imap' | 'dooray' | 'installed' } | { surface: 'bot'; page: 'routines' };
export interface Suggestion {
  id: string;
  /** The bot the card belongs to; null = every chat shows it (an app-wide connection). */
  sessionId: string | null;
  kind: SuggestionKind; title: string; reason: string; target: SuggestionTarget;
  /** `open`: the card only informs, and its button opens the page; absent: the connection is broken and the button reconnects. */
  action?: 'open';
  status: SuggestionStatus;
  /** Same problem, same card: a dismissed fingerprint is never offered again. */
  fingerprint: string;
  createdAt: string; resolvedAt: string | null;
}
export type InitiativeActor = 'user' | 'auto';
/** One status change of a card, append-only. `from` is '' when the card was first offered. */
export interface InitiativeHistoryEntry { id: number; suggestionId: string; title: string; at: string; actor: InitiativeActor; from: SuggestionStatus | ''; to: SuggestionStatus; reason: string }
