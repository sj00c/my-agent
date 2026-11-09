import { createHash } from 'node:crypto';
import { readdir, readFile, stat, lstat, writeFile, mkdir, mkdtemp, cp, symlink, rm } from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { defaultPreferences, isValidTimezone, notificationTones, shortcutKey, shortcutPattern, type Preferences, type LocalUpdateStatus } from '../shared/preferences.js';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { isPackagedApp, resourceRoot } from './resources.js';

const updating = new WeakSet<FeatureContext>();
export const isLocalUpdateBusy = (context: FeatureContext): boolean => updating.has(context);

/** Stored preferences merged over current defaults, so rows written by older versions gain new fields. */
export function readPreferences(context: FeatureContext): Preferences {
  const row = context.store.db.prepare("SELECT value FROM preferences_settings WHERE key='global'").get() as { value: string } | undefined;
  return row ? validate(withDefaults(JSON.parse(row.value))) : structuredClone(defaultPreferences);
}

export function assertWithinLocalBudget(context: FeatureContext): void {
  const row = context.store.db.prepare("SELECT value FROM preferences_settings WHERE key='global'").get() as { value: string } | undefined;
  if (!row) return;
  const { budget } = JSON.parse(row.value) as Preferences;
  const usage = context.store.db.prepare('SELECT COALESCE(SUM(input_tokens + output_tokens),0) tokens, COALESCE(SUM(cost),0) cost FROM preferences_usage WHERE month=?').get(new Date().toISOString().slice(0, 7)) as { tokens: number; cost: number };
  if ((budget.monthlyTokens !== null && usage.tokens >= budget.monthlyTokens) || (budget.monthlyUsd !== null && usage.cost >= budget.monthlyUsd)) throw new FeatureError(429, 'Your configured local monthly usage limit has been reached. Adjust the limit in Preferences to continue. This is not a provider subscription quota.');
}

function withDefaults(value: Partial<Preferences> | null | undefined, base: Preferences = defaultPreferences): Preferences {
  const p = value && typeof value === 'object' ? value : {};
  return { ...base, ...p, notifications: { ...base.notifications, ...p.notifications }, sound: { ...base.sound, ...p.sound }, speech: { ...base.speech, ...p.speech }, budget: { ...base.budget, ...p.budget } };
}

function validate(value: unknown): Preferences {
  const p = value as Preferences;
  if (!p || !['system', 'light', 'dark'].includes(p.theme) || !['ko', 'en'].includes(p.locale)) throw new FeatureError(400, 'Invalid theme or locale.');
  for (const key of ['enabled', 'completed', 'approval', 'badge'] as const) if (typeof p.notifications?.[key] !== 'boolean') throw new FeatureError(400, 'Invalid notification preference.');
  if (typeof p.sound?.enabled !== 'boolean' || !notificationTones.includes(p.sound.tone)) throw new FeatureError(400, 'Invalid notification sound preference.');
  for (const key of ['quickChatShortcut', 'captureShortcut'] as const) {
    if (typeof p[key] !== 'string' || p[key].length > 100 || (p[key] && !shortcutPattern.test(p[key]))) throw new FeatureError(400, 'Use an Electron shortcut such as CommandOrControl+Shift+Space, or leave blank.');
  }
  if (p.quickChatShortcut && p.captureShortcut && shortcutKey(p.quickChatShortcut) === shortcutKey(p.captureShortcut)) throw new FeatureError(400, 'The quick-chat and capture shortcuts must be different.');
  if (typeof p.spellCheck !== 'boolean' || typeof p.hardwareAcceleration !== 'boolean') throw new FeatureError(400, 'Invalid spell-check or hardware acceleration preference.');
  if (typeof p.timezone !== 'string' || (p.timezone && !isValidTimezone(p.timezone))) throw new FeatureError(400, 'Use an IANA timezone such as Asia/Seoul, or leave blank to follow the OS.');
  if (typeof p.speech?.enabled !== 'boolean' || typeof p.speech.autoSpeak !== 'boolean' || typeof p.speech.language !== 'string' || p.speech.language.length > 40 || typeof p.speech.voice !== 'string' || p.speech.voice.length > 300 || !Number.isFinite(p.speech.rate) || p.speech.rate < 0.5 || p.speech.rate > 2) throw new FeatureError(400, 'Invalid speech preferences.');
  for (const key of ['monthlyUsd', 'monthlyTokens'] as const) if (p.budget?.[key] !== null && (typeof p.budget?.[key] !== 'number' || !Number.isFinite(p.budget[key]) || p.budget[key]! < 0)) throw new FeatureError(400, 'Budget must be a nonnegative number or null.');
  return {
    theme: p.theme, locale: p.locale,
    notifications: { enabled: p.notifications.enabled, completed: p.notifications.completed, approval: p.notifications.approval, badge: p.notifications.badge },
    sound: { enabled: p.sound.enabled, tone: p.sound.tone },
    quickChatShortcut: p.quickChatShortcut, captureShortcut: p.captureShortcut, spellCheck: p.spellCheck, timezone: p.timezone, hardwareAcceleration: p.hardwareAcceleration,
    speech: { enabled: p.speech.enabled, autoSpeak: p.speech.autoSpeak, language: p.speech.language, voice: p.speech.voice, rate: p.speech.rate },
    budget: { monthlyUsd: p.budget.monthlyUsd, monthlyTokens: p.budget.monthlyTokens },
  };
}

