export interface SkillStep { action: string; detail: string }
export interface Skill {
  id: string; name: string; instructions: string; requirements: string; approvalBoundaries: string;
  enabled: boolean; sessionIds: string[] | null; steps: SkillStep[]; createdAt: string; updatedAt: string;
  /** Package/template that installed and manages this skill (e.g. `plugin:<id>`), or null for user-authored. */
  owner: string | null;
}
export type EventProvider = 'github' | 'linear' | 'slack';
export type RoutineSchedule =
  | { kind: 'cron'; expression: string; timezone: string }
  | { kind: 'interval'; minutes: number; timezone: string }
  | { kind: 'once'; at: string; timezone: string }
  | { kind: 'webhook'; timezone: string }
  /** Provider-connected trigger: a locally polled/socket event source. `source` is a repo/team/channel id ('' = all where supported). */
  | { kind: 'provider'; timezone: string; provider: EventProvider; connectionId: string; event: string; source: string };
export interface RoutineEventFilter {
  provider: 'generic' | 'slack' | 'github' | 'linear'; types: string[]; senders: string[];
  matches: { path: string; equals: string | number | boolean | null }[];
}
export interface Routine {
  id: string; name: string; sessionId: string; prompt: string; enabled: boolean;
  schedule: RoutineSchedule; eventFilter: RoutineEventFilter; nextRunAt: string | null;
  webhookEnabled: boolean; createdAt: string; updatedAt: string; owner: string | null;
}
export interface RoutineRun {
  id: string; routineId: string; sessionId: string; trigger: 'schedule' | 'manual' | 'webhook' | 'test' | 'event';
  status: 'awaiting_approval' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'tested';
  turnId: string | null; startedAt: string; completedAt: string | null; error: string | null;
}
export interface AutomationPreview { preview: string; requirements?: string; approvalBoundaries?: string; notice: string; run?: RoutineRun }

/** Normalized provider event delivered to routines. `payload` is what the bot sees (untrusted data), bounded to 64 KiB. */
export interface ProviderEvent {
  /** Stable dedupe key, unique per provider event revision. */
  key: string; provider: EventProvider; type: string; sender: string | null; source: string; occurredAt: string;
  payload: Record<string, unknown>;
}
export interface ProviderEventKind { id: string; label: string; source: 'required' | 'optional' | 'none'; description: string }
export const providerEvents: Record<EventProvider, ProviderEventKind[]> = {
  github: [
    { id: 'issues', label: 'Issue 생성·변경', source: 'required', description: 'type: issue.opened / issue.closed / issue.updated' },
    { id: 'pull_request', label: 'Pull request 생성·변경', source: 'required', description: 'type: pull_request.opened / closed / merged / updated' },
    { id: 'issue_comment', label: 'Issue·PR 댓글', source: 'required', description: 'type: issue_comment.created / issue_comment.edited' },
    { id: 'repo_events', label: '저장소 활동 피드 (push, release 등)', source: 'required', description: 'type: GitHub event type, e.g. PushEvent, ReleaseEvent' },
    { id: 'notifications', label: '내 GitHub 알림', source: 'none', description: 'type: notification.<reason>, e.g. notification.review_requested (classic token with notifications scope)' },
  ],
  linear: [
    { id: 'issue', label: 'Issue 생성·변경', source: 'required', description: 'type: issue.created / issue.updated' },
    { id: 'comment', label: 'Issue 댓글', source: 'required', description: 'type: comment.created / comment.updated' },
  ],
  slack: [
    { id: 'message', label: '채널 메시지', source: 'required', description: 'type: message (bot must be a channel member)' },
    { id: 'app_mention', label: '봇 멘션', source: 'optional', description: 'type: app_mention; blank channel = any channel' },
    { id: 'reaction_added', label: '이모지 반응 추가', source: 'optional', description: 'type: reaction_added; blank channel = any channel' },
  ],
};

export type ListenerState = 'listening' | 'idle' | 'error' | 'disconnected';
export interface ListenerGrant { id: string; name: string }
export interface ListenerConnection {
  id: string; provider: Exclude<EventProvider, 'slack'>; label: string; account: string | null; workspace: string | null;
  state: ListenerState; error: string | null; grants: ListenerGrant[]; grantsTruncated: boolean; scopes: string[] | null;
  /** Subscriptions (enabled routines) currently polled through this connection. */
  subscriptions: number; credentialSource: 'token' | 'gh-cli';
  lastCheckedAt: string | null; lastPolledAt: string | null; lastEventAt: string | null; createdAt: string; updatedAt: string;
}

export type SlackState = 'disconnected' | 'connecting' | 'connected' | 'missing_scopes' | 'wrong_workspace' | 'reinstall_needed' | 'error';
export interface SlackStatus {
  state: SlackState; configured: boolean; enabled: boolean; error: string | null;
  teamId: string | null; teamName: string | null; botUserId: string | null;
  /** Workspace of the incoming tokens when they do not match the bound workspace. */
  pendingTeam: { id: string; name: string } | null;
  scopes: string[]; missingScopes: string[]; missingOptionalScopes: string[];
  handlerSessionId: string | null; allowedUserIds: string[];
  /** Recent senders who were ignored because they are not allowed. */
  ignoredSenders: { userId: string; name: string | null; at: string }[];
  channels: ListenerGrant[]; threads: SlackThreadBinding[]; lastEventAt: string | null; updatedAt: string | null;
}
export interface SlackThreadBinding { channelId: string; threadTs: string; sessionId: string; createdAt: string; lastMessageAt: string }

