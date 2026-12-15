import { useSyncExternalStore } from 'react';
import type { PageComment } from '../../shared/pages';

/** A comment waiting above a bot's composer: what is sent plus what the chip shows. */
export interface PageCommentDraft extends PageComment { id: string; pageTitle: string; label: string }

/**
 * Comments typed on a page wait as chips above the page's bot composer until the next message carries them. They are
 * kept per bot in memory: a page may be opened from the 서류함 while another bot is on screen.
 */
let drafts: Record<string, PageCommentDraft[]> = {};
const listeners = new Set<() => void>();
const set = (sessionId: string, next: PageCommentDraft[]) => {
  drafts = { ...drafts, [sessionId]: next };
  for (const listener of listeners) listener();
};
const none: PageCommentDraft[] = [];

export const addPageComment = (sessionId: string, draft: PageCommentDraft) => set(sessionId, [...(drafts[sessionId] ?? []), draft]);
export const editPageComment = (sessionId: string, id: string, text: string) => set(sessionId, (drafts[sessionId] ?? []).map(item => item.id === id ? { ...item, text } : item));
export const removePageComment = (sessionId: string, id: string) => set(sessionId, (drafts[sessionId] ?? []).filter(item => item.id !== id));
/** Drops the comments a sent (or failed and kept) message took along. */
export const takePageComments = (sessionId: string, ids: readonly string[]) => set(sessionId, (drafts[sessionId] ?? []).filter(item => !ids.includes(item.id)));
export const pageCommentCount = (sessionId: string) => drafts[sessionId]?.length ?? 0;

export function usePageComments(sessionId: string | null): PageCommentDraft[] {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => sessionId ? drafts[sessionId] ?? none : none);
}
