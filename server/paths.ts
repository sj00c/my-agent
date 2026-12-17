import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Where My-bot keeps its app data. Dev and packaged builds use the same place, so a developer build and the installed
 * app never split one user's bots and credentials across two folders.
 */
export function defaultDataRoot(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'My-bot', 'data');
  if (platform === 'win32') return path.win32.join(env.APPDATA || path.win32.join(home, 'AppData', 'Roaming'), 'My-bot', 'data');
  return path.posix.join(env.XDG_DATA_HOME || path.posix.join(home, '.local', 'share'), 'My-bot', 'data');
}

/** The pre-redesign dev data folder inside a repo checkout. */
export function legacyDataRoot(repo: string): string { return path.join(repo, '.agent-desk'); }

/**
 * The human filing cabinet (서류함). The desktop passes Electron's `documents` path (which follows OneDrive Known Folder
 * Move on Windows); a server started on its own asks the OS the same question.
 */
export function cabinetRoot(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (env.MYBOT_CABINET_DIR) return path.resolve(env.MYBOT_CABINET_DIR);
  if (platform === 'win32') {
    const documents = execFileSync('powershell', ['-NoProfile', '-Command', "[Environment]::GetFolderPath('MyDocuments')"], { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
    if (!documents) throw new Error('Windows 문서 폴더 위치를 찾지 못했습니다.');
    return path.win32.join(documents, 'My-bot');
  }
  return path.posix.join(home, 'Documents', 'My-bot');
}

/**
 * Whether the cabinet sits in a folder macOS syncs to iCloud (Desktop & Documents). Information only: synced files may
 * be evicted to placeholders, which the cabinet downloads before hashing or sending.
 */
export function icloudDocumentsStatus(cabinet: string, platform: NodeJS.Platform = process.platform, home = homedir()): 'synced' | 'local' | 'not-applicable' {
  if (platform !== 'darwin') return 'not-applicable';
  const documents = path.join(home, 'Documents');
  const inDocuments = cabinet === documents || cabinet.startsWith(`${documents}${path.sep}`);
  return inDocuments && existsSync(path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Documents')) ? 'synced' : 'local';
}
