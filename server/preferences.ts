import { readFile, lstat, mkdir, mkdtemp, cp, symlink, rm } from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { defaultPreferences, isValidTimezone, notificationTones, shortcutKey, shortcutPattern, type Preferences, type LocalUpdateStatus, type DevChannel } from '../shared/preferences.js';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { isPackagedApp, resourceRoot, sourceCheckout } from './resources.js';
import { SOURCE_ENTRIES, STAMP, fingerprint as hashTree, lockHash, writeStamp, type BuildStamp } from './build-fingerprint.js';
import { devChannel, pullChannel, type Run } from './dev-updates.js';
import { taskRegistry } from './tasks.js';
import type { CabinetTaskKind } from '../shared/cabinet.js';

const MAIL_TASKS = new Set<CabinetTaskKind>(['mail', 'gmail', 'imap']);

const updating = new WeakSet<FeatureContext>();
export const isLocalUpdateBusy = (context: FeatureContext): boolean => updating.has(context);

const BUILD_OUTPUT_KEEP = 64 * 1024;

/**
 * What the staged build's tools may see of this process's environment: the OS basics npm, node and Electron need on
 * macOS and Windows (Windows breaks without SystemRoot/APPDATA/USERPROFILE), proxies and CA settings, and the
 * packaging knobs. Never the server's own settings (PORT, data folder, MYBOT_*, ELECTRON_RUN_AS_NODE).
 */
const BUILD_ENV = /^(PATH|PATHEXT|HOME|USER|LOGNAME|SHELL|LANG|LC_ALL|TMPDIR|TEMP|TMP|SystemRoot|SystemDrive|windir|ComSpec|APPDATA|LOCALAPPDATA|USERPROFILE|HOMEDRIVE|HOMEPATH|ProgramData|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|CommonProgramFiles|CommonProgramFiles\(x86\)|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|PROCESSOR_ARCHITEW6432|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|npm_config_\w+|ELECTRON_MIRROR|ELECTRON_GET_USE_PROXY|MYBOT_BUILD_PYTHON|MYBOT_BUILD_CACHE|AGENT_DESK_APT_MIRROR)$/i;
export function buildEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => value !== undefined && BUILD_ENV.test(key)));
}

/** npm is npm.cmd on Windows, which Node runs only through a shell (CVE-2024-27980); arguments with spaces are quoted. */
function spawnStep(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const shell = process.platform === 'win32' && !path.isAbsolute(command);
  const quoted = shell ? args.map(arg => /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg) : args;
  return spawn(command, quoted, { cwd, env, shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
}
/** The last lines of a failed build's output for the update button's tooltip (blank lines and ANSI colors dropped). */
export function buildTail(output: string, lines = 15): string {
  const tail = output.replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean).slice(-lines).join('\n').slice(-2000);
  return tail ? `\n${tail}` : ' The build printed nothing.';
}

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
  return { ...base, ...p, notifications: { ...base.notifications, ...p.notifications }, sound: { ...base.sound, ...p.sound }, standby: { ...base.standby, ...p.standby }, speech: { ...base.speech, ...p.speech }, budget: { ...base.budget, ...p.budget } };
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
  if (typeof p.standby?.openAtLogin !== 'boolean' || typeof p.standby.keepAwake !== 'boolean') throw new FeatureError(400, 'Invalid standby preference.');
  if (typeof p.timezone !== 'string' || (p.timezone && !isValidTimezone(p.timezone))) throw new FeatureError(400, 'Use an IANA timezone such as Asia/Seoul, or leave blank to follow the OS.');
  if (typeof p.speech?.enabled !== 'boolean' || typeof p.speech.autoSpeak !== 'boolean' || typeof p.speech.language !== 'string' || p.speech.language.length > 40 || typeof p.speech.voice !== 'string' || p.speech.voice.length > 300 || !Number.isFinite(p.speech.rate) || p.speech.rate < 0.5 || p.speech.rate > 2) throw new FeatureError(400, 'Invalid speech preferences.');
  for (const key of ['monthlyUsd', 'monthlyTokens'] as const) if (p.budget?.[key] !== null && (typeof p.budget?.[key] !== 'number' || !Number.isFinite(p.budget[key]) || p.budget[key]! < 0)) throw new FeatureError(400, 'Budget must be a nonnegative number or null.');
  return {
    theme: p.theme, locale: p.locale,
    notifications: { enabled: p.notifications.enabled, completed: p.notifications.completed, approval: p.notifications.approval, badge: p.notifications.badge },
    sound: { enabled: p.sound.enabled, tone: p.sound.tone },
    quickChatShortcut: p.quickChatShortcut, captureShortcut: p.captureShortcut, spellCheck: p.spellCheck, timezone: p.timezone, hardwareAcceleration: p.hardwareAcceleration,
    standby: { openAtLogin: p.standby.openAtLogin, keepAwake: p.standby.keepAwake },
    speech: { enabled: p.speech.enabled, autoSpeak: p.speech.autoSpeak, language: p.speech.language, voice: p.speech.voice, rate: p.speech.rate },
    budget: { monthlyUsd: p.budget.monthlyUsd, monthlyTokens: p.budget.monthlyTokens },
  };
}

