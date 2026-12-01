/** An error message of a chat that was sent to the app's GitHub repository. */
export interface IssueReport {
  /** The error event in the chat. */
  eventId: number;
  sessionId: string;
  /** Issue number in the repository. */
  number: number;
  /** The new issue, or the comment added to an open issue of the same error. */
  url: string;
  /** True when an open issue of the same error existed and this report became a comment on it. */
  duplicate: boolean;
  createdAt: string;
}
/** What would be posted, shown for editing before anything leaves this PC. */
export interface IssueDraft {
  /** `owner/repo` the issue goes to. */
  repo: string;
  title: string;
  body: string;
  /** An open issue about the same error: the report is added to it as a comment. */
  existing?: { number: number; url: string };
}
export const issueLimits = { titleChars: 200, bodyChars: 12000 } as const;
