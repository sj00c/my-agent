/** A button on a page: runs one of the page's bot's routines (after a confirm in the app). */
export interface PageAction { id: string; label: string; routineId: string }
/** A button as the app shows it: the routine's current name, or null when that routine is gone. */
export interface PageButton extends PageAction { routineName: string | null }

/** What a page posts to press a button: `parent.postMessage({ type: PAGE_ACTION_MESSAGE, actionId }, '*')`. */
export const PAGE_ACTION_MESSAGE = 'mybot-page-action';
export const ROUTINE_MISSING = '이 버튼의 루틴이 없습니다.';

/** Comment mode: the app turns it on in the frame, the frame answers with the part the user picked. */
export const PAGE_COMMENT_MODE_MESSAGE = 'mybot-page-comment-mode';
export const PAGE_PART_MESSAGE = 'mybot-page-part';
export const PAGE_EXCERPT_MAX = 300;
export const PAGE_COMMENTS_MAX = 10;
export const PAGE_COMMENT_TEXT_MAX = 1000;
export const FORGED_PART = '화면에 없는 부분에 단 의견입니다. 화면을 다시 열고 다시 달아 주세요.';
/** A comment on one part of a page, typed in the app (never by the page); the server re-reads the label and checks the excerpt. */
export interface PageComment { pageId: string; partId: string; excerpt: string; text: string }
/** A comment's text as it goes into the block: one line, so it cannot break the block's layout. */
export const pageCommentText = (text: string): string => text.replace(/\s+/g, ' ').trim();
/** Every comment block starts with this, so a message with comments is recognised after a lost response. */
export const PAGE_COMMENTS_LEAD = "맞춤 화면 '";
/** The message a bot receives: the user's text, then the comment blocks. */
export const withPageComments = (text: string, blocks: string): string => text.trim() ? `${text.trim()}\n\n${blocks}` : blocks;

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
  actions: PageButton[];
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
/** Button presses one page may make per minute (the server answers 429 after that). */
export const PAGE_PRESSES_PER_MINUTE = 10;
/** Part checks (comment picks) one page may ask for per minute. */
export const PAGE_LOOKUPS_PER_MINUTE = 30;
