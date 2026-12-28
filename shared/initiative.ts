import { providerTriggerLabel, type RoutineSchedule } from './automation.js';

/**
 * Cards the app offers on its own ("봇이 먼저 제안"). `reconnect`: a connection that stopped working (always on, no
 * model), resolved by itself once the connection works again. `routine`: a new routine the bot proposes at a check-in
 * (a model reads a digest of the local data). `retrigger`: a timed routine that would fit an event trigger better (found
 * without a model). Nothing changes without the user's click, and every status change is recorded in the history.
 */
export type SuggestionKind = 'routine' | 'reconnect' | 'retrigger';
export type SuggestionStatus = 'pending' | 'added' | 'dismissed' | 'resolved';
/** Where the card's button leads: a Plugins or Settings page, or a tab of the card's bot (a `bot` target is only on a card that has a bot). */
export type SuggestionTarget = { surface: 'plugins'; page: 'google' | 'imap' | 'dooray' | 'github' | 'notion' | 'installed' } | { surface: 'bot'; page: 'routines' };
/** What [추가] / [바꾸기] does, shown in full on the card. `current` (retrigger): the schedule the routine has now. */
export interface SuggestionDraft {
  name: string; prompt: string; schedule: RoutineSchedule; current?: RoutineSchedule;
  /** A cron `schedule` only: when it would next run (ISO time), worked out by the server each time the card is read. */
  nextRunAt?: string;
}
export interface Suggestion {
  id: string;
  /** The bot the card belongs to; null = every chat shows it (an app-wide connection). */
  sessionId: string | null;
  kind: SuggestionKind; title: string; reason: string;
  /** `reconnect` only: the page that fixes the connection. */
  target?: SuggestionTarget;
  /** `routine` / `retrigger` only. */
  draft?: SuggestionDraft;
  /** `retrigger`: the routine to change; `routine`: the routine [추가] created. */
  routineId?: string;
  /** `open`: the card only informs, and its button opens the page; absent: the connection is broken and the button reconnects. */
  action?: 'open';
  status: SuggestionStatus;
  /** Same problem, same card: a dismissed fingerprint is never offered again. */
  fingerprint: string;
  createdAt: string; resolvedAt: string | null;
}
export type InitiativeActor = 'user' | 'auto' | `bot:${string}`;
/**
 * One status change of a card, append-only. `from` is '' when the card was first offered. `sessionId` and `kind` are the
 * card's own (null once the card is gone with its bot).
 */
export interface InitiativeHistoryEntry {
  id: number; suggestionId: string; sessionId: string | null; kind: SuggestionKind | null; title: string; at: string;
  actor: InitiativeActor; from: SuggestionStatus | ''; to: SuggestionStatus; reason: string;
}
/** One check-in of the bot (the last 60 are kept). `slot`: the configured time a scheduled check-in belongs to; null for [지금 확인]. */
export interface InitiativeCheckin {
  id: number; at: string; slot: string | null; outcome: 'done' | 'failed' | 'skipped'; reason: string; added: number;
}
export interface InitiativeSettings { checkins: boolean; botId: string | null; times: [string, string] }
export const INITIATIVE_SCHEDULED_PER_DAY = 2, INITIATIVE_CHECKINS_PER_DAY = 4, INITIATIVE_PENDING_MAX = 3;

/** A schedule in plain words, for the card and the history. */
export function scheduleLabel(schedule: RoutineSchedule, ko: boolean): string {
  const every = (minutes: number) => minutes % 1440 === 0 ? (ko ? `${minutes / 1440}일마다` : `Every ${minutes / 1440} d`) : minutes % 60 === 0 ? (ko ? `${minutes / 60}시간마다` : `Every ${minutes / 60} h`) : (ko ? `${minutes}분마다` : `Every ${minutes} min`);
  switch (schedule.kind) {
    case 'cron': return `${ko ? '크론' : 'Cron'} ${schedule.expression} (${schedule.timezone})`;
    case 'interval': return every(schedule.minutes);
    case 'once': return `${ko ? '한 번' : 'Once'} ${schedule.at}`;
    case 'webhook': return ko ? '웹훅' : 'Webhook';
    case 'provider': return providerTriggerLabel(schedule);
    case 'watch': return `${ko ? '웹페이지' : 'Web page'} ${schedule.url} · ${every(schedule.minutes)}`;
  }
}
