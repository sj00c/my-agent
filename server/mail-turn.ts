import type { FeatureContext, LocalTool } from './feature-context.js';

/**
 * Work that starts from a received message (Dooray mail or messenger alert, Gmail, IMAP: `source: 'mail'`) ends at a reply
 * saved in the drafts folder; a person checks and sends it. Such a turn therefore has no tool that sends mail.
 */
export const MAIL_TURN_REFUSAL = 'This turn was started by a received message: its reply ends as a draft (dooray_mail_draft / gmail_draft) that your user checks and sends, so sending mail is not part of it. No mail was sent.';

export const isMailTurn = (context: FeatureContext, turnId: string): boolean => context.submission(turnId)?.source === 'mail';

export const mailTurnBlocks = (tool: LocalTool): boolean => tool.sendsMail === true;

/** Plugin (MCP) tools only carry a name: one that sends, replies or forwards counts as sending mail. */
export function mailTurnFlags(name: string): Pick<LocalTool, 'sendsMail'> {
  return /send|reply|forward/i.test(name) ? { sendsMail: true } : {};
}
