import { readFile, writeFile } from 'node:fs/promises';
import type { ClaudeChatsStatus } from '../shared/desktop.js';

/**
 * The claude.ai import itself, without Electron: it reads chats and projects through an injected `fetch` (the app's claude.ai session),
 * hands them to `importBatch`, keeps the cursor in `stateFile`, and runs on its own timer. `claude-chats.ts` adds the login window.
 */
const BASE = 'https://claude.ai';
export const SYNC_EVERY_MS = 30 * 60 * 1000;
const BATCH = 20;

interface Saved { syncedAt?: string; since?: string }
type Json = Record<string, unknown>;

export interface ClaudeChatsSyncOptions {
  stateFile: string;
  /** Fetches with the signed-in claude.ai session. */
  fetch(url: string, init: { headers: Record<string, string> }): Promise<Response>;
  /** Whether the user has the 'Claude 채팅' history source on. */
  enabled(): Promise<boolean>;
  /** POSTs one JSON array to the server's claude.ai import (which also turns the source on) and returns how many sessions it indexed. */
  importBatch(body: Buffer): Promise<number>;
  /** Called whenever the status changes, so open windows can redraw. */
  changed(status: ClaudeChatsStatus): void;
}

class LoggedOut extends Error {}

export function claudeChatsSync(options: ClaudeChatsSyncOptions) {
  let status: ClaudeChatsStatus = { loggedIn: false, syncing: false };
  let running: Promise<ClaudeChatsStatus> | undefined;
  let timer: NodeJS.Timeout | undefined;

  const set = (next: Partial<ClaudeChatsStatus>) => { status = { ...status, ...next }; options.changed(status); };
  const saved = async (): Promise<Saved> => JSON.parse(await readFile(options.stateFile, 'utf8').catch(() => '{}')) as Saved;

  async function api<T>(route: string): Promise<T> {
    const response = await options.fetch(`${BASE}/api${route}`, { headers: { Accept: 'application/json' } });
    if (response.status === 401 || response.status === 403) throw new LoggedOut();
    if (!response.ok) throw new Error(`claude.ai가 ${response.status} 응답을 보냈습니다 (${route.split('?')[0]}).`);
    return await response.json() as T;
  }

  /** Chat organizations of the signed-in account (an API-only organization has no chats). */
  async function organizations(): Promise<string[]> {
    const list = await api<Json[]>('/organizations');
    return list.filter(org => Array.isArray(org.capabilities) && org.capabilities.includes('chat')).map(org => String(org.uuid));
  }

  /** `requested`: the user asked for it (login, 지금 가져오기), which imports even while the source is off and turns it on. */
  async function syncOnce(requested: boolean): Promise<ClaudeChatsStatus> {
    set({ syncing: true, error: undefined });
    try {
      const orgs = await organizations();
      set({ loggedIn: true });
      const previous = await saved();
      // Turning the source off deletes its index, so the next import starts from the beginning again.
      if (!await options.enabled()) {
        delete previous.since;
        if (!requested) { await writeFile(options.stateFile, JSON.stringify(previous)); set({ syncing: false }); return status; }
      }
      const changedSince = (item: Json) => !previous.since || String(item.updated_at ?? '') > previous.since;
      let newest = previous.since ?? '';
      const seen = (item: Json) => { const at = String(item.updated_at ?? ''); if (at > newest) newest = at; };
      let imported = 0;
      for (const org of orgs) {
        const conversations: Json[] = [];
        for (let offset = 0; ; offset += 100) {
          const page = await api<Json[]>(`/organizations/${org}/chat_conversations?limit=100&offset=${offset}`);
          conversations.push(...page);
          if (page.length < 100) break;
        }
        const changed = conversations.filter(changedSince);
        for (let index = 0; index < changed.length; index += BATCH) {
          const batch: Json[] = [];
          for (const chat of changed.slice(index, index + BATCH)) {
            batch.push(await api<Json>(`/organizations/${org}/chat_conversations/${String(chat.uuid)}?tree=True&rendering_mode=messages&render_all_tools=true`));
          }
          imported += await options.importBatch(Buffer.from(JSON.stringify(batch)));
        }
        const projects = (await api<Json[]>(`/organizations/${org}/projects`)).filter(changedSince);
        if (projects.length) {
          const full: Json[] = [];
          for (const project of projects) full.push({ ...project, docs: await api<Json[]>(`/organizations/${org}/projects/${String(project.uuid)}/docs`) });
          imported += await options.importBatch(Buffer.from(JSON.stringify(full)));
        }
        // The cursor moves only after this organization's chats and projects were all imported.
        changed.forEach(seen); projects.forEach(seen);
      }
      const syncedAt = new Date().toISOString();
      await writeFile(options.stateFile, JSON.stringify({ syncedAt, ...(newest ? { since: newest } : {}) } satisfies Saved));
      set({ syncing: false, syncedAt, imported });
    } catch (error) {
      if (error instanceof LoggedOut) set({ loggedIn: false, syncing: false, error: undefined });
      else set({ syncing: false, error: error instanceof Error ? error.message : String(error) });
    }
    return status;
  }

  function sync(requested = false): Promise<ClaudeChatsStatus> {
    running ??= syncOnce(requested).finally(() => { running = undefined; });
    return running;
  }

  /** First sync now (it also finds out whether a login is kept), then every 30 minutes while signed in or after a failed try. */
  async function start(): Promise<void> {
    const previous = await saved();
    if (previous.syncedAt) set({ syncedAt: previous.syncedAt });
    await sync();
    // A failed first try (network, 5xx) is tried again; after a 401 the user has to log in again, so nothing is asked until then.
    timer = setInterval(() => { if (status.loggedIn || status.error !== undefined) void sync(); }, SYNC_EVERY_MS);
    timer.unref();
  }

  return { status: () => status, set, organizations, sync, start, stop: () => { clearInterval(timer); } };
}
