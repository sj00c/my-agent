import type { OAuthStatus } from './types.js';

/** Readiness checklist of the PC My-bot runs on (Settings → 준비 상태, and the setup notice in the chat header). */
export const SETUP_IDS = ['docker', 'wsl', 'images', 'computer', 'python', 'cabinet', 'hancom', 'hancom-security', 'office', 'accounts'] as const;
export type SetupId = typeof SETUP_IDS[number];
/** "한 번에 준비" order: each step needs the ones before it (Docker needs WSL, images need Docker). */
export const FIX_ALL_ORDER = ['wsl', 'docker', 'images', 'computer', 'python'] as const satisfies readonly SetupId[];
/**
 * Steps the app runs by itself when it starts, if their fix is `auto`: starting Docker Desktop, loading the bundled bot
 * images. None of them shows an administrator prompt.
 */
export const AUTO_PREPARE_ORDER = ['docker', 'images', 'computer'] as const satisfies readonly SetupId[];
export type SetupState = 'ok' | 'missing' | 'action';

/**
 * How an item is fixed. `auto` needs no administrator prompt and nothing outside the app's own files or the user's
 * account (AUTO_PREPARE_ORDER items also run by themselves at app start), `consent` installs or changes the system
 * (may show a Windows administrator prompt or take long) and starts only from a click, `manual` is guidance — `url` is
 * an official page to open, `target: 'accounts'` the existing sign-in screen.
 */
export interface SetupFix {
  kind: 'auto' | 'consent' | 'manual';
  label: string;
  url?: string;
  target?: 'accounts';
  /** The fix needs a file the user picks (Hancom security module DLL). */
  needsPath?: boolean;
}

export interface SetupItem {
  id: SetupId;
  label: string;
  state: SetupState;
  detail: string;
  /** Not required to run bots; a missing optional item does not raise the setup notice. */
  optional?: boolean;
  fix?: SetupFix;
}

export interface SetupJob {
  id: SetupId;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  /** Last lines of output, newest last. */
  log: string[];
  message: string;
  startedAt: string;
  finishedAt?: string;
}

/** One "한 번에 준비" run: one job per step (in `jobs`), plus this overall state. */
export interface SetupRun {
  /** `restart`: Windows must restart or sign out before the remaining steps; the next run (the app's automatic one at
   * start included) resumes from the first item not ok. */
  state: 'running' | 'done' | 'restart' | 'failed' | 'cancelled';
  /** The step running now. */
  current?: SetupId;
  /** Steps that ran, in order. */
  ran: SetupId[];
  message: string;
  /** No Claude/Codex sign-in after the run: offer the sign-in screen. */
  needsLogin?: boolean;
  startedAt: string;
  finishedAt?: string;
}

export interface SetupStatus {
  items: SetupItem[];
  jobs: SetupJob[];
  run?: SetupRun;
  checkedAt: string;
}

/** What "한 번에 준비" would run now: steps in order that are not ok and have a click-to-run fix. */
export function fixAllSteps(items: readonly SetupItem[]): SetupItem[] {
  return FIX_ALL_ORDER.flatMap(id => items.filter(item => item.id === id && item.state !== 'ok' && (item.fix?.kind === 'auto' || item.fix?.kind === 'consent')));
}

/** Items that block running bots: required and not ok. */
export function blockingItems(items: readonly SetupItem[]): SetupItem[] {
  return items.filter(item => !item.optional && (item.state === 'missing' || item.state === 'action'));
}

/** The first required item other than the sign-in that keeps bots from running (the PC's own readiness), or undefined when this PC is ready. */
export function environmentBlocker(items: readonly SetupItem[]): SetupItem | undefined {
  return blockingItems(items).find(item => item.id !== 'accounts');
}

/** One line saying which item blocks and why (the first line of its detail). */
export const blockerSummary = (item: SetupItem): string => `${item.label}: ${item.detail.split('\n')[0]}`;

/**
 * Where first-run setup stands, in the order the app walks the user through it: the PC first (`environment`, or
 * `working` / `restart` / `failed` while and after a fix), then the Claude/Codex sign-in (`accounts`), then `ready`.
 */
export type SetupStage = 'working' | 'restart' | 'failed' | 'environment' | 'accounts' | 'ready';
export function setupStage(status: SetupStatus): SetupStage {
  if (status.run?.state === 'running' || status.jobs.some(job => job.state === 'running')) return 'working';
  const blocking = blockingItems(status.items);
  if (!blocking.length) return 'ready';
  const environment = blocking.filter(item => item.id !== 'accounts');
  if (!environment.length) return 'accounts';
  if (status.run?.state === 'restart') return 'restart';
  if (status.run?.state === 'failed' || status.jobs.some(job => job.state === 'failed' && environment.some(item => item.id === job.id))) return 'failed';
  return 'environment';
}

/** `key` changes once per finished run, so each ending is announced once. */
export interface SetupNotification { key: string; ko: string; en: string }
/**
 * How the latest run ended, worded for a native notification (a run can take half an hour, so the user is usually in
 * another app). Undefined while it runs, after the user stopped it, and when it had nothing to do.
 */
export function setupNotification(status: SetupStatus): SetupNotification | undefined {
  const run = status.run;
  if (!run || run.state === 'running' || run.state === 'cancelled') return undefined;
  const key = `${run.startedAt}:${run.state}`;
  if (run.state === 'restart') return { key, ko: '설치 완료: PC 다시 시작 필요\n다시 시작하면 남은 준비를 이어서 진행', en: 'Installed: restart this PC\nMy-bot continues the remaining setup after the restart' };
  if (run.state === 'failed') return { key, ko: `준비 실패\n${run.message}`, en: 'Setup failed\nOpen My-bot to see what happened' };
  if (!run.ran.length) return undefined;
  const stage = setupStage(status);
  if (stage === 'ready') return { key, ko: '준비 완료: 이제 봇을 쓸 수 있음', en: 'Ready: you can use your bots now' };
  if (stage === 'accounts') return { key, ko: '준비 완료: 로그인 필요\nClaude 또는 Codex에 로그인하면 시작', en: 'Ready: sign-in needed\nSign in to Claude or Codex to start' };
  const left = blockingItems(status.items).filter(item => item.id !== 'accounts').map(item => item.label).join(', ');
  return { key, ko: `준비 끝, 확인 필요\n${left}`, en: `Setup finished, needs attention\n${left}` };
}

/**
 * A sign-in that just ended, worded for a native notification: the user approves in the browser, so the app is in the
 * background when the official CLI finishes. Undefined unless `after` ends the attempt that was pending in `before`.
 */
export function loginNotification(before: OAuthStatus | undefined, after: OAuthStatus): Omit<SetupNotification, 'key'> | undefined {
  const pending = before?.state === 'starting' || before?.state === 'waiting';
  if (!pending || before.attemptId !== after.attemptId) return undefined;
  const name = after.provider === 'claude' ? 'Claude' : 'Codex';
  if (after.state === 'connected') return { ko: `${name} 로그인 완료`, en: `${name} signed in` };
  if (after.state === 'failed') return { ko: `${name} 로그인 실패\n${after.message}`, en: `${name} sign-in failed\nOpen My-bot to try again` };
  return undefined;
}
