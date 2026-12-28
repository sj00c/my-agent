import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { DevChannel } from '../shared/preferences.js';

const source = import.meta.url.endsWith('.ts');
const entry = new URL(source ? './update-check-child.ts' : './desktop/update-check-child.cjs', import.meta.url);

// A blocked native Git launch cannot run its own execFile timeout. Keep that launch off
// the HTTP event loop and enforce the whole check's deadline from the parent.
export function checkChannel(root: string, fetch: boolean, signal: AbortSignal, { script = entry, base }: { script?: URL; base?: string } = {}): Promise<DevChannel | null> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // Electron's fork wrapper only recognizes string module paths, not URL objects.
    const child = fork(fileURLToPath(script), [root, fetch ? 'fetch' : 'local', ...(base ? [base] : [])], {
      // server/index.ts clears this for external apps. Our own executable must run Node, not another desktop.
      env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
      execArgv: script.pathname.endsWith('.ts') ? ['--import', 'tsx'] : [],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      signal, killSignal: 'SIGKILL',
    });
    let result: { git: DevChannel | null } | { error: string } | undefined;
    child.once('error', error => reject(signal.aborted ? signal.reason : error));
    child.once('message', message => { result = message as typeof result; });
    child.once('close', (code, reason) => {
      if (signal.aborted) reject(signal.reason);
      else if (code !== 0 || !result) reject(new Error(`업데이트 확인 프로세스가 응답 없이 종료됨 (${reason ?? code})`));
      else if ('error' in result) reject(new Error(result.error));
      else resolve(result.git);
    });
  });
}
