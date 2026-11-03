import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService, type LocalTool, type ToolContext, type ToolResult } from './feature-context.js';
import { uploadFile } from './files.js';
import { resourcePath } from './resources.js';
import type { NativeAppControl, NativeAppDecision, NativeAppEntry, NativeAppGrant, NativeAppsStatus, NativeHelperStatus, NativePermissionKind, NativePermissions } from '../shared/native-apps.js';

/* ---------------------------------------------------------------- helper process */

export const helperBuildCommand = 'bash native/macos-computer/build.sh';
export const helperBundleName = 'MyBotComputerUse.app';
export class NativeHelperError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
export interface NativeHelper {
  request(method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Record<string, unknown>>;
  status(): NativeHelperStatus;
  /** Stops the process; the next request starts a fresh one (needed after Screen Recording grants). */
  restart(): void;
  close(): void;
}

export function defaultHelperBundle(): string {
  const packaged = process.env.MYBOT_HELPERS_DIR ? path.join(process.env.MYBOT_HELPERS_DIR, helperBundleName) : '';
  return packaged && existsSync(packaged) ? packaged : resourcePath('dist', 'helpers', helperBundleName);
}

/** Long-lived JSON-lines stdio helper. Requests are answered in order; a timed-out helper is killed. */
export function createProcessHelper(bundle = defaultHelperBundle()): NativeHelper {
  const executable = path.join(bundle, 'Contents/MacOS/MyBotComputerUse');
  let child: ChildProcessWithoutNullStreams | undefined;
  let buffer = '';
  let failure = '';
  let closed = false;
  const waiting = new Map<string, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
  const rejectAll = (message: string) => { for (const [id, entry] of waiting) { waiting.delete(id); entry.reject(new NativeHelperError('helper_exited', message)); } };
  const stop = () => { const current = child; child = undefined; buffer = ''; current?.kill('SIGTERM'); rejectAll('My-bot Computer Use helper stopped.'); };
  const start = () => {
    if (closed) throw new FeatureError(503, 'Mac 앱 제어를 종료하는 중입니다.');
    if (process.platform !== 'darwin') throw new FeatureError(501, 'Mac 앱 제어는 macOS에서만 사용할 수 있습니다.');
    if (!existsSync(executable)) throw new FeatureError(503, `Mac 앱 제어 도우미가 빌드되지 않았습니다. 먼저 실행하세요: ${helperBuildCommand}`);
    // Minimal environment: provider keys and other secrets in process.env never reach the helper.
    const spawned = spawn(executable, [], { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: homedir(), LANG: process.env.LANG || 'en_US.UTF-8' } });
    child = spawned; failure = '';
    spawned.stdout.setEncoding('utf8');
    spawned.stdout.on('data', (chunk: string) => {
      if (child !== spawned) return;
      buffer += chunk;
      if (buffer.length > 64 * 1024 * 1024) { failure = 'Helper response exceeded 64 MiB.'; stop(); return; }
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        let message: { id?: unknown; ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
        try { message = JSON.parse(line); } catch { continue; }
        const entry = typeof message.id === 'string' ? waiting.get(message.id) : undefined;
        if (!entry) continue;
        waiting.delete(message.id as string);
        if (message.ok === true && message.result && typeof message.result === 'object') entry.resolve(message.result as Record<string, unknown>);
        else entry.reject(new NativeHelperError(String(message.error?.code ?? 'failed'), String(message.error?.message ?? 'Helper request failed.').slice(0, 1000)));
      }
    });
    spawned.stderr.on('data', (chunk: Buffer) => { failure = chunk.toString('utf8').slice(-500); });
    spawned.on('error', error => { if (child === spawned) { failure = error.message; stop(); } });
    spawned.on('exit', (code, signal) => { if (child === spawned) { if (code || signal) failure ||= `Helper exited (${code ?? signal}).`; child = undefined; buffer = ''; rejectAll('My-bot Computer Use helper exited.'); } });
    spawned.stdin.on('error', () => undefined);
  };
  return {
    request(method, params = {}, options = {}) {
      if (!child) start();
      const current = child!;
      const id = randomUUID();
      const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
      const timer = setTimeout(() => { if (waiting.delete(id)) { reject(new NativeHelperError('timeout', `Helper did not answer ${method} in time.`)); if (child === current) { failure = `Timed out on ${method}.`; stop(); } } }, options.timeoutMs ?? 20_000);
      const abort = () => { if (waiting.delete(id)) reject(new NativeHelperError('cancelled', 'Cancelled.')); };
      options.signal?.addEventListener('abort', abort, { once: true });
      waiting.set(id, { resolve, reject });
      current.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      if (options.signal?.aborted) abort();
      return promise.finally(() => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); });
    },
    status() {
      if (process.platform !== 'darwin') return { state: 'unsupported', path: bundle, detail: 'macOS only.', buildCommand: helperBuildCommand };
      if (!existsSync(executable)) return { state: 'missing', path: bundle, detail: 'Helper is not built.', buildCommand: helperBuildCommand };
      return { state: child ? 'running' : failure ? 'failed' : 'stopped', path: bundle, detail: failure, buildCommand: helperBuildCommand };
    },
    restart: stop,
    close() { closed = true; stop(); },
  };
}

/* ---------------------------------------------------------------- policy */

