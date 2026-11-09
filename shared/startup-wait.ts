/**
 * How long the desktop waits for the server it started. A quiet server (nothing answers, or it answers `ready`
 * soon) gets STARTUP_QUIET_MS. While `/api/storage/status` reports phase `starting`/`migrating`, the wait extends up
 * to STARTUP_MIGRATION_MAX_MS as long as `progress` keeps moving: each change of phase/stage/done restarts the
 * stall timer.
 */
export const STARTUP_QUIET_MS = 60_000;
export const STARTUP_MIGRATION_MAX_MS = 10 * 60_000;

export interface StartupStatus {
  phase?: unknown;
  progress?: { stage?: unknown; done?: unknown; total?: unknown } | null;
}

export interface StartupTrack {
  startedAt: number;
  lastProgressAt: number;
  /** The server last reported phase `starting` or `migrating`. */
  migrating: boolean;
  key: string;
}

export const startupTrack = (now: number): StartupTrack => ({ startedAt: now, lastProgressAt: now, migrating: false, key: '' });

/**
 * Folds one status answer (undefined: nothing usable answered; the last known phase stays) into the track and says
 * whether the wait is over.
 */
export function startupWait(status: StartupStatus | undefined, now: number, track: StartupTrack): { track: StartupTrack; expired: boolean } {
  let next = track;
  if (status && (status.phase === 'starting' || status.phase === 'migrating')) {
    const progress = status.progress;
    const key = `${String(status.phase)}|${String(progress?.stage)}|${String(progress?.done)}`;
    next = key === track.key ? { ...track, migrating: true } : { ...track, migrating: true, key, lastProgressAt: now };
  } else if (status) {
    next = { ...track, migrating: false };
  }
  const expired = next.migrating
    ? now - next.startedAt > STARTUP_MIGRATION_MAX_MS || now - next.lastProgressAt > STARTUP_QUIET_MS
    : now - next.startedAt > STARTUP_QUIET_MS;
  return { track: next, expired };
}
