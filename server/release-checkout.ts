import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { run } from './dev-updates.js';
import { SIGNERS_PATH } from './commit-signature.js';

const origin = 'https://github.com/sj00c/my-agent.git';

/** Returns whether cloning the private Windows checkout already fetched origin/main. */
export async function ensureReleaseCheckout(root: string, base: string, remote = origin): Promise<boolean> {
  if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('설치된 앱의 업데이트 기준 커밋이 올바르지 않습니다.');
  const parent = path.dirname(root);
  await mkdir(parent, { recursive: true });
  const existing = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  const git = (cwd: string, ...args: string[]) => run('git', args, cwd).then(text => text.trim());
  if (existing?.isDirectory() && (await lstat(path.join(root, '.git')).catch(() => null))?.isDirectory()) {
    const url = await git(root, 'remote', 'get-url', 'origin').catch(() => '');
    if (url === remote) {
      const status = await git(root, 'status', '--porcelain=v2', '--branch', '--untracked-files=normal');
      const lines = status.split(/\r?\n/);
      if (lines.includes(`# branch.oid ${base}`) && lines.includes('# branch.head main')
        && lines.every(line => line.startsWith('# '))) return false;
    }
  }
  // Never check out the network tip until the normal CI + installed-key checks authorize it.
  const fresh = await mkdtemp(path.join(parent, 'prepare-'));
  try {
    await git(parent, 'clone', '--no-checkout', '--single-branch', '--branch', 'main', '--', remote, fresh);
    await git(fresh, 'merge-base', '--is-ancestor', base, 'origin/main');
    await git(fresh, 'cat-file', '-e', `${base}:${SIGNERS_PATH}`);
    await git(fresh, 'checkout', '-B', 'main', base);
    // Preserve unexpected local work. A failed clone or validation leaves the original untouched.
    const previous = `${fresh}-previous`;
    if (existing) await rename(root, previous);
    try { await rename(fresh, root); }
    catch (error) {
      if (existing) await rename(previous, root);
      throw error;
    }
    return true;
  } finally {
    await rm(fresh, { recursive: true, force: true });
  }
}