export function installPreferences(context: FeatureContext): FeatureService {
  const db = context.store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS preferences_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS preferences_notifications (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, enabled INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS preferences_usage (event_id INTEGER PRIMARY KEY, month TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cost REAL, at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS preferences_usage_month ON preferences_usage(month);`);
  const sinceRow = db.prepare("SELECT value FROM preferences_settings WHERE key='usage_since'").get() as { value: string } | undefined;
  const since = sinceRow?.value || new Date().toISOString();
  if (!sinceRow) db.prepare("INSERT INTO preferences_settings(key,value) VALUES('usage_since',?)").run(since);
  const unsubscribe = context.onEvent((_sessionId, event) => {
    if (event.type !== 'usage') return;
    db.prepare('INSERT OR IGNORE INTO preferences_usage VALUES(?,?,?,?,?,?)').run(event.id, event.at.slice(0, 7), Math.max(0, event.inputTokens), Math.max(0, event.outputTokens), event.costUsd ?? null, event.at);
    context.changed('usage');
  });
  context.app.get('/api/preferences', route((_req, res) => res.json(readPreferences(context))));
  context.app.patch('/api/preferences', route((req, res) => {
    const next = validate(withDefaults(req.body, readPreferences(context)));
    db.prepare("INSERT INTO preferences_settings VALUES('global',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(next));
    context.changed('preferences');
    res.json(next);
  }));
  context.app.get('/api/preferences/notifications/:sessionId', route((req, res) => {
    requireSession(context, req.params.sessionId);
    const row = db.prepare('SELECT enabled FROM preferences_notifications WHERE session_id=?').get(req.params.sessionId) as { enabled: number } | undefined;
    res.json({ enabled: row ? !!row.enabled : true });
  }));
  context.app.put('/api/preferences/notifications/:sessionId', route((req, res) => {
    requireSession(context, req.params.sessionId);
    if (typeof req.body?.enabled !== 'boolean') throw new FeatureError(400, 'enabled must be boolean.');
    db.prepare('INSERT INTO preferences_notifications VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET enabled=excluded.enabled').run(req.params.sessionId, Number(req.body.enabled));
    context.changed('preferences', req.params.sessionId);
    res.json({ enabled: req.body.enabled });
  }));
  context.app.get('/api/preferences/usage', route((_req, res) => {
    const month = new Date().toISOString().slice(0, 7);
    const row = db.prepare('SELECT COALESCE(SUM(input_tokens),0) inputTokens, COALESCE(SUM(output_tokens),0) outputTokens, COALESCE(SUM(cost),0) reportedCostUsd, COUNT(cost) costReportedEvents, COUNT(*) events FROM preferences_usage WHERE month=?').get(month);
    res.json({ ...row, month, since });
  }));

  const root = resourceRoot();
  const packagedMessage = 'This installed app has no source checkout to rebuild. Install a newer packaged build instead.';
  const stamp = path.join(root, 'dist', 'local-build.json');
  let child: ChildProcess | undefined;
  let status: LocalUpdateStatus = { state: 'unchecked', version: 'unknown', message: isPackagedApp() ? packagedMessage : 'Local source updates only. No upstream release service is configured.', restartRequired: false };
  const sourceEntries = ['server', 'shared', 'web', 'desktop', 'runner', 'computer', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts'];
  let stagedDirectory: string | undefined;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  async function fingerprint(build: boolean, directory = root): Promise<string> {
    const hash = createHash('sha256');
    async function walk(relative: string): Promise<void> {
      const full = path.join(directory, relative);
      const info = await stat(full);
      if (info.isDirectory()) {
        for (const entry of (await readdir(full, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.isSymbolicLink()) continue;
          await walk(path.join(relative, entry.name));
        }
      } else if (info.isFile()) { hash.update(relative); hash.update(await readFile(full)); }
    }
    for (const entry of build ? ['dist/server.js', 'dist/web', 'dist/desktop'] : sourceEntries) await walk(entry);
    return hash.digest('hex');
  }
  async function localVersion(): Promise<string> {
    const metadata: unknown = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    if (!metadata || typeof metadata !== 'object' || !('version' in metadata) || typeof metadata.version !== 'string') throw new FeatureError(500, 'Local package version is missing.');
    return metadata.version;
  }
  function stopBuild(): void {
    if (!child) return;
    try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
    catch { /* Build already exited. */ }
  }
  async function check(): Promise<LocalUpdateStatus> {
    if (updating.has(context)) return status;
    if (isPackagedApp()) throw new FeatureError(409, packagedMessage);
    const version = await localVersion();
    const sourceFingerprint = await fingerprint(false);
    if (updating.has(context)) return status;
    if (status.state === 'ready' && stagedDirectory && sourceFingerprint === status.sourceFingerprint) {
      status = { ...status, version, checkedAt: new Date().toISOString() };
      return status;
    }
    let saved: { source: string; build: string } | undefined;
    try { saved = JSON.parse(await readFile(stamp, 'utf8')); } catch { /* A build without a fingerprint needs a controlled rebuild. */ }
    let buildFingerprint: string | undefined;
    try { buildFingerprint = await fingerprint(true); } catch { /* Missing build artifacts are an available local update. */ }
    if (updating.has(context)) return status;
    const current = saved?.source === sourceFingerprint && saved?.build === buildFingerprint;
    status = { state: current ? 'current' : 'available', version, sourceFingerprint, buildFingerprint, checkedAt: new Date().toISOString(), restartRequired: false, message: current ? 'Local build matches source.' : 'Local source differs from the recorded build, or no build fingerprint exists. Rebuild to apply this source.' };
    return status;
  }
  context.app.get('/api/preferences/update/status', route(async (_req, res) => {
    if (status.version === 'unknown') status.version = await localVersion();
    res.json(status);
  }));
  context.app.post('/api/preferences/update/check', route(async (_req, res) => res.json(await check())));
  context.app.post('/api/preferences/update/restart-lock', route(async (_req, res) => {
    if (status.state !== 'ready' || !stagedDirectory) throw new FeatureError(409, 'Build a local update first.');
    if (updating.has(context) || context.store.list().some(session => context.isBusy(session.id))) throw new FeatureError(409, 'Wait for all tasks to finish before restarting.');
    updating.add(context);
    try {
      if (await fingerprint(false) !== status.sourceFingerprint) throw new FeatureError(409, 'Source changed since the staged build; rebuild before restarting.');
      if (await fingerprint(true, stagedDirectory) !== status.buildFingerprint) throw new FeatureError(409, 'Staged build changed; rebuild before restarting.');
      clearTimeout(restartTimer);
      restartTimer = setTimeout(() => updating.delete(context), 30_000);
      res.json({ stagedDirectory });
    } catch (error) { updating.delete(context); throw error; }
  }));
  context.app.post('/api/preferences/update/apply', route(async (req, res) => {
    if (req.body?.confirm !== true) throw new FeatureError(400, 'Explicit rebuild confirmation is required.');
    if (isPackagedApp()) throw new FeatureError(409, packagedMessage);
    if (updating.has(context) || context.store.list().some(session => context.isBusy(session.id))) throw new FeatureError(409, 'Wait for all running and queued tasks to finish.');
    updating.add(context);
    status = { ...status, state: 'building', message: 'Building local source using the installed dependencies. No packages are being upgraded.', restartRequired: false };
    try {
      status.version = await localVersion();
      const source = await fingerprint(false);
      // Staged builds live in the checkout, not in the data folder: they are build output, not user data.
      await mkdir(path.join(root, '.local-update'), { recursive: true });
      if (stagedDirectory) await rm(stagedDirectory, { recursive: true, force: true });
      stagedDirectory = await mkdtemp(path.join(root, '.local-update', 'local-update-'));
      for (const entry of sourceEntries) await cp(path.join(root, entry), path.join(stagedDirectory, entry), { recursive: true, filter: async sourcePath => !(await lstat(sourcePath)).isSymbolicLink() });
      await symlink(path.join(root, 'node_modules'), path.join(stagedDirectory, 'node_modules'), 'dir');
      child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: stagedDirectory, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, NODE_ENV: 'production' }, stdio: 'ignore', detached: process.platform !== 'win32' });
      const timer = setTimeout(stopBuild, 10 * 60_000);
      let finished = false;
      const finish = async (error?: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try {
          if (error) throw new Error(error);
          if (source !== await fingerprint(false)) throw new Error('Source changed during build. Check and rebuild again.');
          const build = await fingerprint(true, stagedDirectory);
          await writeFile(path.join(stagedDirectory!, 'dist', 'local-build.json'), JSON.stringify({ source, build }), { mode: 0o600 });
          status = { ...status, state: 'ready', sourceFingerprint: source, buildFingerprint: build, message: 'Staged local build ready. Use the desktop to install and restart when idle. The running build has not been modified.', restartRequired: true };
        } catch (error) { status = { ...status, state: 'failed', message: error instanceof Error ? error.message : 'Local build failed.' }; }
        finally { updating.delete(context); child = undefined; context.changed('local-update'); }
      };
      child.once('error', error => { void finish(error.message); });
      child.once('exit', (code, signal) => { void finish(code === 0 ? undefined : `Local build failed (${signal || code}). Run npm run build in the project to inspect compiler errors.`); });
      res.status(202).json(status);
    } catch (error) { updating.delete(context); status = { ...status, state: 'failed', message: 'Unable to start local build.' }; throw error; }
  }));
  return { close() { unsubscribe(); clearTimeout(restartTimer); stopBuild(); updating.delete(context); } };
}
