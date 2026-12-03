// What an update restart is meant to start: written just before My-bot quits to install a staged build, read by the next
// start. A start that still runs the old build means the update was not installed, whatever stopped it (a swap helper
// that never ran or was killed, an app that did not quit, the old app opened again by hand), so the user is told
// instead of finding the same update offered again.

export interface UpdateRecord { from: string; to: string }

/** The build fingerprint in a `dist/local-build.json` stamp; undefined when it has none. */
export function stampBuild(text: string): string | undefined {
  try {
    const stamp: unknown = JSON.parse(text);
    return stamp && typeof stamp === 'object' && 'build' in stamp && typeof stamp.build === 'string' ? stamp.build : undefined;
  } catch { return undefined; }
}

/** Whether the record says this start was meant to run another build than `running`. */
export function updateNotInstalled(recordText: string, running: string | undefined): boolean {
  let record: unknown;
  try { record = JSON.parse(recordText); } catch { return false; }
  if (!record || typeof record !== 'object' || !('from' in record) || !('to' in record)) return false;
  return typeof record.from === 'string' && typeof record.to === 'string' && record.from !== record.to && running === record.from;
}
