/** A button on a page: runs one of the page's bot's routines (after a confirm in the app). */
export interface PageAction { id: string; label: string; routineId: string }

/**
 * A 맞춤 화면: a bot-made `*.visual.html` result that stays in the 서류함 and is updated in place (the old copy goes to
 * `.이전 판/`). `file` is looked up on every read by (task, owner, requested name), so a cabinet move or a `(2)` suffix
 * never breaks the page; it is null when the file is no longer registered.
 */
export interface Page {
  id: string;
  /** The bot that made it; null once that bot was deleted (the page and its file stay, its buttons are off). */
  sessionId: string | null;
  owner: string;
  /** The bot's name (kept after the bot is deleted). */
  ownerTitle: string;
  title: string;
  taskId: string;
  requestedName: string;
  version: number;
  actions: PageAction[];
  /** The request the turn that first saved it was working on (shown as 관련 요청). */
  requestTaskId: string | null;
  requestTitle: string | null;
  /** 'bot' or `routine:<id>`: who saved the current version. */
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  file: { fileId: string; path: string; state: string } | null;
}

export const PAGE_LIMIT_BYTES = 2 * 1024 * 1024;
export const PAGE_ACTIONS_MAX = 8;
