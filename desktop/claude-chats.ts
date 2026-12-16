import { BrowserWindow, session } from 'electron';
import { writeFile } from 'node:fs/promises';
import type { ClaudeChatsStatus } from '../shared/desktop.js';
import { claudeChatsSync, type ClaudeChatsSyncOptions } from './claude-chats-sync.js';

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

export type ClaudeChatsOptions = Omit<ClaudeChatsSyncOptions, 'fetch'>;

export function claudeChats(options: ClaudeChatsOptions) {
  const web = () => session.fromPartition(PARTITION);
  let loginWindow: BrowserWindow | undefined;
  const importer = claudeChatsSync({ ...options, fetch: (url, init) => web().fetch(url, init) });
  const { status, sync, organizations } = importer;

  /** Opens claude.ai in its own window; as soon as the account answers, the window closes and the first import runs. */
  async function login(): Promise<ClaudeChatsStatus> {
    if (loginWindow && !loginWindow.isDestroyed()) { loginWindow.focus(); return status(); }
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
    importer.set({ loggedIn: false, syncing: false, syncedAt: undefined, imported: undefined, error: undefined });
    return status();
  }

  return { status, sync, login, logout, start: importer.start, stop: importer.stop };
}
