import { BrowserWindow, session } from 'electron';
import { readFile, writeFile } from 'node:fs/promises';
import type { ClaudeChatsStatus } from '../shared/desktop.js';

/**
 * Claude chats (claude.ai and the Claude desktop app's chats and projects) live only on Anthropic's servers; this computer has
 * no file of them. After the user signs in to claude.ai once in a My-bot window (an app-only session the server and bots never
 * see), this reads chats and projects from the API the claude.ai web app uses and hands them to the server's claude.ai import
 * (`/api/history/import/claude-web`, the same shape as the data export). It runs when the app starts and every 30 minutes,
 * fetching only chats changed since the newest one already imported, and only while the 'Claude 채팅' source is on.
 * The API is not public: when claude.ai changes it, the status shows the error and the export upload still works.
 */
const BASE = 'https://claude.ai';
const PARTITION = 'persist:claude-ai';
const SYNC_EVERY_MS = 30 * 60 * 1000;
const BATCH = 20;

interface Saved { syncedAt?: string; since?: string }
type Json = Record<string, unknown>;

export interface ClaudeChatsOptions {
  stateFile: string;
  /** Whether the user has the 'Claude 채팅' history source on. */
  enabled(): Promise<boolean>;
  /** POSTs one JSON array to the server's claude.ai import (which also turns the source on) and returns how many sessions it indexed. */
  importBatch(body: Buffer): Promise<number>;
  /** Called whenever the status changes, so open windows can redraw. */
  changed(status: ClaudeChatsStatus): void;
}

class LoggedOut extends Error {}

export function claudeChats(options: ClaudeChatsOptions) {
  const web = () => session.fromPartition(PARTITION);
  let status: ClaudeChatsStatus = { loggedIn: false, syncing: false };
  let running: Promise<ClaudeChatsStatus> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let loginWindow: BrowserWindow | undefined;

  const set = (next: Partial<ClaudeChatsStatus>) => { status = { ...status, ...next }; options.changed(status); };
  const saved = async (): Promise<Saved> => JSON.parse(await readFile(options.stateFile, 'utf8').catch(() => '{}')) as Saved;

  async function api<T>(route: string): Promise<T> {
    const response = await web().fetch(`${BASE}/api${route}`, { headers: { Accept: 'application/json' } });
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
      if (error instanceof LoggedOut) set({ loggedIn: false, syncing: false });
      else set({ syncing: false, error: error instanceof Error ? error.message : String(error) });
    }
    return status;
  }

  function sync(requested = false): Promise<ClaudeChatsStatus> {
    running ??= syncOnce(requested).finally(() => { running = undefined; });
    return running;
  }

  /** Opens claude.ai in its own window; as soon as the account answers, the window closes and the first import runs. */
  async function login(): Promise<ClaudeChatsStatus> {
    if (loginWindow && !loginWindow.isDestroyed()) { loginWindow.focus(); return status; }
    const window = new BrowserWindow({ width: 520, height: 760, title: 'claude.ai 로그인 — My-bot', webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    loginWindow = window;
    const closed = Promise.withResolvers<void>();
    const check = () => { void organizations().then(list => { if (list.length && !window.isDestroyed()) window.close(); }, () => undefined); };
    window.webContents.on('did-navigate', check);
    window.webContents.on('did-navigate-in-page', check);
    window.on('closed', () => { loginWindow = undefined; closed.resolve(); });
    await window.loadURL(`${BASE}/login`).catch(() => undefined);
    await closed.promise;
    return sync(true);
  }

  async function logout(): Promise<ClaudeChatsStatus> {
    await web().clearStorageData();
    await writeFile(options.stateFile, '{}');
    set({ loggedIn: false, syncing: false, syncedAt: undefined, imported: undefined, error: undefined });
    return status;
  }

  /** First sync now (it also finds out whether a login is kept), then every 30 minutes while signed in. */
  async function start(): Promise<void> {
    const previous = await saved();
    if (previous.syncedAt) set({ syncedAt: previous.syncedAt });
    await sync();
    timer = setInterval(() => { if (status.loggedIn) void sync(); }, SYNC_EVERY_MS);
    timer.unref();
  }

  return { status: () => status, sync, login, logout, start, stop: () => { clearInterval(timer); } };
}
