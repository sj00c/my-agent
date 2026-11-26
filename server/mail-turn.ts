import type { FeatureContext, LocalTool } from './feature-context.js';

/**
 * A turn started by a delivered message (Dooray mail or messenger alert, Gmail, IMAP: `source: 'mail'`) acts on an
 * untrusted outsider's request. Whatever the approval settings — even "모든 작업 허용" — such a turn never sends mail:
 * replies only go to the drafts folder for a human to send. It also cannot start work that would run outside the turn
 * (a handoff to another bot, a routine) or touch this computer (host tools), so the limit cannot be stepped around.
 */
const BLOCKED = new Set(['send_to_bot', 'routines_create', 'routines_update', 'routines_run', 'routines_resume', 'skills_save']);
/** Mail web apps the bot browser may read during a mail turn but not type or click in (their compose/send buttons). */
const MAIL_WEB = /(^|\.)(dooray\.com|gov-dooray\.com|dooray\.co\.kr)$|^mail\.google\.com$|^mail\.naver\.com$/;

export const MAIL_TURN_REFUSAL = 'This turn was started by a received message, so this action is not available: mail is never sent from such a turn — save the reply as a draft (dooray_mail_draft / gmail_draft) for your user to review and send — and handoffs, routines and this computer\'s apps are off. No operation was performed. Tell your user what is ready instead.';

export const isMailTurn = (context: FeatureContext, turnId: string): boolean => context.submission(turnId)?.source === 'mail';

export const mailTurnBlocks = (tool: LocalTool): boolean => tool.sendsMail === true || tool.drivesBrowser === true || tool.risk === 'host' || BLOCKED.has(tool.name);

/**
 * Plugin (MCP) tools only carry a name: one that sends, replies or forwards counts as sending mail, and a browser plugin's
 * input actions count as driving a browser — that browser may be the user's own, signed in to Dooray or Gmail.
 */
export function mailTurnFlags(name: string): Pick<LocalTool, 'sendsMail' | 'drivesBrowser'> {
  if (/send|reply|forward/i.test(name)) return { sendsMail: true };
  if (/^browser_(click|fill|type|press|key|select|drag|upload|handoff)/i.test(name)) return { drivesBrowser: true };
  return {};
}

export function isMailWebPage(url: string): boolean {
  try { return MAIL_WEB.test(new URL(url).hostname.toLowerCase()); } catch { return false; }
}
