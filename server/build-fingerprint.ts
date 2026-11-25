// Hashes of the source a build is made from and of the build output; `dist/local-build.json` records the pair so the app
// can tell whether the running build matches the checkout (server/preferences.ts, scripts/stamp-build.ts).
import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Everything `npm run build` reads: the staged update build copies exactly these. scripts/ holds the prebuild and stamp steps,
 * templates/ the product templates the server imports.
 */
export const SOURCE_DIRECTORIES = ['server', 'shared', 'web', 'desktop', 'runner', 'computer', 'scripts', 'templates'];
export const SOURCE_ENTRIES = [...SOURCE_DIRECTORIES, 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts'];
const BUILD_ENTRIES = ['dist/server.js', 'dist/web', 'dist/desktop'];
export const STAMP = path.join('dist', 'local-build.json');

/** Tests do not change what a build produces, so editing one never asks for a rebuild. */
const isTest = (name: string) => /\.test\.tsx?$/.test(name);

export async function fingerprint(directory: string, build: boolean): Promise<string> {
  const hash = createHash('sha256');
  async function walk(relative: string): Promise<void> {
    const full = path.join(directory, relative);
    const info = await stat(full);
    if (info.isDirectory()) {
      for (const entry of (await readdir(full, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink() || (!build && isTest(entry.name))) continue;
        await walk(path.join(relative, entry.name));
      }
    } else if (info.isFile()) { hash.update(relative); hash.update(await readFile(full)); }
  }
  for (const entry of build ? BUILD_ENTRIES : SOURCE_ENTRIES) await walk(entry);
  return hash.digest('hex');
}

/**
 * Hash of the installed packages in package-lock.json: a build records it, so an update knows whether node_modules must
 * be reinstalled first. The app's own version (a release bump) does not change what is installed, so it is left out.
 */
export async function lockHash(directory: string): Promise<string> {
  const lock = JSON.parse(await readFile(path.join(directory, 'package-lock.json'), 'utf8')) as { version?: unknown; packages?: Record<string, { version?: unknown }> };
  delete lock.version;
  if (lock.packages?.['']) delete lock.packages[''].version;
  return createHash('sha256').update(JSON.stringify(lock)).digest('hex');
}

export interface BuildStamp { source: string; build: string; lock: string }

export async function writeStamp(directory: string, stamp: BuildStamp): Promise<void> {
  await writeFile(path.join(directory, STAMP), JSON.stringify(stamp), { mode: 0o600 });
}
