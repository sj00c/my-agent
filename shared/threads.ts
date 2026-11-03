/** A thread is a separate session whose first turn received bounded context ending at `rootEventId` of its parent. */
export interface ThreadBranch {
  id: string;
  parentSessionId: string;
  rootEventId: number;
  branchSessionId: string;
  rootPreview: string;
  contextMessages: number;
  createdAt: string;
}
export const threadLimits = {
  /** Ancestor messages (ending at the root message) copied into the branch's first turn. */
  contextMessages: 20,
  /** Per-message cap inside the copied context. */
  messageChars: 4000,
  /** Total copied message text; older messages are dropped first, the root is always kept. */
  contextChars: 16000,
  rootPreviewChars: 280,
  perParent: 100,
} as const;
