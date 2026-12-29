export interface SkillStep { action: string; detail: string }
export interface Skill {
  id: string; name: string; instructions: string; requirements: string; approvalBoundaries: string;
  enabled: boolean; sessionIds: string[] | null; steps: SkillStep[]; createdAt: string; updatedAt: string;
  /** Package/template that installed and manages this skill (e.g. `plugin:<id>`), or null for user-authored. */
  owner: string | null;
}
/** `gmail`/`dooray`/`imap`: new mail in a connected mailbox (event `mail`); one mail goes to one routine or to the 받은 요청 bot (server/mail-owners.ts). */
export type EventProvider = 'github' | 'gmail' | 'dooray' | 'imap';
export type RoutineSchedule =
  | { kind: 'cron'; expression: string; timezone: string }
  | { kind: 'interval'; minutes: number; timezone: string }
  | { kind: 'once'; at: string; timezone: string }
  | { kind: 'webhook'; timezone: string }
  /** Provider-connected trigger: a locally polled event source. `source` is a repository ('' = all where supported). */
  | { kind: 'provider'; timezone: string; provider: EventProvider; connectionId: string; event: string; source: string }
  /** A web page checked in the bot's browser every `minutes`: `items` = new entries of a repeated element, `value` = the text of one element (server/watch.ts). */
  | { kind: 'watch'; timezone: string; url: string; selector: string; mode: 'items' | 'value'; minutes: number };
export const WATCH_MIN_MINUTES = 15, WATCH_MAX_MINUTES = 1440, WATCH_MAX_ROUTINES = 5;
export interface RoutineEventFilter {
  provider: 'generic' | 'github'; types: string[];
  /** Exact senders, or `*@domain` for anyone at that domain (case-insensitive). */
  senders: string[];
  matches: { path: string; equals: string | number | boolean | null }[];
  /** Any of these words anywhere in the event (case-insensitive); empty = no keyword condition. */
  keywords: string[];
  /** `exclude`: skip events marked `automated` (newsletters, notification mail). */
  automated: 'include' | 'exclude';
  /** Plain-language condition (≤500 chars) a model checks before an event run; '' = none. Event and webhook routines only. */
  description: string;
}
export interface Routine {
  id: string; name: string; sessionId: string; prompt: string; enabled: boolean;
  schedule: RoutineSchedule; eventFilter: RoutineEventFilter; nextRunAt: string | null;
  webhookEnabled: boolean; createdAt: string; updatedAt: string; owner: string | null;
  /** When the routine was last turned on (null while paused): events from before it are not run. */
  enabledAt: string | null;
}
export interface RoutineRun {
  id: string; routineId: string; sessionId: string; trigger: 'schedule' | 'manual' | 'webhook' | 'test' | 'event';
  /** `waiting_network`: offline or just woke up, waiting for the AI server before dispatch. `deferred`: still offline when the wait ran out, so this occurrence was put off (not a failure). */
  status: 'awaiting_approval' | 'waiting_network' | 'waiting_queue' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'deferred' | 'tested';
  turnId: string | null; startedAt: string; completedAt: string | null; error: string | null;
}
export interface AutomationPreview { preview: string; requirements?: string; approvalBoundaries?: string; notice: string; run?: RoutineRun }

/** Normalized provider event delivered to routines. `payload` is what the bot sees (untrusted data), bounded to 64 KiB. */
export interface ProviderEvent {
  /** Stable dedupe key, unique per provider event revision. */
  key: string; provider: EventProvider | 'watch'; type: string; sender: string | null; source: string; occurredAt: string;
  /** The one line shown in the routine's event log; default: type and the payload's title or subject. */
  summary?: string;
  payload: Record<string, unknown>;
}
/**
 * What happened to one incoming event of a routine (last 100 per routine). `run`: a run was started (`runId`);
 * `filtered`: its filters or condition said no; `before_enable`: it happened before the routine was turned on;
 * `limit`/`dropped`/`judge_failed`/`rejected`: not run, and the user is told (at most once an hour per routine);
 * `stopped`: the routine was paused before its turn came; `failed`: a web page check of a 웹페이지 변화 routine failed (no event).
 */
export type RoutineEventOutcome = 'queued' | 'run' | 'filtered' | 'before_enable' | 'limit' | 'dropped' | 'judge_failed' | 'rejected' | 'stopped' | 'failed';
export interface RoutineEventLogEntry { id: number; routineId: string; at: string; summary: string; outcome: RoutineEventOutcome; reason: string | null; runId: string | null }
/** A native notification about events a routine did not run, newest last. */
export interface RoutineEventNotice { id: number; routineId: string; sessionId: string; bot: string; at: string; text: string }
export interface ProviderEventKind { id: string; label: string; source: 'required' | 'optional' | 'none'; description: string }
export const providerName: Record<EventProvider, string> = { github: 'GitHub', gmail: 'Gmail', dooray: '두레이', imap: '기타 메일' };
/** "Gmail · 새 메일", "GitHub · Issue 생성·변경 · owner/repo": a provider trigger as the user picked it. */
export const providerTriggerLabel = (schedule: { provider: EventProvider; event: string; source: string }): string => `${providerName[schedule.provider]} · ${providerEvents[schedule.provider].find(item => item.id === schedule.event)?.label ?? schedule.event}${schedule.source ? ` · ${schedule.source}` : ''}`;
export const providerEvents: Record<EventProvider, ProviderEventKind[]> = {
  github: [
    { id: 'issues', label: 'Issue 생성·변경', source: 'required', description: 'type: issue.opened / issue.closed / issue.updated' },
    { id: 'pull_request', label: 'Pull request 생성·변경', source: 'required', description: 'type: pull_request.opened / closed / merged / updated' },
    { id: 'issue_comment', label: 'Issue·PR 댓글', source: 'required', description: 'type: issue_comment.created / issue_comment.edited' },
    { id: 'repo_events', label: '저장소 활동 피드 (push, release 등)', source: 'required', description: 'type: GitHub event type, e.g. PushEvent, ReleaseEvent' },
    { id: 'notifications', label: '내 GitHub 알림', source: 'none', description: 'type: notification.<reason>, e.g. notification.review_requested (classic token with notifications scope)' },
  ],
  gmail: [{ id: 'mail', label: '새 메일', source: 'none', description: 'type: mail; sender: the From address' }],
  dooray: [{ id: 'mail', label: '새 메일', source: 'none', description: 'type: mail; sender: the From address' }],
  imap: [{ id: 'mail', label: '새 메일', source: 'none', description: 'type: mail; sender: the From address' }],
};

export type ListenerState = 'listening' | 'idle' | 'error' | 'disconnected';
export interface ListenerGrant { id: string; name: string }
export interface ListenerConnection {
  id: string; provider: EventProvider; label: string; account: string | null; workspace: string | null;
  state: ListenerState; error: string | null; grants: ListenerGrant[]; grantsTruncated: boolean; scopes: string[] | null;
  /** Subscriptions (enabled routines) currently polled through this connection. */
  /** `plugin`: the GitHub login of Connections → GitHub (linked automatically); `token`/`gh-cli`: a credential added here. */
  subscriptions: number; credentialSource: 'plugin' | 'token' | 'gh-cli';
  lastCheckedAt: string | null; lastPolledAt: string | null; lastEventAt: string | null; createdAt: string; updatedAt: string;
}