interface BlockGroup { category: string; exact: string[]; prefixes: string[] }
/** Apps that can run shell commands or scripts, hold credentials, change security settings, or are My-bot itself. */
export const blockedApps: readonly BlockGroup[] = [
  { category: '터미널', exact: ['com.apple.terminal', 'net.kovidgoyal.kitty', 'org.alacritty', 'io.alacritty', 'com.github.wez.wezterm', 'com.mitchellh.ghostty', 'co.zeit.hyper'], prefixes: ['com.googlecode.iterm2', 'dev.warp.'] },
  { category: '스크립트/자동화', exact: ['com.apple.scripteditor2', 'com.apple.automator', 'com.apple.shortcuts'], prefixes: ['com.apple.scripteditor', 'com.apple.automator.'] },
  { category: '비밀번호 관리자', exact: ['com.bitwarden.desktop', 'org.keepassxc.keepassxc', 'com.apple.keychainaccess', 'com.apple.passwords'], prefixes: ['com.1password.', 'com.agilebits.'] },
  { category: '시스템 설정/인증', exact: ['com.apple.systempreferences', 'com.apple.settings', 'com.apple.securityagent', 'com.apple.localauthentication.uiagent'], prefixes: ['com.apple.systempreferences.', 'com.apple.settings.'] },
  { category: 'My-bot 자신', exact: ['com.github.electron'], prefixes: ['local.my-bot.'] },
];
export function blockedReason(bundleId: string): string | undefined {
  const id = bundleId.trim().toLowerCase();
  for (const group of blockedApps) if (group.exact.includes(id) || group.prefixes.some(prefix => id.startsWith(prefix))) return group.category;
  return undefined;
}

const leaseMs = 15 * 60_000;
const contestedMs = 2 * 60_000;

interface Target {
  id: string; sessionId: string; bundleId: string; key: string; name: string; pid: number; launchedAt: number;
  consent: 'allow' | 'once'; startedAt: string; lastActionAt: number; lastAction: string; busy: number; stop: AbortController;
}
interface AppRecord { bundleId: string; name: string; pid?: number; launchedAt?: number; running: boolean; names: string[] }

const str = (value: unknown, name: string, max = 4096): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new FeatureError(400, `${name} must be a non-empty string.`);
  return value;
};
const int = (value: unknown, name: string, min: number, max: number, fallback?: number): number => {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new FeatureError(400, `${name} must be an integer between ${min} and ${max}.`);
  return value;
};
const num = (value: unknown, name: string, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new FeatureError(400, `${name} must be a number between ${min} and ${max}.`);
  return value;
};
const optionalEnum = <T extends string>(value: unknown, name: string, values: readonly T[]): T | undefined => {
  if (value === undefined) return undefined;
  if (!values.includes(value as T)) throw new FeatureError(400, `${name} must be one of ${values.join(', ')}.`);
  return value as T;
};
const text = (value: string): ToolResult => ({ content: [{ type: 'text', text: value }] });
const settingsUrl: Record<NativePermissionKind, string> = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screenRecording: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
};
const permissionKind = (value: unknown): NativePermissionKind => {
  if (value !== 'accessibility' && value !== 'screenRecording') throw new FeatureError(400, 'kind must be accessibility or screenRecording.');
  return value;
};

export interface NativeAppsOptions { helper?: NativeHelper; platform?: NodeJS.Platform; openUrl?(url: string): Promise<void> }

