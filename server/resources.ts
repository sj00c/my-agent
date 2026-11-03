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

/** True in a self-contained packaged app: there is no source checkout to rebuild from. */
export function isPackagedApp(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.MYBOT_RESOURCES_DIR);
}
