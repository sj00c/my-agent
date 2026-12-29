import { packager } from '@electron/packager';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// @electron/packager owns the target ZIP. Use the locked npm package's release hashes
// so @electron/get can also verify a cache hit without requesting SHASUMS256.txt.
export async function packageWithElectron(options, idleMs = 90_000, limitMs = 30 * 60_000) {
  const controller = new AbortController();
  const stop = reason => controller.abort(new Error(`Electron download ${reason}. Check GitHub Releases access and proxy settings, then run the installer again.`));
  const idle = setTimeout(() => stop(`stalled for ${idleMs / 1000}s`), idleMs);
  const limit = setTimeout(() => stop(`exceeded ${limitMs / 1000}s`), limitMs);
  let lastLog = 0;
  function getProgressCallback({ transferred, total, percent }) {
    idle.refresh();
    const now = Date.now();
    if (now - lastLog < 5000) return;
    lastLog = now;
    console.log(`Electron: ${(transferred / 1048576).toFixed(1)} MiB${total ? ` (${Math.floor(percent * 100)}%)` : ''}`);
  }
  try {
    return await packager({ ...options, download: {
      checksums: require('electron/checksums.json'),
      cacheRoot: process.env.electron_config_cache,
      downloadOptions: { quiet: true, signal: controller.signal, getProgressCallback },
    } });
  } catch (error) {
    if (controller.signal.aborted && (error === controller.signal.reason || error.name === 'AbortError')) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(idle);
    clearTimeout(limit);
  }
}
