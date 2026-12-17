import { reservedDocuments } from './connectors.js';
/** The human filing cabinet (서류함): one folder per request under Documents/My-bot, written only by the app. */

export type CabinetTaskKind = 'mail' | 'gmail' | 'imap' | 'message' | 'chat' | 'legacy';
export type CabinetStatus = 'received' | 'in_progress' | 'delivered' | 'done';
/**
 * `received`: an original that came in (mail attachment, download, upload). `deliverable`: a result written by an
 * input-checked writer (office_fill, hwp_report, kordoc patch_document, deliver). `previous`: a replaced version.
 * `legacy`: filed by the storage migration with unknown provenance. Only `received` and `deliverable` are sendable.
 */
export type CabinetRole = 'received' | 'deliverable' | 'previous' | 'legacy';
/** `evicted`: iCloud keeps only a placeholder (downloaded on use). `changed`: the bytes no longer match the registry. */
export type FileState = 'ok' | 'evicted' | 'missing' | 'changed' | 'conflict';

export interface CabinetFile {
  id: string;
  taskId: string;
  owner: string;
  role: CabinetRole;
  name: string;
  /** Path relative to the cabinet root, or null when only the bytes were registered (no cabinet copy). */
  path: string | null;
  /** Workspace-relative copy the bot can read (`in/<leaf>/<name>`), when one exists. */
  workspacePath: string | null;
  sha256: string;
  size: number;
  tool: string;
  source: string;
  turnId: string | null;
  state: FileState;
  createdAt: string;
  /** Set only on the object saveDeliverable returns (never stored): where the copy in the bot's first connected folder landed. */
  workFolderPath?: string;
  /** Set only on the object saveDeliverable returns (never stored): why that copy failed; the 서류함 save itself succeeded. */
  workFolderError?: string;
}

export interface CabinetTask {
  id: string;
  owner: string;
  ownerTitle: string | null;
  kind: CabinetTaskKind;
  key: string;
  title: string;
  /** Path relative to the cabinet root: `YYYY-MM/MM-DD <제목>`, `output/YYYY-MM-DD`, or `이전 작업/<봇>`. */
  folder: string;
  status: CabinetStatus;
  deadline: string | null;
  summary: string | null;
  proposed: string[];
  confirm: string[];
  replyDraft: string | null;
  goalId: string | null;
  dated: string;
  createdAt: string;
  updatedAt: string;
}

/** Who changed a request: the user, the automatic cleanup, or a bot (`bot:<session id>`). */
export type CabinetActor = 'user' | 'auto' | `bot:${string}` | `routine:${string}`;
/** One recorded step of a request: its creation, a status change, an automatic merge into an earlier duplicate, its results moved to `output/`, or its mail handed from a routine to the 받은 요청 bot. */
export interface CabinetHistoryEntry {
  at: string;
  actor: CabinetActor;
  /** `나` for the user, `자동 정리` for the cleanup, `루틴` for a routine (named in the reason), the bot's title for a bot. */
  actorName: string;
  action: 'created' | 'status' | 'merged' | 'moved' | 'handed';
  from: CabinetStatus | null;
  to: CabinetStatus | null;
  reason: string;
}
/** A cleanup run (or a quiet mail turn) that closed requests by itself; the user is told about each one. */
export interface CabinetSweep { at: string; closed: { taskId: string; title: string; ownerTitle: string; reason: string }[] }

/** `history` is oldest first. */
export interface CabinetTaskDetail { task: CabinetTask; files: CabinetFile[]; history: CabinetHistoryEntry[] }

/** Subfolder of every request folder for the files it came with. */
export const RECEIVED_DIR = '받은 파일';
/** Beside a result: the versions it replaced. */
export const PREVIOUS_DIR = '.이전 판';
/** Top-level cabinet folder of every result, chat or request: `output/YYYY-MM-DD/`. */
export const OUTPUT_DIR = 'output';
export const LEGACY_DIR = '이전 작업';
/** Prefix of a bot-facing reference to one of its own deliverables (`deliverable:<fileId>`). */
export const DELIVERABLE_REF = 'deliverable:';

const koreanExtensions = new Set<string>(reservedDocuments.extensions);
/** A Korean (Hancom) document name by extension; the one list that Hancom open, send and deliver rules share. */
export const isKoreanDocumentName = (name: string): boolean => koreanExtensions.has(name.slice(name.lastIndexOf('.') + 1).toLowerCase()) && name.includes('.');

const textPreview = new Set(['txt', 'md', 'csv', 'json']);
const binaryPreview: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf' };
/** How the 서류함 previews a file: text, or bytes with this content type; null when the server never parses it. */
export function previewType(name: string): { kind: 'text' } | { kind: 'binary'; contentType: string } | null {
  if (isKoreanDocumentName(name) || !name.includes('.')) return null;
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (textPreview.has(ext)) return { kind: 'text' };
  return binaryPreview[ext] ? { kind: 'binary', contentType: binaryPreview[ext] } : null;
}

/** `open-output` opens the cabinet's `output/` folder (every result) and takes no id; the others need exactly one fileId or taskId. */
export type CabinetOpenAction = 'open-hancom' | 'reveal' | 'open-folder' | 'open-output';
export interface CabinetOpenRequest { fileId?: string; taskId?: string; action: CabinetOpenAction }

const weekdays = ['일', '월', '화', '수', '목', '금', '토'];
/** `YYYY-MM-DD` of an ISO instant in the user's time zone (the day a request folder is named after). */
export function formatDay(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** `YYYY-MM-DD` of `date` in the user's time zone: the day folder chat results are filed under (`output/<day>`). */
export const outputDay = (date: Date, timeZone: string): string => formatDay(date.toISOString(), timeZone);

/** `11월 12일(목) 18:00` in the given zone (time omitted at midnight). */
export function formatDeadline(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(date).map(part => [part.type, part.value]));
  const weekday = weekdays[['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday)] ?? '';
  const time = parts.hour === '00' && parts.minute === '00' ? '' : ` ${parts.hour}:${parts.minute}`;
  return `${parts.month}월 ${parts.day}일(${weekday})${time}`;
}
