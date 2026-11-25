import path from 'node:path';

/**
 * Root of the read-only bundled assets (server/office-form, server/hwp-report, dist/web, …). A packaged desktop
 * app sets MYBOT_RESOURCES_DIR to its own copy because its server runs with the user data folder as cwd; running from
 * the repository falls back to the cwd (the repository root).
 */
export function resourceRoot(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return path.resolve(cwd, env.MYBOT_RESOURCES_DIR || '.');
}

/** Absolute path of a bundled asset, e.g. resourcePath('server', 'office-form', 'engine.py'). */
export function resourcePath(...parts: string[]): string {
  return path.join(resourceRoot(), ...parts);
}

/** True in a self-contained packaged app (the Windows folder app): it runs from its own copy, not from the checkout. */
export function isPackagedApp(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.MYBOT_RESOURCES_DIR);
}

/**
 * The git checkout updates are built from: the repository itself when running from it, or for a packaged app the
 * checkout it was built in (MYBOT_SOURCE_DIR, set by the desktop from resources/app/source.json). null when a packaged
 * copy has no checkout to rebuild from.
 */
export function sourceCheckout(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string | null {
  if (env.MYBOT_SOURCE_DIR) return path.resolve(cwd, env.MYBOT_SOURCE_DIR);
  return isPackagedApp(env) ? null : resourceRoot(env, cwd);
}
