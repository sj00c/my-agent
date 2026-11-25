// Where the source checkout stands against its own release branch on origin: a checkout on `main` (the release
// channel other PCs clone) follows origin/main, a development checkout on `dev` follows origin/dev, any other branch
// follows nothing. Reports incoming commits, local commits, uncommitted edits, and the GitHub Actions result of the
// commit an update would build. Updates are fast-forward only and never install a commit whose CI failed or is running.
import { execFile, spawn } from 'node:child_process';
import type { DevChannel, DevCiState, DevCommit } from '../shared/preferences.js';

/** Branches whose checkout follows the same branch on origin; `main` is the release channel. */
export const UPDATE_BRANCHES = ['main', 'dev'] as const;
const REMOTE = 'origin';
const MAX_INCOMING = 20;

export type Run = (command: string, args: string[], cwd: string) => Promise<string>;

export const run: Run = (command, args, cwd) => new Promise((resolve, reject) => {
  execFile(command, args, { cwd, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (error, stdout, stderr) => {
    if (error) reject(new Error(String(stderr || error.message).trim().split('\n').slice(-2).join(' ').slice(0, 300) || error.message));
    else resolve(String(stdout));
  });
});

/**
 * The github.com token git itself uses for this checkout (Git Credential Manager on Windows, the macOS keychain helper),
 * read without prompting; null when git has none. Lets the CI check work on PCs without the GitHub CLI.
 */
export function gitCredentialToken(cwd: string): Promise<string | null> {
  return new Promise(resolve => {
    const child = spawn('git', ['credential', 'fill'], { cwd, windowsHide: true, timeout: 15_000, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' } });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.on('error', () => resolve(null));
    child.on('close', code => resolve(code === 0 ? /^password=(\S+)$/m.exec(output)?.[1] ?? null : null));
    child.stdin.end('protocol=https\nhost=github.com\n\n');
  });
}

/** `owner/repo` of a GitHub remote URL (https or ssh). */
export function githubSlug(url: string): string | null {
  const match = /github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

interface CheckRun { status?: string; conclusion?: string | null; html_url?: string; name?: string }
/** One state for all check runs on a commit: any failure fails, anything unfinished is pending, no runs is `none`. */
export function ciState(runs: CheckRun[]): { ci: DevCiState; url?: string } {
  if (!runs.length) return { ci: 'none' };
  const failed = runs.find(item => item.status === 'completed' && !['success', 'skipped', 'neutral'].includes(item.conclusion ?? ''));
  if (failed) return { ci: 'failure', ...(failed.html_url ? { url: failed.html_url } : {}) };
  const open = runs.find(item => item.status !== 'completed');
  if (open) return { ci: 'pending', ...(open.html_url ? { url: open.html_url } : {}) };
  return { ci: 'success', ...(runs[0]?.html_url ? { url: runs[0].html_url } : {}) };
}

const commit = (line: string): DevCommit => {
  const [sha = '', date = '', ...subject] = line.split('\x1f');
  return { sha, date, subject: subject.join('\x1f') };
};

export interface DevChannelOptions {
  run?: Run;
  /** `false` reuses the last fetched origin branch. */
  fetch?: boolean;
  /** Token for GitHub's REST API when the GitHub CLI is unavailable (default: git's own credential). */
  githubToken?: (root: string) => Promise<string | null>;
  /** Test seam for the REST fallback. */
  http?: typeof fetch;
}

/** Check runs of one commit: the GitHub CLI when installed and signed in, else the REST API with git's credential. */
async function checkRuns(slug: string, sha: string, root: string, exec: Run, options: DevChannelOptions): Promise<CheckRun[]> {
  const path = `repos/${slug}/commits/${sha}/check-runs?per_page=100`;
  let cliError: unknown;
  try { return (JSON.parse(await exec('gh', ['api', path], root)) as { check_runs?: CheckRun[] }).check_runs ?? []; } catch (error) { cliError = error; }
  const token = await (options.githubToken ?? gitCredentialToken)(root).catch(() => null);
  if (!token) throw cliError instanceof Error ? cliError : new Error(String(cliError));
  const response = await (options.http ?? fetch)(`https://api.github.com/${path}`, { headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'My-bot' }, redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`GitHub API ${response.status} (check-runs)`);
  return ((await response.json()) as { check_runs?: CheckRun[] }).check_runs ?? [];
}

/** null when the folder is not a git checkout. */
export async function devChannel(root: string, options: DevChannelOptions = {}): Promise<DevChannel | null> {
  const exec = options.run ?? run;
  const git = (...args: string[]) => exec('git', args, root).then(out => out.trim());
  let head: string;
  try { head = await git('rev-parse', 'HEAD'); } catch { return null; }
  const errors: string[] = [];
  const branchName = await git('symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => '');
  const channel = (UPDATE_BRANCHES as readonly string[]).includes(branchName) ? branchName : null;
  if (channel && options.fetch !== false) await git('fetch', '--quiet', '--no-tags', REMOTE, `+refs/heads/${channel}:refs/remotes/${REMOTE}/${channel}`).catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(/couldn't find remote ref/i.test(message) ? `원격에 ${channel} 브랜치가 아직 없습니다(푸시 전).` : `git fetch: ${message}`);
  });
  const remote = channel ? await git('rev-parse', '--verify', '--quiet', `refs/remotes/${REMOTE}/${channel}`).catch(() => '') || null : null;
  let ahead = 0, behind = 0;
  if (remote) [ahead, behind] = (await git('rev-list', '--left-right', '--count', `HEAD...${remote}`)).split(/\s+/).map(Number) as [number, number];
  const incoming = behind ? (await git('log', `-${MAX_INCOMING}`, '--format=%H%x1f%cI%x1f%s', `HEAD..${remote}`)).split('\n').filter(Boolean).map(commit) : [];
  const dirty = (await git('status', '--porcelain', '--untracked-files=no')).length > 0;
  const following = channel !== null;
  const targetSha = following && behind ? remote! : head;
  const target = commit(await git('log', '-1', '--format=%H%x1f%cI%x1f%s', targetSha));

  // CI exists only for pushed commits.
  let ci: DevCiState = 'none', ciUrl: string | undefined;
  const pushed = remote ? await git('merge-base', '--is-ancestor', targetSha, remote).then(() => true, () => false) : false;
  if (pushed) {
    const slug = githubSlug(await git('remote', 'get-url', REMOTE).catch(() => ''));
    if (!slug) ci = 'unknown';
    else {
      try {
        ({ ci, url: ciUrl } = ciState(await checkRuns(slug, targetSha, root, exec, options)));
      } catch (error) { ci = 'unknown'; errors.push(`GitHub CI: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  let blocked: string | undefined;
  if (following && behind && ahead) blocked = `로컬 ${channel}에 푸시 안 한 커밋 ${ahead}개가 있어 원격과 갈라졌습니다. 직접 합친 뒤 다시 확인하세요.`;
  else if (following && behind && dirty) blocked = '커밋하지 않은 변경이 있어 원격 커밋을 받을 수 없습니다.';
  // With uncommitted edits (and nothing incoming) the build is of the working tree, which CI never saw.
  const builtIsTarget = (following && behind > 0) || !dirty;
  if (!blocked && builtIsTarget && ci === 'failure') blocked = '이 커밋의 CI가 실패해 설치하지 않습니다.';
  if (!blocked && builtIsTarget && ci === 'pending') blocked = 'CI가 아직 돌고 있습니다. 통과하면 설치할 수 있습니다.';
  return {
    following, branch: branchName || null, head, remote, behind: following ? behind : 0, ahead, incoming: following ? incoming : [], dirty, target, ci,
    ...(ciUrl ? { ciUrl } : {}), ...(blocked ? { blocked } : {}), ...(errors.length ? { error: errors.join('; ') } : {}),
  };
}

/** Fast-forwards the checkout to its origin branch (refuses anything else). */
export async function pullChannel(root: string, expected: string, exec: Run = run): Promise<void> {
  await exec('git', ['merge', '--ff-only', expected], root);
  const head = (await exec('git', ['rev-parse', 'HEAD'], root)).trim();
  if (head !== expected) throw new Error(`Fast-forward ended at ${head.slice(0, 7)}, expected ${expected.slice(0, 7)}.`);
}
