import type { Express, RequestHandler, Request, Response, NextFunction } from 'express';
import type { Store } from './store.js';
import type { EventPayload, SessionEvent } from '../shared/types.js';
import type { ReceivedMail } from '../shared/mail-owners.js';

export interface ToolContext {
  sessionId: string;
  turnId: string;
  signal: AbortSignal;
}
export interface ToolResult {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
  isError?: boolean;
}
export interface LocalTool {
  name: string;
  /** Human-readable name for approval cards when `name` is an opaque ID (e.g. "GitHub · create_issue"). */
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: 'read' | 'write' | 'external' | 'host';
  available?(sessionId: string): boolean;
  probing?(): boolean;
  /** Fields the human may edit on the approval card before execution (email/calendar-like inputs). */
  draft?: ToolDraft;
  /**
   * Input keys holding workspace file paths that leave the workspace (mail attachments). The tool bridge checks each file's
   * provenance before approval and again before execute, and shows `attachmentSources` on the approval card.
   */
  sends?: string[];
  /** Sends mail to people (not a draft). Not part of a turn started by a received message, whose reply ends as a draft (mail-turn.ts). */
  sendsMail?: true;
  /**
   * Its effects stay in this bot's workspace, the 서류함 or a mailbox draft: nothing is sent, published or deleted outside
   * (workspace file, sandboxed shell, deliverable, draft). Allowed without a per-call approval in every turn. An explicit
   * opt-in: every other write tool keeps asking, because it changes or deletes something outside or steers later turns.
   */
  localWrite?: true;
  /** Reads the workspace files its input names. In a turn started by a received message a call counts as opening those received files (mail-turn.ts). */
  opensFiles?: true;
  /** Writes the result file of a request. In a turn started by a received message it waits until every received file was opened (mail-turn.ts). */
  writesDeliverable?: true;
  /**
   * Validates and resolves the raw input before review. The approval card shows, and execute() receives, exactly the
   * returned input; `risk` overrides the declared risk for this call. execute() must still validate its input.
   */
  prepare?(input: Record<string, unknown>, context: ToolContext): Promise<PreparedCall> | PreparedCall;
  execute(input: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}
/** A tool as a bot's tool list carries it (the tool bridge serves exactly this). */
export const listedTool = (tool: LocalTool) => ({
  name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
  annotations: { readOnlyHint: tool.risk === 'read', destructiveHint: tool.risk !== 'read', openWorldHint: tool.risk === 'external' || tool.risk === 'host' },
});
export interface PreparedCall {
  input: Record<string, unknown>;
  risk?: LocalTool['risk'];
  /** Only an explicit human decision approves this call: remembered allow rules, read auto-allow and automatic review are skipped. */
  requireHuman?: boolean;
  /** A host command the bot's host-command setting runs without asking: inside the sandbox ('sandbox') or read-protect with credentials unreadable ('full'); deleting commands and ask mode are human-only instead. */
  hostAutonomous?: 'sandbox' | 'full';
}
export interface DraftField {
  key: string;
  label: string;
  kind: 'text' | 'textarea' | 'list';
}
export interface ToolDraft { fields: DraftField[] }
/** How a review ended: 'expired' (10 minutes unanswered) and 'cancelled' (the call was aborted) are not a denial by the user. */
export interface ReviewResult {
  status: 'allowed' | 'denied' | 'expired' | 'cancelled';
  /** The exact input the human approved (possibly edited). Execute ONLY this value. */
  input: Record<string, unknown>;
}
export interface SubmitOptions {
  /** null keeps an unknown slash command literal even if installed while queued. */
  skill?: { id: string; updatedAt: string } | null;
  /** 'mail' is an untrusted external message: treated like an autonomous source, never as the user. */
  source?: 'user' | 'routine' | 'handoff' | 'group' | 'mail';
  replyTo?: number;
  sourceSessionId?: string;
  groupId?: string;
  routineRunId?: string;
  memoryImportId?: string;
  modelInstructions?: string;
  /** Short title shown in the chat instead of the prompt text. */
  label?: string;
  /** Routine runs: a reply of exactly QUIET_REPLY ends the turn quietly (hidden in the chat, no notification). */
  quietable?: boolean;
  /** The prompt carries data from outside (a routine's event or webhook payload): its text is no trusted URL source, and outbound calls always need a human decision. */
  untrustedInput?: boolean;
  /** A routine or redelivery bound to an existing mail request when queued (server/mail-owners.ts). */
  receivedMail?: ReceivedMail;
  /** A received mail handed to the 받은 요청 bot (`source: 'mail'`): its mail key, so a crash between submitting and recording the turn can find the turn again (`recoverPendingMailTurns`). */
  mailKey?: string;
  /** Manual Dooray handovers may precede a mail ownership record. */
  doorayMemberId?: string;
  mode?: 'queue' | 'interrupt';
  handoffDepth?: number;
}
export interface ApprovalInput {
  sessionId: string;
  turnId: string;
  tool: string;
  input: Record<string, unknown>;
  risk: LocalTool['risk'];
  signal?: AbortSignal;
  /** Declared editable fields; only honoured by review(). Common fields are detected heuristically when absent. */
  draft?: ToolDraft;
  /** See PreparedCall.requireHuman. */
  requireHuman?: boolean;
  /** The call may run without asking: a write tool that opted in (LocalTool.localWrite), never external/host/sendsMail/requireHuman. */
  localWrite?: boolean;
  /** See PreparedCall.hostAutonomous. The bridge drops it for human-only calls and received-mail turns. */
  hostAutonomous?: 'sandbox' | 'full';
}
export interface FeatureContext {
  app: Express;
  store: Store;
  tools: Map<string, LocalTool>;
  publish(sessionId: string, turnId: string, payload: EventPayload): SessionEvent;
  promptTransforms: Set<(sessionId: string, text: string, turnId?: string, original?: string) => string | Promise<string>>;
  onEvent(listener: (sessionId: string, event: SessionEvent) => void): () => void;
  changed(topic: string, sessionId?: string): void;
  submission(turnId: string): SubmitOptions | undefined;
  beforeDeleteSession: Set<(sessionId: string) => void | Promise<void>>;
  deletingSessions: Set<string>;
  isReady(): boolean;
  isBusy(sessionId: string): boolean;
  submit(sessionId: string, text: string, options?: SubmitOptions): Promise<{ turnId: string; queued: boolean }>;
  /** Approval without editing: the caller executes its original input. */
  approve(input: ApprovalInput): Promise<boolean>;
  /** Approval with editable draft fields: the caller executes the returned input, never the original. */
  review(input: ApprovalInput): Promise<ReviewResult>;
}
export interface FeatureService { close(): Promise<void> | void }
export const route = (handler: (req: Request, res: Response, next: NextFunction) => unknown): RequestHandler =>
  (req, res, next) => { Promise.resolve().then(() => handler(req, res, next)).catch(next); };
export class FeatureError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export function requireSession(context: FeatureContext, id: string): void {
  if (context.deletingSessions.has(id)) throw new FeatureError(409, '삭제 중인 대화는 변경할 수 없습니다.');
  if (!context.store.get(id)) throw new FeatureError(404, '대화를 찾을 수 없습니다.');
}
