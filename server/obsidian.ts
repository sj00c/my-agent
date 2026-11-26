import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export interface ObsidianVault { path: string; name: string }

/** Obsidian's own settings folder, where obsidian.json lists every vault the app has opened. */
export function obsidianConfigDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'obsidian');
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'obsidian');
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'obsidian');
}

/** Vaults this computer's Obsidian knows, existing folders only, last opened first. Read on request; nothing is added by itself. */
export function obsidianVaults(configDir = obsidianConfigDir()): ObsidianVault[] {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path.join(configDir, 'obsidian.json'), 'utf8')); } catch { return []; }
  const vaults = (parsed as { vaults?: unknown })?.vaults;
  if (!vaults || typeof vaults !== 'object') return [];
  return Object.values(vaults as Record<string, { path?: unknown; ts?: unknown }>)
    .filter((entry): entry is { path: string; ts?: unknown } => typeof entry?.path === 'string' && path.isAbsolute(entry.path))
    .filter(entry => { try { return existsSync(entry.path) && statSync(entry.path).isDirectory(); } catch { return false; } })
    .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
    .map(entry => ({ path: entry.path, name: path.basename(entry.path) }));
}