export function installNativeApps(context: FeatureContext, options: NativeAppsOptions = {}): FeatureService {
  const helper = options.helper ?? createProcessHelper();
  const supported = (options.platform ?? process.platform) === 'darwin';
  const openUrl = options.openUrl ?? (url => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    execFile('/usr/bin/open', [url], error => error ? reject(error) : resolve());
    return promise;
  });
  const db = context.store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS native_app_grants(session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, bundle_id TEXT NOT NULL, name TEXT NOT NULL, decision TEXT NOT NULL CHECK(decision IN ('allow','refuse')), updated_at TEXT NOT NULL, PRIMARY KEY(session_id, bundle_id));
    CREATE TABLE IF NOT EXISTS native_app_settings(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, save_screenshots INTEGER NOT NULL DEFAULT 0);`);
  let active: Target | undefined;
  let generation = 0;
  let closing = false;

  const decisionFor = (sessionId: string, bundleId: string): NativeAppDecision => {
    const row = db.prepare('SELECT decision FROM native_app_grants WHERE session_id=? AND bundle_id=?').get(sessionId, bundleId.toLowerCase()) as { decision: NativeAppDecision } | undefined;
    return row?.decision ?? 'ask';
  };
  const grants = (sessionId: string): NativeAppGrant[] => (db.prepare('SELECT bundle_id,name,decision,updated_at FROM native_app_grants WHERE session_id=? ORDER BY name').all(sessionId) as { bundle_id: string; name: string; decision: NativeAppDecision; updated_at: string }[])
    .map(row => ({ bundleId: row.bundle_id, name: row.name, decision: row.decision, updatedAt: row.updated_at }));
  const saveScreenshots = (sessionId: string) => Boolean((db.prepare('SELECT save_screenshots FROM native_app_settings WHERE session_id=?').get(sessionId) as { save_screenshots: number } | undefined)?.save_screenshots);
  const notify = (sessionId?: string) => { if (!closing) context.changed('native-apps', sessionId); };
  const release = (reason: string) => {
    const target = active;
    if (!target) return;
    active = undefined; generation++;
    target.stop.abort(new FeatureError(409, reason));
    notify(target.sessionId);
  };
  const selfPids = new Set([process.pid, process.ppid]);
  const refuseBlocked = (bundleId: string, pid?: number) => {
    const category = blockedReason(bundleId);
    if (category) throw new FeatureError(403, `${bundleId} is blocked for computer use (${category}). Choose a different app.`);
    if (pid !== undefined && selfPids.has(pid)) throw new FeatureError(403, 'My-bot itself cannot be controlled.');
  };
  const control = (): NativeAppControl | null => active ? {
    sessionId: active.sessionId, sessionTitle: context.store.get(active.sessionId)?.title ?? '', bundleId: active.bundleId, name: active.name, pid: active.pid,
    startedAt: active.startedAt, lastActionAt: new Date(active.lastActionAt).toISOString(), lastAction: active.lastAction, busy: active.busy > 0,
  } : null;
  const helperCall = async (method: string, params: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number) => {
    try { return await helper.request(method, params, { signal, timeoutMs }); }
    catch (error) {
      if (error instanceof FeatureError) throw error;
      if (!(error instanceof NativeHelperError)) throw new FeatureError(502, 'Mac 앱 제어 도우미 요청에 실패했습니다.');
      if (error.code === 'target_stale') release('Target app exited or changed.');
      const status = error.code === 'permission' ? 412 : error.code === 'invalid' ? 400 : error.code === 'target_stale' || error.code === 'stale' ? 409 : error.code === 'cancelled' ? 409 : 422;
      const hint = error.code === 'permission' ? ' Ask the user to grant it in My-bot → 이 Mac 앱 panel (System Settings → Privacy & Security).' : error.code === 'target_stale' ? ' Call computer_resolve_app again.' : '';
      throw new FeatureError(status, `${error.message}${hint}`);
    }
  };
  const permissions = async (): Promise<NativePermissions | null> => {
    if (!supported || helper.status().state === 'missing') return null;
    try {
      const value = await helper.request('permissions', {}, { timeoutMs: 8000 });
      return { accessibility: value.accessibility === true, screenRecording: value.screenRecording === true, attribution: value.attribution === 'helper' ? 'helper' : 'inherited' };
    } catch { return null; }
  };
  const catalog = async (launchable: boolean): Promise<AppRecord[]> => {
    const value = await helperCall('apps', { launchable }, undefined, 20_000);
    const records = new Map<string, AppRecord>();
    const namesOf = (item: Record<string, unknown>, name: string) => [...new Set([name, typeof item.fileName === 'string' ? item.fileName : ''].filter(Boolean))];
    for (const item of (Array.isArray(value.running) ? value.running : []) as Record<string, unknown>[]) {
      if (typeof item.bundleId !== 'string' || !item.bundleId || typeof item.pid !== 'number') continue;
      const key = item.bundleId.toLowerCase();
      if (records.has(key)) continue; // First instance wins; multiple instances of one bundle are rare.
      const name = typeof item.name === 'string' && item.name ? item.name : item.bundleId;
      records.set(key, { bundleId: item.bundleId, name, pid: item.pid, launchedAt: typeof item.launchedAt === 'number' ? item.launchedAt : 0, running: true, names: namesOf(item, name) });
    }
    for (const item of (Array.isArray(value.launchable) ? value.launchable : []) as Record<string, unknown>[]) {
      if (typeof item.bundleId !== 'string' || !item.bundleId) continue;
      const key = item.bundleId.toLowerCase(), name = typeof item.name === 'string' && item.name ? item.name : item.bundleId;
      const existing = records.get(key);
      // Localized display names ("텍스트 편집기") and bundle file names ("TextEdit") both resolve.
      if (existing) { for (const alias of namesOf(item, name)) if (!existing.names.includes(alias)) existing.names.push(alias); }
      else records.set(key, { bundleId: item.bundleId, name, running: false, names: namesOf(item, name) });
    }
    return [...records.values()];
  };
  const entry = (sessionId: string, record: AppRecord): NativeAppEntry => ({
    bundleId: record.bundleId, name: record.name, running: record.running, ...(record.pid ? { pid: record.pid } : {}),
    ...(blockedReason(record.bundleId) || (record.pid && selfPids.has(record.pid)) ? { blocked: blockedReason(record.bundleId) ?? 'My-bot 자신' } : {}),
    decision: decisionFor(sessionId, record.bundleId),
  });

  /** Every bound action re-validates the exact target before anything reaches the helper. */
  const bound = async (input: Record<string, unknown>, scope: ToolContext): Promise<Target> => {
    if (closing) throw new FeatureError(503, 'Mac 앱 제어를 종료하는 중입니다.');
    requireSession(context, scope.sessionId);
    const targetId = str(input.target_id, 'target_id', 200), pid = int(input.pid, 'pid', 1, 2 ** 31 - 1);
    const target = active;
    if (!target || target.id !== targetId || target.sessionId !== scope.sessionId || target.pid !== pid) throw new FeatureError(409, 'Stale or unknown target. Call computer_resolve_app to obtain a current target_id.');
    if (Date.now() - target.lastActionAt > leaseMs) { release('Control lease expired.'); throw new FeatureError(409, 'The target expired after inactivity. Call computer_resolve_app again.'); }
    try { refuseBlocked(target.bundleId, target.pid); } catch (error) { release('Blocked app.'); throw error; }
    const decision = decisionFor(scope.sessionId, target.key);
    if (decision === 'refuse' || target.consent === 'allow' && decision !== 'allow') { release('App access was revoked.'); throw new FeatureError(403, 'The user revoked access to this app.'); }
    const info = await helperCall('processInfo', { pid }, scope.signal, 8000);
    if (active !== target) throw new FeatureError(409, 'Control was stopped by the user.');
    if (info.running !== true || typeof info.bundleId !== 'string' || info.bundleId.toLowerCase() !== target.key || Math.abs(Number(info.launchedAt) - target.launchedAt) > 1) {
      release('Target app exited or relaunched.');
      throw new FeatureError(409, 'The target app exited or was relaunched. Call computer_resolve_app again.');
    }
    return target;
  };
  const act = async (input: Record<string, unknown>, scope: ToolContext, action: string, work: (target: Target, params: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>): Promise<ToolResult> => {
    const target = await bound(input, scope);
    const signal = AbortSignal.any([scope.signal, target.stop.signal]);
    target.busy++; target.lastActionAt = Date.now(); target.lastAction = action; notify(target.sessionId);
    try {
      signal.throwIfAborted();
      const result = await work(target, { pid: target.pid, bundleId: target.bundleId, launchedAt: target.launchedAt }, signal);
      if (target.stop.signal.aborted) throw new FeatureError(409, 'Control was stopped by the user; the last action may have completed.');
      return result;
    } catch (error) {
      if (signal.aborted && !(error instanceof FeatureError)) throw new FeatureError(409, 'Control was stopped or cancelled.');
      throw error;
    } finally { target.busy--; if (active === target) target.lastActionAt = Date.now(); notify(target.sessionId); }
  };

  const targetProperties = { pid: { type: 'integer', description: 'pid from computer_resolve_app.' }, target_id: { type: 'string', description: 'target_id from computer_resolve_app.' } };
  const windowProperty = { window_id: { type: 'integer', description: 'Window from the latest computer_screenshot/computer_app_state; defaults to the frontmost window of the target app.' } };
  const pointProperties = { x: { type: 'number', description: 'Pixels in the latest computer_screenshot of the window.' }, y: { type: 'number' }, ...windowProperty };
  const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', additionalProperties: false, properties: { ...targetProperties, ...properties }, required: ['pid', 'target_id', ...required] });
  const modifiers = { type: 'array', maxItems: 5, items: { enum: ['cmd', 'shift', 'option', 'control', 'fn'] } };
  const point = (input: Record<string, unknown>) => {
    const params: Record<string, unknown> = {};
    if (input.element_id !== undefined) params.elementId = str(input.element_id, 'element_id', 40);
    else { params.x = num(input.x, 'x', 0, 20000); params.y = num(input.y, 'y', 0, 20000); }
    if (input.window_id !== undefined) params.windowId = int(input.window_id, 'window_id', 1, 2 ** 32 - 1);
    return params;
  };
  const mods = (input: Record<string, unknown>) => {
    if (input.modifiers === undefined) return [];
    if (!Array.isArray(input.modifiers) || input.modifiers.length > 5 || input.modifiers.some(item => !['cmd', 'shift', 'option', 'control', 'fn'].includes(item))) throw new FeatureError(400, 'modifiers must list cmd, shift, option, control, or fn.');
    return input.modifiers as string[];
  };
  const done = (summary: string, target: Target) => text(`${summary} (${target.name}, pid ${target.pid}).`);

  const formatState = (target: Target, state: Record<string, unknown>): string => {
    const lines = [`App: ${target.name} (${target.bundleId}, pid ${target.pid})`];
    for (const window of (Array.isArray(state.windows) ? state.windows : []) as { windowId: number; title: string; frame: { x: number; y: number; width: number; height: number } }[]) {
      lines.push(`window ${window.windowId} "${window.title}" at ${Math.round(window.frame.x)},${Math.round(window.frame.y)} size ${Math.round(window.frame.width)}x${Math.round(window.frame.height)}`);
    }
    if (typeof state.focusedId === 'string') lines.push(`focused element: ${state.focusedId}`);
    lines.push('Elements (element_id role "title" [description] =value {global frame x,y,w,h} actions):');
    for (const node of (Array.isArray(state.nodes) ? state.nodes : []) as Record<string, unknown>[]) {
      const frame = node.frame as { x: number; y: number; width: number; height: number } | undefined;
      const parts = [`${'  '.repeat(Math.min(Number(node.depth) || 0, 20))}${node.id} ${node.role}${node.subrole ? `/${node.subrole}` : ''}`];
      if (node.title) parts.push(JSON.stringify(node.title));
      if (node.description) parts.push(`[${node.description}]`);
      if (node.secure) parts.push('(secure field, value hidden)');
      else if (node.value !== undefined && node.value !== '') parts.push(`=${JSON.stringify(node.value)}`);
      if (node.placeholder) parts.push(`placeholder=${JSON.stringify(node.placeholder)}`);
      if (node.identifier) parts.push(`#${node.identifier}`);
      if (node.enabled === false) parts.push('disabled');
      if (node.focused) parts.push('focused');
      if (node.selected) parts.push('selected');
      if (node.settable) parts.push('settable');
      if (frame) parts.push(`{${Math.round(frame.x)},${Math.round(frame.y)},${Math.round(frame.width)},${Math.round(frame.height)}}`);
      if (Array.isArray(node.actions) && node.actions.length) parts.push(`actions=${node.actions.join(',')}`);
      lines.push(parts.join(' '));
    }
    if (state.truncated) lines.push('(tree truncated; raise max_nodes/max_depth or act on a narrower area)');
    const output = lines.join('\n');
    return output.length > 120_000 ? `${output.slice(0, 120_000)}\n(output truncated)` : output;
  };

  const tools: LocalTool[] = [
    {
      name: 'computer_check_permissions', risk: 'read',
      description: 'Check whether native macOS app control ("This Mac — Apps") is ready: helper build, Accessibility and Screen Recording permission for "My-bot Computer Use", and the app this bot currently controls. Computer use drives one app at a time; full-screen control is not available.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      async execute(_input, scope) {
        requireSession(context, scope.sessionId);
        const granted = await permissions(), state = helper.status(), current = control();
        return text(JSON.stringify({
          helper: { state: state.state, ...(state.state === 'missing' ? { build: state.buildCommand } : {}) },
          permissions: granted, controlling: current && current.sessionId === scope.sessionId ? { app: current.name, bundle_id: current.bundleId, pid: current.pid } : null,
          otherBotControlling: !!current && current.sessionId !== scope.sessionId,
          note: granted && (!granted.accessibility || !granted.screenRecording) ? 'Missing permissions must be granted by the user in My-bot → 이 Mac 앱 panel; you cannot grant them.' : undefined,
        }, null, 2));
      },
    },
    {
      name: 'computer_apps', risk: 'read',
      description: 'List running regular macOS apps (with pid) and launchable installed apps, with blocked status and this bot\'s per-app consent (allow/ask/refuse). Blocked apps (terminals, script/automation tools, password managers, System Settings, My-bot) can never be controlled.',
      inputSchema: { type: 'object', additionalProperties: false, properties: { include_launchable: { type: 'boolean', default: true } } },
      async execute(input, scope) {
        requireSession(context, scope.sessionId);
        if (input.include_launchable !== undefined && typeof input.include_launchable !== 'boolean') throw new FeatureError(400, 'include_launchable must be boolean.');
        const records = await catalog(input.include_launchable !== false);
        const describe = (item: NativeAppEntry) => `${item.name} (${item.bundleId})${item.pid ? ` pid ${item.pid}` : ''}${item.blocked ? ` BLOCKED: ${item.blocked}` : ` consent=${item.decision}`}`;
        const entries = records.map(record => entry(scope.sessionId, record));
        const running = entries.filter(item => item.running), installed = entries.filter(item => !item.running).slice(0, 400);
        return text(`Running:\n${running.map(describe).join('\n') || '(none)'}\n\nInstalled, not running${installed.length === 400 ? ' (first 400)' : ''}:\n${installed.map(describe).join('\n') || '(none)'}`);
      },
    },
    {
      name: 'computer_resolve_app', risk: 'host',
      description: 'Bind this bot to ONE macOS app by name or bundle ID and get its target {scope:"app", bundle_id, pid, target_id}. Set launch:true to start it if not running. Requires the user\'s per-app consent (asked when not pre-allowed). Resolving another app replaces the previous target; old target_ids stop working.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['app'], properties: { app: { type: 'string', description: 'App name (e.g. "TextEdit") or bundle ID (e.g. "com.apple.TextEdit").' }, launch: { type: 'boolean', default: false } } },
      async execute(input, scope) {
        if (closing) throw new FeatureError(503, 'Mac 앱 제어를 종료하는 중입니다.');
        requireSession(context, scope.sessionId);
        const query = str(input.app, 'app', 200).trim().toLowerCase();
        if (input.launch !== undefined && typeof input.launch !== 'boolean') throw new FeatureError(400, 'launch must be boolean.');
        const records = await catalog(true);
        let matches = records.filter(record => record.bundleId.toLowerCase() === query);
        if (!matches.length) matches = records.filter(record => record.names.some(name => name.toLowerCase() === query));
        if (!matches.length) matches = records.filter(record => record.names.some(name => name.toLowerCase().includes(query)));
        if (!matches.length) throw new FeatureError(404, `No app matches "${input.app}". Use computer_apps to list apps.`);
        if (matches.length > 1) throw new FeatureError(409, `Several apps match: ${matches.slice(0, 10).map(record => `${record.name} (${record.bundleId})`).join(', ')}. Use the exact bundle ID.`);
        let record = matches[0];
        refuseBlocked(record.bundleId, record.pid);
        const claimed = () => {
          const holder = active;
          if (holder && holder.sessionId !== scope.sessionId && (holder.busy > 0 || Date.now() - holder.lastActionAt < contestedMs)) {
            throw new FeatureError(409, `Another bot ("${context.store.get(holder.sessionId)?.title ?? ''}") is controlling ${holder.name}. Wait, or ask the user to stop it.`);
          }
        };
        claimed();
        const decision = decisionFor(scope.sessionId, record.bundleId);
        if (decision === 'refuse') throw new FeatureError(403, `The user refused computer use of ${record.name} for this bot.`);
        if (decision === 'ask') {
          const consent = await context.approve({ sessionId: scope.sessionId, turnId: scope.turnId, tool: 'computer_app_consent', risk: 'host', signal: scope.signal, input: { action: 'use-app', app: record.name, bundle_id: record.bundleId, bot: context.store.get(scope.sessionId)?.title ?? '' } });
          if (!consent) throw new FeatureError(403, `The user did not allow computer use of ${record.name}.`);
        }
        scope.signal.throwIfAborted();
        requireSession(context, scope.sessionId);
        if (!record.running) {
          if (input.launch !== true) throw new FeatureError(409, `${record.name} is not running. Call again with launch:true to start it.`);
          const launched = await helperCall('launch', { bundleId: record.bundleId }, scope.signal, 30_000);
          if (typeof launched.pid !== 'number' || typeof launched.bundleId !== 'string' || launched.bundleId.toLowerCase() !== record.bundleId.toLowerCase()) throw new FeatureError(502, 'The app did not launch as expected.');
          record = { ...record, pid: launched.pid, launchedAt: Number(launched.launchedAt) || 0, running: true };
          refuseBlocked(record.bundleId, record.pid);
        }
        // Re-check after awaiting consent/launch: revocations or another bot may have intervened.
        const current = decisionFor(scope.sessionId, record.bundleId);
        if (current === 'refuse' || decision === 'allow' && current !== 'allow') throw new FeatureError(403, `Access to ${record.name} was revoked.`);
        claimed();
        if (closing) throw new FeatureError(503, 'Mac 앱 제어를 종료하는 중입니다.');
        release('Replaced by a new target.');
        const target: Target = {
          id: `${record.bundleId}:${++generation}:${randomBytes(12).toString('base64url')}`, sessionId: scope.sessionId, bundleId: record.bundleId, key: record.bundleId.toLowerCase(),
          name: record.name, pid: record.pid!, launchedAt: record.launchedAt ?? 0, consent: decision === 'allow' ? 'allow' : 'once',
          startedAt: new Date().toISOString(), lastActionAt: Date.now(), lastAction: 'resolve', busy: 0, stop: new AbortController(),
        };
        active = target; notify(scope.sessionId);
        return text(`Target bound: ${target.name} (${target.bundleId}), pid ${target.pid}.\ntarget: ${JSON.stringify({ scope: 'app', bundle_id: target.bundleId, pid: target.pid, target_id: target.id })}\nPass pid and target_id to every computer_* action. Start with computer_screenshot or computer_app_state. x/y coordinates are pixels of the latest computer_screenshot of the same window_id; prefer element_id from computer_app_state when available.`);
      },
    },
    {
      name: 'computer_app_state', risk: 'host',
      description: 'Accessibility tree summary (bounded) of the target app\'s windows: element_id, role, title, value (secure fields hidden), frame, and supported actions. element_ids are valid until the next computer_app_state call.',
      inputSchema: schema({ max_nodes: { type: 'integer', minimum: 10, maximum: 800, default: 250 }, max_depth: { type: 'integer', minimum: 1, maximum: 40, default: 14 }, include_menu_bar: { type: 'boolean', default: false } }),
      execute: (input, scope) => act(input, scope, 'state', async (target, params, signal) => {
        const state = await helperCall('state', { ...params, maxNodes: int(input.max_nodes, 'max_nodes', 10, 800, 250), maxDepth: int(input.max_depth, 'max_depth', 1, 40, 14), includeMenuBar: input.include_menu_bar === true }, signal, 30_000);
        return text(formatState(target, state));
      }),
    },
    {
      name: 'computer_screenshot', risk: 'host',
      description: 'Capture ONE window of the target app (never the full screen) as an image. Its pixel grid defines x/y for click/move/drag/scroll on that window_id. save:true also stores it in the workspace.',
      inputSchema: schema({ ...windowProperty, format: { enum: ['jpeg', 'png'], default: 'jpeg' }, max_dimension: { type: 'integer', minimum: 320, maximum: 2560, default: 1440 }, save: { type: 'boolean' } }),
      execute: (input, scope) => act(input, scope, 'screenshot', async (target, params, signal) => {
        const format = optionalEnum(input.format, 'format', ['jpeg', 'png'] as const) ?? 'jpeg';
        if (input.window_id !== undefined) params.windowId = int(input.window_id, 'window_id', 1, 2 ** 32 - 1);
        if (input.save !== undefined && typeof input.save !== 'boolean') throw new FeatureError(400, 'save must be boolean.');
        const shot = await helperCall('screenshot', { ...params, format, maxDimension: int(input.max_dimension, 'max_dimension', 320, 2560, 1440) }, signal, 20_000);
        if (typeof shot.data !== 'string' || typeof shot.mimeType !== 'string') throw new FeatureError(502, 'Helper returned no image.');
        const window = shot.window as { windowId: number; title: string } | undefined;
        let saved = '';
        if (input.save === true || input.save === undefined && saveScreenshots(scope.sessionId)) {
          requireSession(context, scope.sessionId);
          const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
          const name = `mac-${target.name.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 40) || 'app'}-${stamp}-${randomBytes(3).toString('hex')}.${format === 'png' ? 'png' : 'jpg'}`;
          await uploadFile(context.store.workspace(scope.sessionId), name, Buffer.from(shot.data, 'base64'));
          saved = ` Saved to workspace as ${name}.`;
        }
        return { content: [
          { type: 'text', text: `Screenshot of ${target.name} window ${window?.windowId ?? '?'} "${window?.title ?? ''}": ${shot.width}x${shot.height} px (scale ${Number(shot.scale).toFixed(3)} px/pt).${saved}` },
          { type: 'image', data: shot.data, mimeType: shot.mimeType },
        ] };
      }),
    },
    {
      name: 'computer_click', risk: 'host',
      description: 'Click inside the target app at screenshot pixel (x,y) of window_id, or at the center of element_id. Refused if another app\'s window covers the point.',
      inputSchema: schema({ ...pointProperties, element_id: { type: 'string' }, button: { enum: ['left', 'right', 'middle'], default: 'left' }, click_count: { type: 'integer', minimum: 1, maximum: 3, default: 1 }, modifiers }),
      execute: (input, scope) => act(input, scope, 'click', async (target, params, signal) => {
        const button = optionalEnum(input.button, 'button', ['left', 'right', 'middle'] as const) ?? 'left';
        await helperCall('click', { ...params, ...point(input), button, clickCount: int(input.click_count, 'click_count', 1, 3, 1), modifiers: mods(input) }, signal);
        return done(`Clicked ${button}${input.element_id ? ` on ${input.element_id}` : ` at ${input.x},${input.y}`}`, target);
      }),
    },
    {
      name: 'computer_move', risk: 'host',
      description: 'Move the pointer over the target app (hover) at screenshot pixel (x,y) of window_id or element_id.',
      inputSchema: schema({ ...pointProperties, element_id: { type: 'string' } }),
      execute: (input, scope) => act(input, scope, 'move', async (target, params, signal) => {
        await helperCall('move', { ...params, ...point(input) }, signal);
        return done('Moved pointer', target);
      }),
    },
    {
      name: 'computer_drag', risk: 'host',
      description: 'Drag with the left button from (from_x,from_y) to (to_x,to_y), both screenshot pixels of window_id; both points must be over the target app.',
      inputSchema: schema({ from_x: { type: 'number' }, from_y: { type: 'number' }, to_x: { type: 'number' }, to_y: { type: 'number' }, ...windowProperty, modifiers }, ['from_x', 'from_y', 'to_x', 'to_y']),
      execute: (input, scope) => act(input, scope, 'drag', async (target, params, signal) => {
        const coordinates = { fromX: num(input.from_x, 'from_x', 0, 20000), fromY: num(input.from_y, 'from_y', 0, 20000), toX: num(input.to_x, 'to_x', 0, 20000), toY: num(input.to_y, 'to_y', 0, 20000) };
        await helperCall('drag', { ...params, ...coordinates, ...(input.window_id !== undefined ? { windowId: int(input.window_id, 'window_id', 1, 2 ** 32 - 1) } : {}), modifiers: mods(input) }, signal);
        return done('Dragged', target);
      }),
    },
    {
      name: 'computer_type', risk: 'host',
      description: 'Type text into the focused element of the target app (brought to front; keystrokes are posted to its process only). Newlines press Return.',
      inputSchema: schema({ text: { type: 'string', maxLength: 8000 } }, ['text']),
      execute: (input, scope) => act(input, scope, 'type', async (target, params, signal) => {
        const value = str(input.text, 'text', 8000);
        const chunks = value.match(/[\s\S]{1,500}/gu) ?? [];
        for (const chunk of chunks) { signal.throwIfAborted(); await helperCall('type', { ...params, text: chunk }, signal, 30_000); }
        return done(`Typed ${[...value].length} characters`, target);
      }),
    },
    {
      name: 'computer_key', risk: 'host',
      description: 'Press a key or chord in the target app, e.g. "return", "escape", "cmd+s", "shift+tab", "cmd+shift+z", "down". repeat up to 20.',
      inputSchema: schema({ key: { type: 'string' }, repeat: { type: 'integer', minimum: 1, maximum: 20, default: 1 } }, ['key']),
      execute: (input, scope) => act(input, scope, 'key', async (target, params, signal) => {
        const key = str(input.key, 'key', 60);
        await helperCall('key', { ...params, key, repeat: int(input.repeat, 'repeat', 1, 20, 1) }, signal);
        return done(`Pressed ${key}`, target);
      }),
    },
    {
      name: 'computer_scroll', risk: 'host',
      description: 'Scroll the target app at screenshot pixel (x,y) of window_id (or element_id) by amount lines in direction.',
      inputSchema: schema({ ...pointProperties, element_id: { type: 'string' }, direction: { enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'integer', minimum: 1, maximum: 50, default: 3 } }, ['direction']),
      execute: (input, scope) => act(input, scope, 'scroll', async (target, params, signal) => {
        const direction = optionalEnum(input.direction, 'direction', ['up', 'down', 'left', 'right'] as const);
        if (!direction) throw new FeatureError(400, 'direction is required.');
        await helperCall('scroll', { ...params, ...point(input), direction, amount: int(input.amount, 'amount', 1, 50, 3) }, signal);
        return done(`Scrolled ${direction}`, target);
      }),
    },
    {
      name: 'computer_wait', risk: 'read',
      description: 'Wait 0.1–10 seconds for the target app to update, then confirm it is still running and list its windows.',
      inputSchema: schema({ seconds: { type: 'number', minimum: 0.1, maximum: 10 } }, ['seconds']),
      execute: (input, scope) => act(input, scope, 'wait', async (target, params, signal) => {
        const seconds = num(input.seconds, 'seconds', 0.1, 10);
        await delay(seconds * 1000, undefined, { signal });
        const windows = await helperCall('windows', params, signal);
        return text(`Waited ${seconds}s; ${target.name} is running. Windows: ${JSON.stringify(windows.windows)}`);
      }),
    },
    {
      name: 'computer_set_value', risk: 'host',
      description: 'Set the accessibility value of a settable element_id (text field, slider, etc.) from the latest computer_app_state.',
      inputSchema: schema({ element_id: { type: 'string' }, value: { type: 'string', maxLength: 20000 } }, ['element_id', 'value']),
      execute: (input, scope) => act(input, scope, 'set_value', async (target, params, signal) => {
        if (typeof input.value !== 'string' || input.value.length > 20000) throw new FeatureError(400, 'value must be a string up to 20000 characters.');
        await helperCall('setValue', { ...params, elementId: str(input.element_id, 'element_id', 40), value: input.value }, signal);
        return done(`Set value of ${input.element_id}`, target);
      }),
    },
    {
      name: 'computer_app_action', risk: 'host',
      description: 'Perform an accessibility action listed for element_id in the latest computer_app_state (e.g. AXPress, AXShowMenu, AXIncrement, AXDecrement, AXConfirm, AXCancel, AXRaise, AXPick).',
      inputSchema: schema({ element_id: { type: 'string' }, action: { type: 'string' } }, ['element_id', 'action']),
      execute: (input, scope) => act(input, scope, 'app_action', async (target, params, signal) => {
        const action = str(input.action, 'action', 80);
        if (!/^AX[A-Za-z]+$/.test(action)) throw new FeatureError(400, 'action must be an AX action name such as AXPress.');
        await helperCall('action', { ...params, elementId: str(input.element_id, 'element_id', 40), action }, signal);
        return done(`Performed ${action} on ${input.element_id}`, target);
      }),
    },
  ];
  for (const tool of tools) { if (context.tools.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`); tool.available = () => supported && !closing; context.tools.set(tool.name, tool); }

  /* ------------------------------------------------------------ routes */
  const sessionParam = (value: unknown) => { const id = str(value, 'sessionId', 100); requireSession(context, id); return id; };
  context.app.get('/api/native-apps/status', route(async (req, res) => {
    const sessionId = sessionParam(req.query.sessionId);
    const status: NativeAppsStatus = { helper: helper.status(), permissions: await permissions(), control: control(), grants: grants(sessionId), saveScreenshots: saveScreenshots(sessionId) };
    if (!supported) status.helper = { ...status.helper, state: 'unsupported' };
    res.json(status);
  }));
  // Session-independent, for the app-wide active-control indicator.
  context.app.get('/api/native-apps/control', route((_req, res) => { res.json({ control: control() }); }));
  context.app.get('/api/native-apps/apps', route(async (req, res) => {
    const sessionId = sessionParam(req.query.sessionId);
    res.json({ apps: (await catalog(true)).map(record => entry(sessionId, record)).sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name)) });
  }));
  context.app.post('/api/native-apps/permissions/request', route(async (req, res) => {
    const kind = permissionKind(req.body?.kind);
    await helperCall('requestPermission', { kind }, undefined, 15_000);
    notify(); res.json({ permissions: await permissions() });
  }));
  context.app.post('/api/native-apps/permissions/open', route(async (req, res) => {
    await openUrl(settingsUrl[permissionKind(req.body?.kind)]);
    res.json({ opened: true });
  }));
  context.app.post('/api/native-apps/helper/restart', route(async (_req, res) => {
    // Screen Recording status is cached per process; a fresh helper reflects new grants.
    helper.restart(); notify(); res.json({ permissions: await permissions() });
  }));
  context.app.put('/api/native-apps/grants', route((req, res) => {
    const sessionId = sessionParam(req.body?.sessionId);
    const bundleId = str(req.body?.bundleId, 'bundleId', 300).trim().toLowerCase();
    const decision = optionalEnum(req.body?.decision, 'decision', ['allow', 'ask', 'refuse'] as const);
    if (!decision || !/^[a-z0-9][a-z0-9._-]*$/.test(bundleId)) throw new FeatureError(400, 'Valid bundleId and decision are required.');
    if (decision === 'allow' && blockedReason(bundleId)) throw new FeatureError(403, '차단된 앱은 허용할 수 없습니다.');
    if (decision === 'ask') db.prepare('DELETE FROM native_app_grants WHERE session_id=? AND bundle_id=?').run(sessionId, bundleId);
    else db.prepare('INSERT INTO native_app_grants VALUES(?,?,?,?,?) ON CONFLICT(session_id,bundle_id) DO UPDATE SET name=excluded.name,decision=excluded.decision,updated_at=excluded.updated_at')
      .run(sessionId, bundleId, typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim().slice(0, 200) : bundleId, decision, new Date().toISOString());
    // Any change other than granting "allow" ends live control of that app by this bot immediately.
    if (active && active.sessionId === sessionId && active.key === bundleId && decision !== 'allow') release('App access was revoked.');
    notify(sessionId); res.json({ grants: grants(sessionId) });
  }));
  context.app.put('/api/native-apps/settings', route((req, res) => {
    const sessionId = sessionParam(req.body?.sessionId);
    if (typeof req.body?.saveScreenshots !== 'boolean') throw new FeatureError(400, 'saveScreenshots must be boolean.');
    db.prepare('INSERT INTO native_app_settings VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET save_screenshots=excluded.save_screenshots').run(sessionId, req.body.saveScreenshots ? 1 : 0);
    notify(sessionId); res.json({ saveScreenshots: saveScreenshots(sessionId) });
  }));
  context.app.post('/api/native-apps/stop', route((req, res) => {
    const revoke = req.body?.revoke === true;
    const target = active;
    if (target && revoke) {
      db.prepare('INSERT INTO native_app_grants VALUES(?,?,?,?,?) ON CONFLICT(session_id,bundle_id) DO UPDATE SET decision=excluded.decision,updated_at=excluded.updated_at')
        .run(target.sessionId, target.key, target.name, 'refuse', new Date().toISOString());
    }
    release(revoke ? 'App access was revoked.' : 'Stopped by the user.');
    res.json({ stopped: !!target });
  }));

  const beforeDelete = (sessionId: string) => { if (active?.sessionId === sessionId) release('Conversation deleted.'); };
  context.beforeDeleteSession.add(beforeDelete);
  return {
    close() {
      closing = true;
      release('My-bot is shutting down.');
      context.beforeDeleteSession.delete(beforeDelete);
      for (const tool of tools) if (context.tools.get(tool.name) === tool) context.tools.delete(tool.name);
      helper.close();
    },
  };
}
