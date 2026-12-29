import { readFile, readdir, lstat, mkdir, mkdtemp, cp, symlink, rm } from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { defaultPreferences, isValidTimezone, shortcutKey, shortcutPattern, type Preferences, type LocalUpdateStatus, type DevChannel, UPDATE_BUSY_MESSAGE } from '../shared/preferences.js';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { isPackagedApp, resourceRoot, sourceCheckout } from './resources.js';
import { SOURCE_ENTRIES, STAMP, fingerprint as hashTree, lockHash, writeStamp, type BuildStamp } from './build-fingerprint.js';
import { devChannel, pullChannel, run as runCommand, type Run } from './dev-updates.js';
import { checkChannel } from './update-check.js';
import { taskRegistry } from './tasks.js';
import type { CabinetTaskKind } from '../shared/cabinet.js';
import { cleanTitle } from './cabinet.js';

const MAIL_TASKS = new Set<CabinetTaskKind>(['mail', 'gmail', 'imap']);

const updating = new WeakSet<FeatureContext>();
export const isLocalUpdateBusy = (context: FeatureContext): boolean => updating.has(context);

const BUILD_OUTPUT_KEEP = 64 * 1024;
/** Everything `vite build` (dist/web) reads: web/ imports shared/ and the packages; nothing else. */
const WEB_INPUTS = ['web', 'shared', 'vite.config.ts', 'package.json', 'package-lock.json', 'tsconfig.json'];

/**
 * What the staged build's tools may see of this process's environment: the OS basics npm, node and Electron need on
 * macOS and Windows (Windows breaks without SystemRoot/APPDATA/USERPROFILE), proxies and CA settings, and the
 * packaging knobs. Never the server's own settings (PORT, data folder, MYBOT_*, ELECTRON_RUN_AS_NODE).
 */
const BUILD_ENV = /^(PATH|PATHEXT|HOME|USER|LOGNAME|SHELL|LANG|LC_ALL|TMPDIR|TEMP|TMP|SystemRoot|SystemDrive|windir|ComSpec|APPDATA|LOCALAPPDATA|USERPROFILE|HOMEDRIVE|HOMEPATH|ProgramData|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|CommonProgramFiles|CommonProgramFiles\(x86\)|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|PROCESSOR_ARCHITEW6432|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|npm_config_\w+|ELECTRON_MIRROR|ELECTRON_CONFIG_CACHE|ELECTRON_GET_USE_PROXY|MYBOT_BUILD_PYTHON|MYBOT_BUILD_CACHE|AGENT_DESK_APT_MIRROR)$/i;
export function buildEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => value !== undefined && BUILD_ENV.test(key)));
}