export interface PreferencesOptions {
  /** How often the checkout is compared with its origin branch and GitHub CI (unset or 0: only on request). */
  updateIntervalMs?: number;
  /** Test seam for git/gh. */
  run?: Run;
  /** The git checkout updates are pulled into and built from (default: sourceCheckout()). */
  root?: string;
  /** Where the running build lives (default: the checkout, or resources/app of a packaged app). */
  installed?: string;
  /** The npm command and its leading arguments (test seam; default `npm`). */
  npm?: string[];
  /** Rebuild the Windows folder app after the build (default: a packaged app on Windows). */
  repackage?: boolean;
}

export function installPreferences(context: FeatureContext, options: PreferencesOptions = {}): FeatureService {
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
  /**
   * The mail request a finished turn worked on, for its notification: only a turn started by a received mail that filed a
   * request (goal_set) has one. The notification shows its short title and deadline, never the mail or the reply.
   */
  const mailRequest = (sessionId: string, turnId: string): { title: string; deadline: string | null } | null => {
    const started = (db.prepare('SELECT payload FROM events WHERE session_id=? AND turn_id=?').all(sessionId, turnId) as { payload: string }[])
      .some(entry => { const payload = JSON.parse(entry.payload) as { type?: string; source?: string }; return payload.type === 'user' && payload.source === 'mail'; });
    if (!started) return null;
    const task = taskRegistry(context.store).boundTask(sessionId, turnId);
    return task && MAIL_TASKS.has(task.kind) ? { title: task.title, deadline: task.deadline } : null;
  };
  context.app.get('/api/preferences/notifications/:sessionId', route((req, res) => {
    requireSession(context, req.params.sessionId);
    const row = db.prepare('SELECT enabled FROM preferences_notifications WHERE session_id=?').get(req.params.sessionId) as { enabled: number } | undefined;
    res.json({ enabled: row ? !!row.enabled : true, mail: typeof req.query.turnId === 'string' ? mailRequest(req.params.sessionId, req.query.turnId) : null });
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

  const root = options.root ?? sourceCheckout();
  const installed = options.installed ?? options.root ?? resourceRoot();
  // The Windows folder app runs its own copy, so an update also rebuilds that folder; the desktop swaps it on restart.
  const repackage = options.repackage ?? (isPackagedApp() && process.platform === 'win32');
  const packagedMessage = '이 앱은 소스 체크아웃 없이 만들어져 앱 안에서 업데이트할 수 없습니다. 이 PC에 저장소를 clone하고 npm run desktop:package:win으로 만든 앱은 업데이트 버튼으로 갱신됩니다.';
  let child: ChildProcess | undefined;
  let status: LocalUpdateStatus = { state: 'unchecked', version: 'unknown', message: root ? 'Local source updates only. No upstream release service is configured.' : packagedMessage, restartRequired: false };
  let stagedDirectory: string | undefined;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  const fingerprint = (build: boolean, directory = root!) => hashTree(directory, build);
  // The stamp of the build this process was started from. `dist/` can be rebuilt underneath a running app (by hand or by
  // a staged update), so only this boot-time record says whether the app the user is looking at matches the checkout.
  const running = readFile(path.join(installed, STAMP), 'utf8').then(text => JSON.parse(text) as Partial<BuildStamp>, () => undefined);
  async function localVersion(): Promise<string> {
    const metadata: unknown = JSON.parse(await readFile(path.join(root ?? installed, 'package.json'), 'utf8'));
    if (!metadata || typeof metadata !== 'object' || !('version' in metadata) || typeof metadata.version !== 'string') throw new FeatureError(500, 'Local package version is missing.');
    return metadata.version;
  }
  function stopBuild(): void {
    if (!child) return;
    try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); else if (child.pid && process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }); else child.kill('SIGKILL'); }
    catch { /* Build already exited. */ }
  }
  let checking: Promise<LocalUpdateStatus> | undefined;
  /** One check at a time; a timer tick and a button press share it. */
  function check(fetch = true): Promise<LocalUpdateStatus> {
    checking ??= checkNow(fetch).finally(() => { checking = undefined; });
    return checking;
  }
  async function checkNow(fetch: boolean): Promise<LocalUpdateStatus> {
    if (updating.has(context)) return status;
    if (!root) throw new FeatureError(409, packagedMessage);
    const git = await devChannel(root, { fetch, ...(options.run ? { run: options.run } : {}) }) ?? undefined;
    if (updating.has(context)) return status;
    const incoming = git?.following ? git.behind : 0;
    const version = await localVersion();
    const sourceFingerprint = await fingerprint(false);
    if (updating.has(context)) return status;
    if (status.state === 'ready' && stagedDirectory && sourceFingerprint === status.sourceFingerprint && !incoming) {
      status = { ...status, version, checkedAt: new Date().toISOString(), ...(git ? { git } : {}) };
      return status;
    }
    const saved = await running;
    let buildFingerprint: string | undefined;
    try { buildFingerprint = await fingerprint(true); } catch { /* Missing build artifacts are an available local update. */ }
    if (updating.has(context)) return status;
    const current = saved?.source === sourceFingerprint && !incoming;
    const message = incoming ? `원격 ${git?.branch}에 새 커밋 ${incoming}개가 있습니다.`
      : current ? '실행 중인 앱이 이 소스로 빌드됐습니다.'
      : git?.dirty ? '커밋하지 않은 변경이 실행 중인 앱에 반영되지 않았습니다. 빌드하고 재시작하면 적용됩니다.'
      : '실행 중인 앱이 지금 소스보다 이전 빌드입니다. 빌드하고 재시작하면 적용됩니다.';
    status = { state: current ? 'current' : 'available', version, sourceFingerprint, buildFingerprint, checkedAt: new Date().toISOString(), restartRequired: false, message, ...(git ? { git } : {}) };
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
    if (!root) throw new FeatureError(409, packagedMessage);
    if (updating.has(context) || context.store.list().some(session => context.isBusy(session.id))) throw new FeatureError(409, 'Wait for all running and queued tasks to finish.');
    updating.add(context);
    // Incoming dev commits are fast-forwarded first, and only when their CI passed.
    let git: DevChannel | null = null;
    try {
      git = await devChannel(root, options.run ? { run: options.run } : {});
      if (git?.blocked) throw new FeatureError(409, git.blocked);
      if (git?.following && git.behind > 0 && git.remote) {
        if (git.ci !== 'success') throw new FeatureError(409, `원격 ${git.branch}의 CI 결과를 확인하지 못했습니다(${git.ci}${git.error ? `: ${git.error}` : ''}). 통과한 커밋만 받습니다.`);
        try { await pullChannel(root, git.remote, options.run); }
        catch (error) { throw new FeatureError(409, `원격 ${git.branch}을 받지 못했습니다: ${error instanceof Error ? error.message : String(error)}`); }
        git = await devChannel(root, { fetch: false, ...(options.run ? { run: options.run } : {}) });
      }
    } catch (error) { updating.delete(context); throw error; }
    status = { ...status, state: 'building', message: 'Building the checked-out source in a staging folder. The running app is not modified.', restartRequired: false, ...(git ? { git } : {}) };
    try {
      status.version = await localVersion();
      const source = await fingerprint(false);
      const lock = await lockHash(root);
      // package-lock.json changed since the running build: the staged build installs its own node_modules (the desktop
      // moves them into the checkout on restart). Unknown (a build from before locks were recorded): keep the checkout's.
      const saved = await running;
      const install = Boolean(saved?.lock) && saved?.lock !== lock;
      // Staged builds live in the checkout, not in the data folder: they are build output, not user data.
      await mkdir(path.join(root, '.local-update'), { recursive: true });
      if (stagedDirectory) await rm(stagedDirectory, { recursive: true, force: true });
      const staging = stagedDirectory = await mkdtemp(path.join(root, '.local-update', 'local-update-'));
      for (const entry of SOURCE_ENTRIES) await cp(path.join(root, entry), path.join(staging, entry), { recursive: true, filter: async sourcePath => !(await lstat(sourcePath)).isSymbolicLink() });
      // A junction needs no Developer Mode or admin rights on Windows, unlike a directory symlink.
      if (!install) await symlink(path.join(root, 'node_modules'), path.join(staging, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      const npm = options.npm ?? ['npm'];
      const environment = buildEnvironment();
      const steps: { command: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
      if (install) steps.push({ command: npm[0]!, args: [...npm.slice(1), 'ci', '--include=dev', '--no-audit', '--no-fund'], env: environment });
      steps.push({ command: npm[0]!, args: [...npm.slice(1), 'run', 'build'], env: { ...environment, NODE_ENV: 'production' } });
      // The Windows folder app is rebuilt from the staged build (system Node; its CA store for corporate proxies). The
      // bundled Python is reused when its pins are unchanged; the desktop carries the loaded bot images over.
      if (repackage) steps.push({ command: 'node', args: ['--use-system-ca', 'desktop/package.mjs', '--platform=win32', `--arch=${process.arch}`, `--source-checkout=${root}`, `--installed=${installed}`], env: environment });
      // The end of the build's output is what explains a failure; keep only that.
      let output = '';
      const keep = (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-BUILD_OUTPUT_KEEP); };
      const timer = setTimeout(stopBuild, (install || repackage ? 40 : 10) * 60_000);
      let finished = false;
      const finish = async (error?: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try {
          if (error) throw new Error(error);
          if (source !== await fingerprint(false)) throw new Error('Source changed during build. Check and rebuild again.');
          const build = await fingerprint(true, staging);
          await writeStamp(staging, { source, build, lock });
          status = { ...status, state: 'ready', sourceFingerprint: source, buildFingerprint: build, message: 'Staged local build ready. Use the desktop to install and restart when idle. The running build has not been modified.', restartRequired: true };
        } catch (error) { status = { ...status, state: 'failed', message: error instanceof Error ? error.message : 'Local build failed.' }; }
        finally { updating.delete(context); child = undefined; context.changed('local-update'); }
      };
      const next = (index: number) => {
        const step = steps[index];
        if (!step) { void finish(); return; }
        child = spawnStep(step.command, step.args, staging, step.env);
        child.stdout?.on('data', keep); child.stderr?.on('data', keep);
        const label = index === steps.length - 1 && repackage ? 'Windows app packaging' : step.args.includes('ci') ? 'Dependency install' : 'Local build';
        child.once('error', error => { void finish(`${label} failed: ${error.message}`); });
        child.once('exit', (code, signal) => { if (code === 0) next(index + 1); else void finish(`${label} failed (${signal || code}).${buildTail(output)}`); });
      };
      next(0);
      res.status(202).json(status);
    } catch (error) { updating.delete(context); status = { ...status, state: 'failed', message: 'Unable to start local build.' }; throw error; }
  }));
  // Background check: a new pushed commit or a finished CI run shows up in the app without pressing anything.
  const interval = options.updateIntervalMs ?? 0;
  const summary = (value: LocalUpdateStatus) => JSON.stringify([value.state, value.message, value.git && { ...value.git, error: undefined }]);
  const tick = () => {
    if (updating.has(context) || !root) return;
    const before = summary(status);
    void check().then(next => { if (summary(next) !== before) context.changed('local-update'); }, () => undefined);
  };
  const first = interval ? setTimeout(tick, 5_000) : undefined;
  const timer = interval ? setInterval(tick, interval) : undefined;
  first?.unref?.(); timer?.unref?.();
  return { close() { unsubscribe(); clearTimeout(restartTimer); clearTimeout(first); clearInterval(timer); stopBuild(); updating.delete(context); } };
}
