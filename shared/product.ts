import type { RoutineEventFilter, RoutineSchedule, SkillStep } from './automation.js';
import type { Session } from './types.js';

/** Grok-style avatar shapes; '' in a profile means "derive deterministically from the bot id". */
export const avatarShapes = ['blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star'] as const;
export type AvatarShape = typeof avatarShapes[number];
/** The eight shapes offered by the avatar editor. */
export const avatarPickerShapes = ['blob', 'pebble', 'squircle', 'tablet', 'wedge', 'hex', 'cloud', 'teardrop'] as const satisfies readonly AvatarShape[];
export const avatarColors = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'] as const;
export type AvatarColor = typeof avatarColors[number];
export interface BotProfile {
  sessionId: string; label: string; avatar: string; color: string; avatarShape: AvatarShape | ''; avatarColor: AvatarColor | ''; sectionId: string | null;
  pinned: boolean; hidden: boolean; notifications: boolean; lastReadEvent: number; unreadCount: number;
  /** Manual order inside its roster group (drag and drop); null = not placed yet, shown first by recent activity. */
  position: number | null;
  /** The bot mail requests go to: fixed above every other bot, not dragged, hidden or pinned like them. */
  inbox: boolean;
}
/** Latest user/assistant message, clipped for the roster row. */
/** `incoming`: a turn the user did not type (routine, mail, another bot); shown without the "You:" prefix. */
export interface BotPreview { text: string; role: 'user' | 'incoming' | 'assistant'; at: string }
export interface ProductBot extends Session { profile: BotProfile; preview?: BotPreview }
export interface BotSection { id: string; name: string; position: number }
export interface MemoryFact {
  id: string; sessionId: string | null; kind: 'fact' | 'instruction'; tier: 'profile' | 'log'; text: string;
  source: string; createdAt: string; updatedAt: string;
}
export interface MemoryImport {
  id: string; sessionId: string; sourceLabel: string; scope: 'bot' | 'global'; tier: 'auto' | MemoryFact['tier'];
  turnId: string | null; state: 'pending' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  createdAt: string; savedCount: number;
}
export interface MessageAnnotation { eventId: number; replyTo: number | null; reactions: string[]; read: boolean }
export interface SearchResult { sessionId: string; eventId?: number; kind: 'message' | 'link' | 'file'; text: string; path?: string; url?: string; at?: string }
export interface BotGroup { id: string; name: string; members: string[]; createdAt: string }
export interface GroupAttachment { sessionId: string; path: string }
export interface GroupMessage {
  id: number; groupId: string; sender: string; text: string; recipients: string[]; attachments: GroupAttachment[];
  parentId: number | null; turnId: string | null; at: string; status: 'sent' | 'completed' | 'failed';
}
/** A recipient bot still working on a group request; its answer replaces `placeholderId` (a reply to `parentId`). */
export interface GroupPendingReply {
  sessionId: string; sourceSessionId: string | null; turnId: string | null; parentId: number | null;
  placeholderId: number | null; state: 'dispatching' | 'queued' | 'running'; since: string;
}
/** Built-in tool feature groups a bot may use. `core` is always on; MCP connectors are switched per connector instead. */
export const toolGroupIds = ['core', 'documents', 'browser', 'mac_apps', 'host', 'google', 'dooray', 'mail', 'naver_booking', 'daangn', 'payments', 'logins', 'onepassword', 'agent_history'] as const;
export type ToolGroupId = typeof toolGroupIds[number];
export interface ToolGroupInfo { id: ToolGroupId; label: string; description: string; toggleable: boolean; enabled: boolean; toolCount: number }

const MiB = 1024 * 1024;
export const referenceLimits = { fileBytes: 25 * MiB, files: 200, totalBytes: 1024 * MiB, readBytes: 64 * 1024, imageBytes: 4 * MiB } as const;
export interface ReferenceFile { name: string; size: number; modifiedAt: string }
export interface ReferenceLibrary { files: ReferenceFile[]; totalBytes: number; limits: typeof referenceLimits }

export const templateCategories = ['productivity', 'research', 'development', 'writing', 'learning', 'other'] as const;
export type TemplateCategory = typeof templateCategories[number];
/** Template recipe bounds. Memories match the 200-entry visible memory store; template files travel as one JSON file. */
export const templateLimits = {
  memories: 200, skills: 50, routines: 50, connectors: 20, references: 200,
  referenceBytes: 48 * MiB, fileBytes: 64 * MiB, description: 2000, gettingStarted: 8000, revisions: 100, templates: 500,
} as const;
export interface TemplateSkill { name: string; instructions: string; requirements?: string; approvalBoundaries?: string; steps?: SkillStep[] }
export interface TemplateRoutine { name: string; prompt: string; schedule: RoutineSchedule; eventFilter?: Partial<RoutineEventFilter> }
export interface TemplateMemory { kind: MemoryFact['kind']; tier?: MemoryFact['tier']; text: string }
/** Portable recipe. Never contains credentials, conversation history, working files or global memories. */
export interface BotTemplateRecipe {
  format: 'my-bot-template'; version: 2; title: string; description: string; category: TemplateCategory;
  provider: 'claude' | 'codex'; model?: string;
  profile: Pick<BotProfile, 'label' | 'avatar' | 'color'> & Partial<Pick<BotProfile, 'avatarShape' | 'avatarColor'>>;
  memories: TemplateMemory[]; skills: TemplateSkill[]; routines: TemplateRoutine[];
  /** Connector catalog IDs the user must connect; never account data. */
  connectors: { id: string; reason?: string }[];
  gettingStarted?: { prompt: string };
  /** Base64 reference library files; only present when explicitly chosen. */
  references: { name: string; data: string }[];
}
export interface TemplateRevisionInfo { revision: number; createdAt: string; note: string; referenceCount: number; referenceBytes: number }
export interface TemplateSummary {
  id: string; origin: 'bundled' | 'saved' | 'imported'; title: string; description: string; category: TemplateCategory;
  provider: BotTemplateRecipe['provider']; model?: string; profile: BotTemplateRecipe['profile'];
  currentRevision: number; revisions: TemplateRevisionInfo[]; sourceSessionId: string | null;
  counts: { memories: number; skills: number; routines: number; connectors: number; references: number };
  createdAt: string; updatedAt: string;
}
/** Exactly what creating a bot from a template revision installs. */
export interface TemplatePreview {
  templateId: string | null; revision: number | null; title: string; description: string; category: TemplateCategory;
  provider: BotTemplateRecipe['provider']; model?: string; profile: BotTemplateRecipe['profile'];
  memories: TemplateMemory[]; memoryCapacity: { globalEntries: number; limit: number; fits: boolean };
  skills: { name: string; installName: string; instructions: string; requirements: string; approvalBoundaries: string; steps: number }[];
  routines: { name: string; prompt: string; schedule: string; needsSetup: string | null }[];
  connectors: { id: string; name: string | null; reason?: string }[];
  references: { name: string; size: number }[];
  gettingStarted?: { prompt: string };
  warnings: string[];
}
export interface TemplateInstall {
  sessionId: string; templateId: string | null; revision: number | null; title: string; createdAt: string; turnId: string | null;
  state: 'installed' | 'setup-queued' | 'setup-running' | 'setup-completed' | 'setup-failed' | 'setup-cancelled';
}
export interface StagedTemplateImport { id: string; sourceName: string; receivedAt: string; preview: TemplatePreview }
/** Draft for saving a bot as a template: everything that can be captured, before the user chooses. */
export interface TemplateDraft { recipe: Omit<BotTemplateRecipe, 'references'>; references: ReferenceFile[]; warnings: string[] }
