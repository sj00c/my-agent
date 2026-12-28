// One-line Windows reinstall only. The in-app updater has its own .previous folder and restart protocol.
import { cp, lstat, readFile, rename, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// release.ts publishes a new main commit with the dev tree, not a merge. Use the
// newest published tree present in this build's history, never a newer unseen release.
export function releaseBase(checkout) {
  const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8', windowsHide: true }).trim();
  const head = git('rev-parse', 'HEAD');
  const common = git('merge-base', head, 'origin/main');
  let base = common;
  if (head !== common) {
    const trees = new Set(git('log', '--format=%T', `${common}..${head}`).split('\n'));
    for (const line of git('log', '--first-parent', '--format=%H %T', `${common}..origin/main`).split('\n')) {
      const [sha, tree] = line.split(' ');
      if (trees.has(tree)) { base = sha; break; }
    }
  }
  git('cat-file', '-e', `${base}:.github/allowed_signers`);
  return base;
}

async function directory(folder) {
  try {
    if (!(await lstat(folder)).isDirectory()) throw new Error(`Not an app directory: ${folder}`);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function move(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { await rename(from, to); return; }
    catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      if (attempt === 20) throw new Error(`Close programs, terminals or Explorer windows using ${from}, then retry. ${error.message}`);
      await delay(500);
    }
  }
}

export async function recoverWindowsInstall(install) {
  // Only the two renames below can leave the previous app here. Never scan or delete similarly named folders.
  const backup = `${install}.install-backup`;
  if (!await directory(backup)) return;
  if (await directory(install)) throw new Error(`Both ${install} and ${backup} exist. Check the backup and move it aside before retrying.`);
  await move(backup, install);
}

export async function replaceWindowsInstall(staged, install, { version, frame, python }) {
  const app = path.join(staged, 'resources', 'app');
  for (const file of ['My-bot.exe', 'icudtl.dat', 'resources/app/dist/server.js', 'resources/app/dist/desktop/main.cjs',
    'resources/app/dist/desktop/preload.cjs', 'resources/app/dist/web/index.html', 'resources/app/dist/local-build.json',
    'resources/app/source.json', 'resources/app/python/python.exe', 'resources/app/docker-contexts/runner/Dockerfile',
    'resources/app/docker-contexts/computer/Dockerfile']) {
    const info = await lstat(path.join(staged, file));
    if (!info.isFile() || !info.size) throw new Error(`Incomplete Windows package: ${file}`);
  }
  const metadata = JSON.parse(await readFile(path.join(app, 'package.json'), 'utf8'));
  if (metadata.version !== version || metadata.main !== 'dist/desktop/main.cjs' || !await directory(path.join(app, 'node_modules')) ||
      await readFile(path.join(app, 'frame.sha256'), 'utf8') !== frame || await readFile(path.join(app, 'python/my-bot-python.sha256'), 'utf8') !== python) {
    throw new Error('The new Windows package does not match the requested build.');
  }
  if (!await directory(install)) return move(staged, install);
  const images = path.join(install, 'resources/app/images');
  const target = path.join(app, 'images');
  if (!await directory(target) && await directory(images)) await cp(images, target, { recursive: true, force: false, errorOnExist: true });
  const backup = `${install}.install-backup`;
  if (await directory(backup)) throw new Error(`An installation backup already exists: ${backup}`);
  await move(install, backup);
  try { await move(staged, install); }
  catch (error) {
    try { await move(backup, install); }
    catch (restoreError) { throw new Error(`${error.message}. The previous app is still at ${backup}: ${restoreError.message}`); }
    throw error;
  }
  try { await rm(backup, { recursive: true, maxRetries: 10, retryDelay: 250 }); }
  catch (error) { console.warn(`New app installed. Could not remove ${backup}: ${error.message}`); }
}
