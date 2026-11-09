/** Readiness checklist of the PC My-bot runs on (Settings → 준비 상태). */
export const SETUP_IDS = ['docker', 'wsl', 'images', 'python', 'cabinet', 'hancom', 'hancom-security', 'office', 'claude-cli', 'accounts'] as const;
export type SetupId = typeof SETUP_IDS[number];
/** "한 번에 준비" order: each step needs the ones before it (Docker needs WSL, images need Docker). */
export const FIX_ALL_ORDER = ['wsl', 'docker', 'images', 'python', 'claude-cli'] as const satisfies readonly SetupId[];
/**
 * Steps the app runs by itself when it starts, if their fix is `auto`: starting Docker Desktop, loading the bundled bot
 * images and the per-user Claude Code install. None of them shows an administrator prompt.
 */
export const AUTO_PREPARE_ORDER = ['docker', 'images', 'claude-cli'] as const satisfies readonly SetupId[];
export type SetupState = 'ok' | 'missing' | 'action' | 'unsupported';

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
  /** Not required to run bots; a missing optional item does not raise the first-run banner. */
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
