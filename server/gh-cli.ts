import { execFile } from 'node:child_process';
import { FeatureError } from './feature-context.js';

/** This Mac's GitHub CLI login. Reading the token is a separate call made only after explicit user consent. */
const commands = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', 'gh'];

async function run(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string } | null> {
  for (const command of commands) {
    const { promise, resolve } = Promise.withResolvers<{ ok: boolean; stdout: string; stderr: string } | null>();
    execFile(command, args, { timeout: 10000, maxBuffer: 65536, env: { ...process.env, GH_PROMPT_DISABLED: '1' } }, (error, stdout, stderr) => {
      resolve(error?.code === 'ENOENT' ? null : { ok: !error, stdout, stderr });
    });
    const result = await promise;
    if (result) return result;
  }
  return null;
}

/** The logged-in github.com account and its token scopes (as `gh auth status` prints them), or null. Never reads or returns the token. */
export async function ghCliStatus(): Promise<{ account: string; scopes: string[] } | null> {
  const result = await run(['auth', 'status', '--hostname', 'github.com']);
  if (!result?.ok) return null;
  const output = `${result.stdout}\n${result.stderr}`;
  const block = /Logged in to github\.com (?:account|as) ([A-Za-z0-9-]{1,39})[^\n]*\n\s*- Active account: true[\s\S]*?(?=\n\s*[✓X]|\n\S|$)/.exec(output)
    ?? /Logged in to github\.com (?:account|as) ([A-Za-z0-9-]{1,39})[\s\S]*?(?=\n\s*[✓X]|\n\S|$)/.exec(output);
  if (!block) return null;
  const scopes = /Token scopes: ([^\n]*)/.exec(block[0])?.[1].split(',').map(scope => scope.trim().replace(/^'|'$/g, '')).filter(scope => /^[a-z:_]+$/.test(scope)) ?? [];
  return { account: block[1], scopes };
}

export async function ghCliToken(): Promise<string> {
  const result = await run(['auth', 'token', '--hostname', 'github.com']);
  const token = result?.ok ? result.stdout.trim() : '';
  if (!token || /\s/.test(token)) throw new FeatureError(409, 'GitHub CLI token unavailable. Install gh and run `gh auth login`, or paste a token instead.');
  return token;
}