/** Earlier builds' staging folders pile up (hundreds of MB each); only `<checkout>/.local-update/local-update-*` goes, and nothing when that folder does not exist. */
export async function clearStaging(root: string): Promise<void> {
  const parent = path.join(root, '.local-update');
  const names = await readdir(parent).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
  for (const name of names) {
    if (!name.startsWith('local-update-')) continue;
    // A folder that stays locked (Windows antivirus, an open handle) only costs disk: warn and go on instead of failing the update.
    await rm(path.join(parent, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      .catch((error: Error) => console.warn(`Could not remove old update folder ${name}: ${error.message}`));
  }
}

/**
 * npm is npm.cmd on Windows, which Node runs only through a shell (CVE-2024-27980). The shell gets one command line with
 * arguments containing spaces or quotes quoted here: Node would only concatenate an args array (DEP0190).
 */
function spawnStep(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const options = { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' };
  if (process.platform !== 'win32' || path.isAbsolute(command)) return spawn(command, args, options);
  const line = [command, ...args].map(arg => /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg).join(' ');
  return spawn(line, { ...options, shell: true });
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
  if ((budget.monthlyTokens !== null && usage.tokens >= budget.monthlyTokens) || (budget.monthlyUsd !== null && usage.cost >= budget.monthlyUsd)) throw new FeatureError(429, '이번 달 사용 한도에 도달했습니다. 앱에 설정된 월간 한도이며 AI 구독 한도와는 무관합니다.');
}

function withDefaults(value: Partial<Preferences> | null | undefined, base: Preferences = defaultPreferences): Preferences {
  const p = value && typeof value === 'object' ? value : {};
  return { ...base, ...p, notifications: { ...base.notifications, ...p.notifications }, sound: { ...base.sound, ...p.sound }, standby: { ...base.standby, ...p.standby }, budget: { ...base.budget, ...p.budget }, initiative: { ...base.initiative, ...p.initiative } };
}

function validate(value: unknown): Preferences {
  const p = value as Preferences;
  if (!p || !['system', 'light', 'dark'].includes(p.theme) || !['ko', 'en'].includes(p.locale)) throw new FeatureError(400, '테마 또는 언어 값이 올바르지 않음');
  for (const key of ['enabled', 'completed', 'approval', 'badge'] as const) if (typeof p.notifications?.[key] !== 'boolean') throw new FeatureError(400, '알림 설정 값이 올바르지 않음');
  if (typeof p.sound?.enabled !== 'boolean') throw new FeatureError(400, '알림음 설정 값이 올바르지 않음');
  for (const key of ['quickChatShortcut', 'captureShortcut'] as const) {
    if (typeof p[key] !== 'string' || p[key].length > 100 || (p[key] && !shortcutPattern.test(p[key]))) throw new FeatureError(400, '단축키 형식 오류 (예: CommandOrControl+Shift+Space) · 비우면 사용 안 함');
  }
  if (p.quickChatShortcut && p.captureShortcut && shortcutKey(p.quickChatShortcut) === shortcutKey(p.captureShortcut)) throw new FeatureError(400, '빠른 대화와 화면 캡처 단축키는 서로 달라야 함');
  if (typeof p.spellCheck !== 'boolean' || typeof p.hardwareAcceleration !== 'boolean') throw new FeatureError(400, '맞춤법 검사 또는 하드웨어 가속 설정 값이 올바르지 않음');
  if (typeof p.standby?.openAtLogin !== 'boolean' || typeof p.standby.keepAwake !== 'boolean') throw new FeatureError(400, '상시 실행 설정 값이 올바르지 않음');
  if (typeof p.timezone !== 'string' || (p.timezone && !isValidTimezone(p.timezone))) throw new FeatureError(400, '시간대 형식 오류 (예: Asia/Seoul) · 비우면 OS 설정 사용');
  for (const key of ['monthlyUsd', 'monthlyTokens'] as const) if (p.budget?.[key] !== null && (typeof p.budget?.[key] !== 'number' || !Number.isFinite(p.budget[key]) || p.budget[key]! < 0)) throw new FeatureError(400, '한도는 0 이상의 숫자 또는 빈 값이어야 함');
  const initiative = p.initiative;
  const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (typeof initiative?.checkins !== 'boolean' || (initiative.botId !== null && (typeof initiative.botId !== 'string' || !initiative.botId)) || !Array.isArray(initiative.times) || initiative.times.length !== 2 || !initiative.times.every(item => typeof item === 'string' && time.test(item)) || initiative.times[0] === initiative.times[1]) throw new FeatureError(400, '제안 확인 설정 값이 올바르지 않음 (시각 두 개는 HH:MM 형식이고 서로 달라야 함)');
  return {
    theme: p.theme, locale: p.locale,
    notifications: { enabled: p.notifications.enabled, completed: p.notifications.completed, approval: p.notifications.approval, badge: p.notifications.badge },
    sound: { enabled: p.sound.enabled },
    quickChatShortcut: p.quickChatShortcut, captureShortcut: p.captureShortcut, spellCheck: p.spellCheck, timezone: p.timezone, hardwareAcceleration: p.hardwareAcceleration,
    standby: { openAtLogin: p.standby.openAtLogin, keepAwake: p.standby.keepAwake },
    budget: { monthlyUsd: p.budget.monthlyUsd, monthlyTokens: p.budget.monthlyTokens },
    initiative: { checkins: initiative.checkins, botId: initiative.botId, times: [...initiative.times].sort() as [string, string] },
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
    const turnId = typeof req.query.turnId === 'string' ? req.query.turnId : undefined;
    const submission = turnId ? context.submission(turnId) : undefined;
    const source = submission?.source === 'user' || submission?.source === 'routine' || submission?.source === 'mail' ? submission.source : 'other';
    res.json({
      enabled: row ? !!row.enabled : true,
      bot: cleanTitle(context.store.get(req.params.sessionId)?.title),
      source,
      routine: source === 'routine' ? submission?.label ?? null : null,
      mail: turnId ? mailRequest(req.params.sessionId, turnId) : null,
      approval: typeof req.query.tool === 'string' ? context.tools.get(req.query.tool)?.title ?? req.query.tool : null,
    });
  }));
  context.app.put('/api/preferences/notifications/:sessionId', route((req, res) => {
    requireSession(context, req.params.sessionId);
    if (typeof req.body?.enabled !== 'boolean') throw new FeatureError(400, '알림 사용 여부는 켬/끔 값이어야 함');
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
  const managed = repackage && isPackagedApp();
  let installedBase: string | undefined;
  let releaseHead: string | undefined;
  const packagedMessage = '소스 폴더 없이 설치된 앱 → 앱 안에서 업데이트 불가 (저장소에서 만든 앱만 가능)';
  let child: ChildProcess | undefined;
  let status: LocalUpdateStatus = { state: 'unchecked', version: 'unknown', message: root ? '아직 확인하지 않음' : packagedMessage, restartRequired: false };
  let stagedDirectory: string | undefined;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  const fingerprint = (build: boolean, directory = root!) => hashTree(directory, build);
  // The stamp of the build this process was started from. `dist/` can be rebuilt underneath a running app (by hand or by
  // a staged update), so only this boot-time record says whether the app the user is looking at matches the checkout.
  const running = readFile(path.join(installed, STAMP), 'utf8').then(text => JSON.parse(text) as Partial<BuildStamp>, () => undefined);
  async function localVersion(): Promise<string> {
    const metadata: unknown = JSON.parse(await readFile(path.join(managed ? installed : root ?? installed, 'package.json'), 'utf8'));
    if (!metadata || typeof metadata !== 'object' || !('version' in metadata) || typeof metadata.version !== 'string') throw new FeatureError(500, '앱 버전 정보를 찾을 수 없음');
    return metadata.version;
  }
  function stopBuild(): void {
    if (!child) return;
    try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); else if (child.pid && process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }); else child.kill('SIGKILL'); }
    catch { /* Build already exited. */ }
  }
  let checking: Promise<LocalUpdateStatus> | undefined;
  const shutdown = new AbortController();
  async function inspectChannel(directory: string, fetch: boolean) {
    if (managed && !releaseHead) {
      const { base } = JSON.parse(await readFile(path.join(installed, 'source.json'), 'utf8'));
      if (typeof base !== 'string' || !/^[a-f0-9]{40}$/.test(base)) throw new Error('앱의 업데이트 기준 커밋을 확인할 수 없습니다.');
      installedBase = releaseHead = base;
    }
    if (options.run) return devChannel(directory, { fetch, run: options.run });
    return checkChannel(directory, fetch, AbortSignal.any([shutdown.signal, AbortSignal.timeout(120_000)]), { base: releaseHead });
  }
  /** Notify windows on a changed result, not just a changed timestamp. */
  const summary = (value: LocalUpdateStatus) => JSON.stringify([value.state, value.message, value.git && { ...value.git, error: undefined }]);
  /**
   * One check at a time; a timer tick and a button press share it. Open windows reload the status only on 'local-update',
   * so every check that changes what they show announces it, whichever path ran it.
   */
  function check(): Promise<LocalUpdateStatus> {
    if (!checking) {
      const before = summary(status);
      checking = checkNow().catch(error => {
        if (!shutdown.signal.aborted && root && !updating.has(context) && status.state !== 'ready') {
          status = { state: 'check-failed', version: status.version, restartRequired: false,
            message: `업데이트 확인 실패: ${error instanceof Error ? error.message : String(error)}` };
        }
        throw error;
      }).finally(() => {
        checking = undefined;
        if (summary(status) !== before) context.changed('local-update');
      });
    }
    return checking;
  }
  async function checkNow(): Promise<LocalUpdateStatus> {
    if (updating.has(context)) return status;
    if (!root) throw new FeatureError(409, packagedMessage);
    const git = await inspectChannel(root, true) ?? undefined;
    if (updating.has(context)) return status;
    if (git?.error && (managed || !git.behind)) throw new Error(git.error);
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
    // A dev-built package can contain work beyond its latest published tree. Only an actual
    // release change is an update; a pulled but not yet installed release must still be retried.
    const current = !incoming && (managed ? !!installedBase && git?.head === installedBase : saved?.source === sourceFingerprint);
    const message = incoming ? `원격 ${git?.branch}에 새 커밋 ${incoming}개가 있습니다.`
      : current ? (managed ? '최신 배포 버전입니다.' : '실행 중인 앱이 이 소스로 빌드됐습니다.')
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
    if (status.state !== 'ready' || !stagedDirectory) throw new FeatureError(409, '먼저 빌드해야 함');
    if (updating.has(context) || context.store.list().some(session => context.isBusy(session.id))) throw new FeatureError(409, UPDATE_BUSY_MESSAGE);
    updating.add(context);
    try {
      if (await fingerprint(false) !== status.sourceFingerprint) throw new FeatureError(409, '빌드 후 소스가 바뀜 → 다시 빌드한 뒤 재시작');
      if (await fingerprint(true, stagedDirectory) !== status.buildFingerprint) throw new FeatureError(409, '준비된 빌드가 바뀜 → 다시 빌드한 뒤 재시작');
      clearTimeout(restartTimer);
      restartTimer = setTimeout(() => updating.delete(context), 30_000);
      res.json({ stagedDirectory });
    } catch (error) { updating.delete(context); throw error; }
  }));
  context.app.post('/api/preferences/update/apply', route(async (req, res) => {
    if (req.body?.confirm !== true) throw new FeatureError(400, '빌드 확인이 필요함');
    if (!root) throw new FeatureError(409, packagedMessage);
    if (updating.has(context) || context.store.list().some(session => context.isBusy(session.id))) throw new FeatureError(409, UPDATE_BUSY_MESSAGE);
    updating.add(context);
    // Only fast-forward to a CI-passed release.
    let git: DevChannel | null = null;
    let builtHead: string | undefined;
    try {
      if (checking) await checking;
      git = await inspectChannel(root, true);
      if (git?.blocked) throw new FeatureError(409, git.blocked);
      if (managed && git?.error) throw new FeatureError(409, git.error);
      if (managed && installedBase && git?.head === installedBase && !git.behind) {
        throw new FeatureError(409, '이미 최신 배포 버전입니다.');
      }
      if ((managed || (git?.following && git.behind)) && git?.ci !== 'success') {
        throw new FeatureError(409, `원격 main의 CI 결과를 확인하지 못했습니다(${git?.ci ?? 'unknown'}). 통과한 커밋만 받습니다.`);
      }
      // The commit the running build was made from, when it is a clean build of HEAD: its web bundle may be reused.
      if (git?.head && !git.dirty && (await running)?.source === await fingerprint(false)) builtHead = git.head;
      if (git?.following && git.behind > 0 && git.remote) {
        try { await pullChannel(root, git.remote, options.run); }
        catch (error) { throw new FeatureError(409, `원격 ${git.branch}을 받지 못했습니다: ${error instanceof Error ? error.message : String(error)}`); }
        if (managed) releaseHead = git.remote;
        git = await inspectChannel(root, false);
      }
    } catch (error) { updating.delete(context); throw error; }
    status = { ...status, state: 'building', message: '빌드 중 (실행 중인 앱은 변경되지 않음)', restartRequired: false, ...(git ? { git } : {}) };
    try {
      status.version = await localVersion();
      const source = await fingerprint(false);
      const lock = await lockHash(root);
      // package-lock.json changed since the running build: the staged build installs its own node_modules (the desktop
      // moves them into the checkout on restart). Unknown (a build from before locks were recorded): keep the checkout's.
      const saved = await running;
      const install = (Boolean(saved?.lock) && saved?.lock !== lock)
        || (managed && !await lstat(path.join(root, 'node_modules')).then(info => info.isDirectory(), () => false));
      // Staged builds live in the checkout, not in the data folder: they are build output, not user data.
      await clearStaging(root);
      await mkdir(path.join(root, '.local-update'), { recursive: true });
      const staging = stagedDirectory = await mkdtemp(path.join(root, '.local-update', 'local-update-'));
      for (const entry of SOURCE_ENTRIES) await cp(path.join(root, entry), path.join(staging, entry), { recursive: true, filter: async sourcePath => !(await lstat(sourcePath)).isSymbolicLink() });
      // A junction needs no Developer Mode or admin rights on Windows, unlike a directory symlink.
      if (!install) await symlink(path.join(root, 'node_modules'), path.join(staging, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      // The web bundle (vite, most of the build time) is copied from the running build when nothing it is built from
      // changed since: the running build is intact (its stamp's hash) and no input differs between its commit and HEAD.
      const reuseWeb = builtHead !== undefined && !install && saved?.build !== undefined && saved.build === await fingerprint(true, installed).catch(() => undefined)
        // A diff git cannot answer (the commit is gone from the history) counts as changed.
        && !(await (options.run ?? runCommand)('git', ['diff', '--name-only', builtHead, 'HEAD', '--', ...WEB_INPUTS], root).catch(() => 'unknown')).trim();
      if (reuseWeb) await cp(path.join(installed, 'dist', 'web'), path.join(staging, 'dist', 'web'), { recursive: true });
      const npm = options.npm ?? ['npm'];
      const environment = buildEnvironment();
      const steps: { command: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
      if (install) steps.push({ command: npm[0]!, args: [...npm.slice(1), 'ci', '--include=dev', '--no-audit', '--no-fund'], env: environment });
      // Bundles only: the type check is CI's, and a release reaches this PC only after CI passed.
      steps.push({ command: npm[0]!, args: [...npm.slice(1), 'run', reuseWeb ? 'build:node' : 'build:bundles'], env: { ...environment, NODE_ENV: 'production' } });
      // The Windows folder app from the staged build (system Node; its CA store for corporate proxies): only the app
      // layer when Electron, the packages and the Python are unchanged, else the whole folder app (the bundled Python is
      // still reused when its pins are unchanged; the desktop carries the loaded bot images over).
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
          status = { ...status, state: 'ready', sourceFingerprint: source, buildFingerprint: build, message: '빌드 완료 → 데스크탑 앱에서 설치 후 재시작 (실행 중인 앱은 변경되지 않음)', restartRequired: true };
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
    } catch (error) { updating.delete(context); status = { ...status, state: 'failed', message: '빌드를 시작하지 못함' }; throw error; }
  }));
  // Background check: a new pushed commit or a finished CI run shows up in the app without pressing anything.
  const interval = options.updateIntervalMs ?? 0;
  const tick = () => {
    if (updating.has(context) || !root) return;
    void check().catch(error => { if (!shutdown.signal.aborted) console.warn('[update-check]', (error as Error).message); });
  };
  const first = interval ? setTimeout(tick, 5_000) : undefined;
  const timer = interval ? setInterval(tick, interval) : undefined;
  first?.unref?.(); timer?.unref?.();
  return { close() { shutdown.abort(); unsubscribe(); clearTimeout(restartTimer); clearTimeout(first); clearInterval(timer); stopBuild(); updating.delete(context); } };
}
