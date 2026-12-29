import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeTheme, Notification, powerSaveBlocker, screen, session, shell, systemPreferences } from 'electron';
import type { Display, IpcMainEvent, IpcMainInvokeEvent, MenuItemConstructorOptions, Point, Rectangle, ShortcutDetails } from 'electron';
import { spawn, execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { access, appendFile, lstat, mkdir, open, readdir, readFile, realpath, rename, writeFile, rm } from 'node:fs/promises';
import { constants, createWriteStream, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import type { RoutineEventNotice } from '../shared/automation.js';
import type { InitiativeHistoryEntry } from '../shared/initiative.js';
import type { MailOwnerHistoryEntry } from '../shared/mail-owners.js';
import type { CabinetOpenRequest } from '../shared/cabinet.js';
import { OUTPUT_DIR, formatDeadline, isKoreanDocumentName } from '../shared/cabinet.js';
import { desktopPanelMetrics, desktopSurfaces, macWindowControls, nextZoom, ZOOM_FACTORS, zoomKey } from '../shared/desktop.js';
import { API_COOKIE, PROOF_PATH, equalSecret, proofFor } from '../server/api-secret.js';
import { dataMoving, startupTrack, startupWait, type StartupStatus } from '../shared/startup-wait.js';
import type { DesktopState, DesktopCommand, DesktopCaptureResult, DesktopLayoutRequest, DesktopNativeStatus, DesktopSurface, NotificationPermission, SystemSettingsPane } from '../shared/desktop.js';
import { defaultPreferences, resolveTimezone, shortcutKey, upstreamUpdate, UPDATE_BUSY_MESSAGE, type Preferences, type LocalUpdateStatus } from '../shared/preferences.js';
import { loginNotification, setupNotification, type SetupStatus } from '../shared/setup.js';
import type { OAuthStatus } from '../shared/types.js';
import { activityNotice, initiativeNotice, mailOwnerNotice, routineEventNotice, suggestionNotice, sweepNotice, updateNotice, type CabinetSweepNotice, type Notice, type NotificationSetting } from './notification-text.js';
import { CaptureError, captureScreen, registerCaptureIPC, screenPermission } from './capture.js';
import { DesktopTray, type TrayBot } from './tray.js';
import { UPDATE_FAILED_FLAG, WINDOWS_SWAP_SCRIPT, lastSwapNotes, startWindowsSwap } from './windows-update.js';
import { stampBuild, updateNotInstalled } from './update-record.js';
import { claudeChats } from './claude-chats.js';

const root = path.resolve(__dirname, '../..');
// A self-contained package (Windows) carries dist/, server assets and node_modules in resources/app. The macOS launcher
// .app instead loads this file from the repository, and so does `electron dist/desktop/main.cjs`. Every mode keeps its
// data in the per-user app data folder; the server moves a repository's pre-redesign `<repo>/.agent-desk` there once.
const standalone = app.isPackaged && path.relative(process.resourcesPath, root) === 'app';
// The installer waits for this launch, not just any process listening on 4318.
const installCheck = process.env.MYBOT_INSTALL_CHECK;
delete process.env.MYBOT_INSTALL_CHECK;
async function reportInstallStart(ready: boolean) {
  if (!standalone || process.platform !== 'win32' || !installCheck || !/^[a-f0-9]{32}$/.test(installCheck)) return;
  const file = path.join(app.getPath('temp'), `my-bot-install-${installCheck}`, 'startup.json');
  const result = {
    ready: ready && !!ownedServer?.pid && ownedServer.exitCode === null && !serverFailure,
    desktop: process.pid, server: ownedServer?.pid, version: app.getVersion(),
  };
  try {
    await writeFile(`${file}.tmp`, JSON.stringify(result), { flag: 'wx' });
    await rename(`${file}.tmp`, file);
  } catch (error) {
    // A closed installer must never prevent the desktop from running.
    console.warn('Could not report startup to the installer:', error);
  }
}
const dataRoot = path.resolve(process.env.AGENT_DESK_DATA_DIR || path.join(app.getPath('appData'), 'My-bot', 'data'));
const legacyDataRoot = standalone ? undefined : path.join(root, '.agent-desk');
const cabinetRoot = path.join(app.getPath('documents'), 'My-bot');
// Outside both the replaceable app and the developer's checkout, including after a full folder swap.
const sourceDirectory = standalone
  ? path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'My-bot', 'updates', 'main')
  : root;
const origin = 'http://127.0.0.1:4318';
/**
 * The quick panel loads the same origin in its own session partition: Chromium keeps page zoom per host and session, so
 * ⌘/Ctrl +/− in the main window does not also enlarge the fixed-size panel. Both windows must use the exact host the
 * server binds (127.0.0.1): a listener another user runs on [::1] or under the name `localhost` could otherwise interpose.
 */
const panelPartition = 'persist:panel';
const stateDirectory = path.join(dataRoot, 'desktop');
const stateFile = path.join(stateDirectory, 'state.json');
// What the Windows update helper did (desktop/windows-update.ts).
const updateLog = path.join(stateDirectory, 'update.log');
// The build an update restart is meant to start (desktop/update-record.ts).
const updateRecord = path.join(stateDirectory, 'update-install.json');
// The build this process runs, read before an update can replace dist/ underneath it.
const runningBuild = readFile(path.join(root, 'dist', 'local-build.json'), 'utf8').then(stampBuild, () => undefined);
// Launch-time settings must be known before `ready`, when the server is not reachable yet.
const launchFile = path.join(stateDirectory, 'launch.json');
const preloadPath = path.join(__dirname, 'preload.cjs');
// Must match appBundleId in desktop/package.mjs.
const bundleId = 'local.my-bot.desktop';
const deepLinkScheme = 'mybot';
const templateLimit = 64 * 1024 * 1024;
const exec = promisify(execFile);
const state: DesktopState = { sessionId: null, surface: 'none', composerSide: 'left', menuSide: 'above', maxContentWidth: 0, maxContentHeight: 0, unread: 0 };
let mainWindow: BrowserWindow | null = null;
let panelWindow: BrowserWindow | null = null;
let ownedServer: ChildProcess | null = null;
let serverFailure = '';
/** The server's access key, set once proveServer has verified the server on port 4318 holds it. */
let apiSecret: string | undefined;
let serverOutput = '';
/** Everything the server printed, kept outside the data folder (a data move replaces it): the dialogs name this file. */
const serverLog = path.join(app.getPath('logs'), 'server.log');
let startupWindow: BrowserWindow | null = null;
let restartOffered = false;
let quitting = false;
let initialized = false;
let cleanupStarted = false;
let cleanupComplete = false;
let rendererReady = false;
let pendingSession: string | null = null;
let lastSession: string | null = null;
/** Where the orb rests on one display: `x`/`y` from 0 to 1 across the usable range of orb centres (0 = left/top edge). */
interface OrbAnchor { x: number; y: number }
/** Remembered orb anchor per display id, so reconnecting a display puts the orb back where it was placed there. */
const orbAnchors = new Map<string, OrbAnchor>();
/** Display the user last placed the orb on; kept while it is disconnected. */
let orbDisplayId: string | null = null;
/** Orb centre while it is dragged or springs to an edge; null while it rests at its anchor. */
let orbPoint: Point | null = null;
let orbSpring: NodeJS.Timeout | undefined;
let panelLayout: DesktopLayoutRequest = { surface: 'none', width: 0, height: 0 };
/** Display the quick bar opened on (the one under the cursor when it was summoned). */
let quickbarDisplay: Display | null = null;
let panelInteractive = false;
let moving: { cursor: Point; orb: Point } | null = null;
let mountGeneration = 0;
let persistedWrites: Promise<void> = Promise.resolve();
let storageResolved = false;
let preferences: Preferences = structuredClone(defaultPreferences);
let shortcut = '';
let shortcutError = '';
let captureShortcut = '';
let captureShortcutError = '';
let commandReady = false;
let pendingCommand: DesktopCommand | null = null;
let viewedSession: string | null = null;
let activityCursor = '';
const unread = new Map<string, number>();
const activityController = new AbortController();
let updateRestarting = false;
let tray: DesktopTray | null = null;
let trayTimer: NodeJS.Timeout | undefined;
let notificationPermission: NotificationPermission = 'unknown';
let capturing = false;
const pendingLinks: string[] = [];
let drainingLinks = false;

const hardwareAccelerationAtLaunch = (() => {
  let saved: unknown;
  // Before the server has migrated, the launch settings still live in the legacy folder; they are only read here.
  const files = [launchFile, ...(legacyDataRoot ? [path.join(legacyDataRoot, 'desktop', 'launch.json')] : [])];
  for (const file of files) { try { saved = JSON.parse(readFileSync(file, 'utf8')); break; } catch { /* Try the next location. */ } }
  if (saved === undefined) return true;
  return !(saved && typeof saved === 'object' && 'hardwareAcceleration' in saved && saved.hardwareAcceleration === false);
})();
if (!hardwareAccelerationAtLaunch) app.disableHardwareAcceleration();

async function probeNotificationPermission(): Promise<NotificationPermission> {
  if (!Notification.isSupported()) return 'unsupported';
  if (process.platform !== 'darwin') return 'unknown';
  // Installed next to the app executable by desktop/package.mjs so it resolves to My-bot's bundle identity.
  try {
    const { stdout } = await exec(path.join(path.dirname(process.execPath), 'notification-status'), [], { timeout: 6000 });
    const value = stdout.trim();
    return ['granted', 'denied', 'not-determined', 'provisional'].includes(value) ? value as NotificationPermission : 'unknown';
  } catch { return 'unknown'; }
}

async function nativeStatus(): Promise<DesktopNativeStatus> {
  notificationPermission = await probeNotificationPermission();
  const gpu = app.getGPUFeatureStatus();
  return {
    shortcut, shortcutError, captureShortcut, captureShortcutError,
    notificationsSupported: Notification.isSupported(), notificationPermission, screenPermission: screenPermission(),
    hardwareAcceleration: { requested: preferences.hardwareAcceleration, effective: hardwareAccelerationAtLaunch && !String(gpu.gpu_compositing).startsWith('disabled') },
    spellCheck: preferences.spellCheck,
    canRestart: !!ownedServer && !updateRestarting,
  };
}

function updateBadge(): void {
  const count = [...unread.values()].reduce((sum, value) => sum + value, 0);
  app.dock?.setBadge(preferences.notifications.badge && count ? String(count) : '');
  scheduleTray();
  publishState();
}

function markRead(sessionId: string): void {
  // Read in the app: its delivered notifications leave Notification Center too.
  if (process.platform === 'darwin') Notification.removeGroup(sessionId);
  if (!unread.delete(sessionId)) return;
  updateBadge();
  void persistState().catch(() => undefined);
}

function dispatchCommand(command: DesktopCommand): void {
  pendingCommand = command;
  showMain();
  if (commandReady && mainWindow) { mainWindow.webContents.send('desktop:command', command); pendingCommand = null; }
}

/** Shortcut: the quick bar on the active screen while a bot is mounted, otherwise the main window's composer. */
function activateQuickChat(): void {
  if (panelWindow && state.sessionId) focusPanel('quick-chat');
  else dispatchCommand('quick-chat');
}

/** Opens the mounted bot's companion chat beside the orb (tray, finished capture). */
function openCompanion(): void {
  if (panelWindow && state.sessionId) focusPanel('companion');
  else dispatchCommand('quick-chat');
}

/**
 * The panel is a non-activating NSPanel: the shortcut makes it key while another app stays active. Korean typed there
 * has been seen to commit every jamo separately (no composition), the known Electron IME failure for windows focused
 * programmatically while the app is inactive, so the app is activated first. This does not raise the main window.
 * Activate before focusing: called from the panel's focus event, macOS ignores it and the panel loses key.
 */
function activateForTyping(): void {
  if (process.platform === 'darwin') app.focus({ steal: true });
}

function focusPanel(command: 'quick-chat' | 'companion'): void {
  if (!panelWindow) return;
  activateForTyping();
  panelWindow.show(); panelWindow.focus(); panelWindow.setIgnoreMouseEvents(false);
  panelWindow.webContents.send('desktop:command', command);
}

function syncCaptureShortcut(): void {
  const wanted = state.sessionId && preferences.captureShortcut ? preferences.captureShortcut : '';
  if (wanted === captureShortcut && !captureShortcutError) return;
  if (captureShortcut) globalShortcut.unregister(captureShortcut);
  captureShortcut = '';
  captureShortcutError = '';
  if (!wanted) return;
  try {
    if (shortcut && shortcutKey(shortcut) === shortcutKey(wanted)) throw new Error('The capture shortcut matches the quick-chat shortcut. Choose another combination.');
    if (!globalShortcut.register(wanted, () => { void startCapture(); })) throw new Error('This capture shortcut is already in use or unavailable. Choose another combination.');
    captureShortcut = wanted;
  } catch (error) { captureShortcutError = error instanceof Error ? error.message : String(error); }
}

let keepAwakeId: number | null = null;
/** A bot that waits for mail all day: start at sign-in (packaged app only) and hold off idle sleep while running. */
function applyStandby(): void {
  const { openAtLogin, keepAwake } = preferences.standby;
  if (app.isPackaged && app.getLoginItemSettings().openAtLogin !== openAtLogin) app.setLoginItemSettings({ openAtLogin });
  if (keepAwake && keepAwakeId === null) keepAwakeId = powerSaveBlocker.start('prevent-app-suspension');
  if (!keepAwake && keepAwakeId !== null) { powerSaveBlocker.stop(keepAwakeId); keepAwakeId = null; }
}

async function refreshPreferences(): Promise<void> {
  const response = await serverFetch(`${origin}/api/preferences`, { signal: AbortSignal.timeout(SERVER_REPLY_MS), redirect: 'error' });
  if (!response.ok) throw new Error('Could not load desktop preferences.');
  preferences = { ...defaultPreferences, ...await response.json() as Preferences };
  nativeTheme.themeSource = preferences.theme;
  session.defaultSession.setSpellCheckerEnabled(preferences.spellCheck);
  applyStandby();
  const launch = JSON.stringify({ hardwareAcceleration: preferences.hardwareAcceleration });
  if ((await readFile(launchFile, 'utf8').catch(() => '')) !== launch) {
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(`${launchFile}.tmp`, launch, { mode: 0o600 });
    await rename(`${launchFile}.tmp`, launchFile);
  }
  // Release a capture binding that is about to change before the quick-chat binding may claim it.
  if (captureShortcut && captureShortcut !== (state.sessionId ? preferences.captureShortcut : '')) { globalShortcut.unregister(captureShortcut); captureShortcut = ''; }
  if (shortcut !== preferences.quickChatShortcut || shortcutError) {
    const next = preferences.quickChatShortcut;
    const previous = shortcut;
    if (previous) globalShortcut.unregister(previous);
    try {
      if (next && captureShortcut && shortcutKey(next) === shortcutKey(captureShortcut)) throw new Error('The quick-chat shortcut matches the capture shortcut. Choose another combination.');
      if (next && !globalShortcut.register(next, activateQuickChat)) throw new Error('This shortcut is already in use or unavailable. Choose another combination.');
      shortcut = next; shortcutError = '';
    } catch (error) {
      shortcut = previous && globalShortcut.register(previous, activateQuickChat) ? previous : '';
      shortcutError = error instanceof Error ? error.message : String(error);
    }
  }
  notificationPermission = await probeNotificationPermission();
  updateMenu();
  updateBadge();
}

/** Shows one native notification, with the OS notification sound when sound is on. A newer one with the same `id` replaces the older. */
function showNotification(options: Notice & { onClick?: () => void }): void {
  if (options.id && process.platform === 'darwin') Notification.remove(options.id);
  const notification = new Notification({
    title: options.title, body: options.body, groupId: options.groupId,
    ...(options.id ? { id: options.id } : {}),
    ...(options.icon ? { icon: path.join(root, 'dist/web', options.icon) } : {}),
    silent: !preferences.sound.enabled,
  });
  if (options.onClick) notification.on('click', options.onClick);
  notification.show();
}

/** Update, setup and sign-in notices are not about one bot: they share the 'my-bot' group. */
const appNotification = (body: string, onClick?: () => void) => showNotification({ title: 'My-bot', body, groupId: 'my-bot', onClick });

async function notifyActivity(sessionId: string, kind: 'completed' | 'approval', turnId?: string, tool?: string): Promise<void> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) return;
  const visible = (mainWindow?.isFocused() && viewedSession === sessionId) || (panelWindow?.isFocused() && state.sessionId === sessionId);
  if (visible) { markRead(sessionId); return; }
  unread.set(sessionId, (unread.get(sessionId) || 0) + 1);
  updateBadge();
  await persistState();
  if (mainWindow?.isFocused() || panelWindow?.isFocused() || !preferences.notifications.enabled || !preferences.notifications[kind] || !Notification.isSupported()) return;
  const query = kind === 'completed' && turnId ? `?turnId=${encodeURIComponent(turnId)}` : kind === 'approval' && tool ? `?tool=${encodeURIComponent(tool)}` : '';
  const response = await serverFetch(`${origin}/api/preferences/notifications/${encodeURIComponent(sessionId)}${query}`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  const setting = response.ok ? await response.json() as NotificationSetting : undefined;
  if (!setting?.enabled || mainWindow?.isFocused() || panelWindow?.isFocused()) return;
  const timezone = resolveTimezone(preferences);
  const notice = activityNotice(sessionId, kind, setting, preferences.locale === 'ko', deadline => formatDeadline(deadline, timezone));
  if (notice) showNotification({ ...notice, onClick: () => { markRead(sessionId); handoffSession(sessionId); } });
}

let notifiedSweep = '';
/**
 * One notification per auto-cleanup of 받은 요청 (`cabinet-sweep` feature event): what was closed and why. The server
 * sweeps at start-up, before this app's activity stream is connected, so every (re)connect also checks the latest sweep;
 * the last notified sweep is kept in the app state so a restart does not repeat it.
 */
async function notifySweep(): Promise<void> {
  const response = await serverFetch(`${origin}/api/cabinet/sweeps/latest`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) return;
  const { sweep } = await response.json() as { sweep: CabinetSweepNotice | null };
  if (!sweep || sweep.at === notifiedSweep) return;
  notifiedSweep = sweep.at;
  await persistState();
  if (!preferences.notifications.enabled || !Notification.isSupported()) return;
  const notice = sweepNotice(sweep, preferences.locale === 'ko');
  if (notice) showNotification({ ...notice, onClick: () => showMain() });
}

let notifiedEventNotice = 0;
/**
 * Events a routine did not run (`routine-event-notices` feature event; the server already keeps it to one an hour per
 * routine). The last notified id is kept in the app state, and every (re)connect checks, like the sweep.
 */
async function notifyRoutineEvents(): Promise<void> {
  const response = await serverFetch(`${origin}/api/routine-event-notices?after=${notifiedEventNotice}`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) return;
  const { notices } = await response.json() as { notices: RoutineEventNotice[] };
  if (!notices.length) return;
  notifiedEventNotice = notices.at(-1)!.id;
  await persistState();
  if (!preferences.notifications.enabled || !Notification.isSupported()) return;
  // One per bot: a newer notice of the same bot replaces the older one anyway.
  const latest = new Map(notices.map(notice => [notice.sessionId, notice]));
  for (const notice of latest.values()) showNotification({ ...routineEventNotice(notice), onClick: () => { markRead(notice.sessionId); handoffSession(notice.sessionId); } });
}

let notifiedInitiative = 0;
/** New 다시 연결 cards (`initiative` feature event): the card history since the last notified entry, kept in the app state. */
async function notifyInitiative(): Promise<void> {
  const response = await serverFetch(`${origin}/api/initiative/history?after=${notifiedInitiative}`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) return;
  const { history } = await response.json() as { history: InitiativeHistoryEntry[] };
  if (!history.length) return;
  notifiedInitiative = Math.max(...history.map(entry => entry.id));
  await persistState();
  if (!preferences.notifications.enabled || !Notification.isSupported()) return;
  const ko = preferences.locale === 'ko';
  const reconnects = history.filter(entry => entry.to === 'pending' && entry.kind === 'reconnect').reverse();
  const notice = initiativeNotice(reconnects.map(entry => entry.title), ko);
  // A card of one bot (a failing page-watch routine) shows only in that bot's chat: the click opens it there.
  const bots = new Set(reconnects.map(entry => entry.sessionId));
  const [bot] = bots;
  if (notice) showNotification({ ...notice, onClick: () => bots.size === 1 && bot ? handoffSession(bot) : showMain() });
  // New 제안 cards only (a created card has no earlier status): one notice per bot.
  const created = history.filter(entry => entry.from === '' && entry.kind !== 'reconnect' && entry.sessionId).reverse();
  for (const sessionId of new Set(created.map(entry => entry.sessionId!))) {
    const suggestion = suggestionNotice(sessionId, created.filter(entry => entry.sessionId === sessionId).map(entry => entry.title), ko);
    if (suggestion) showNotification({ ...suggestion, onClick: () => handoffSession(sessionId) });
  }
}

let notifiedMailOwners = 0;
/** Mail handed from a routine back to the 받은 요청 bot, or kept by a routine whose run failed after acting (`mail-owners` feature event). */
async function notifyMailOwners(): Promise<void> {
  const response = await serverFetch(`${origin}/api/mail-owners/history?after=${notifiedMailOwners}`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) return;
  const { history } = await response.json() as { history: MailOwnerHistoryEntry[] };
  if (!history.length) return;
  notifiedMailOwners = history.at(-1)!.id;
  await persistState();
  if (!preferences.notifications.enabled || !Notification.isSupported()) return;
  // Newest first, one line per mail (handed back and then found gone is one change).
  const seen = new Set<string>();
  const notice = mailOwnerNotice(history.filter(entry => entry.notify).reverse().filter(entry => !seen.has(entry.mailKey) && seen.add(entry.mailKey)), preferences.locale === 'ko');
  if (notice) showNotification({ ...notice, onClick: () => showMain() });
}

let notifiedUpdate = '';
/** One notification per pushed dev commit whose CI passed and that this checkout can fast-forward to. */
async function notifyUpdate(): Promise<void> {
  const response = await serverFetch(`${origin}/api/preferences/update/status`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) return;
  const status = await response.json() as LocalUpdateStatus;
  if (!upstreamUpdate(status) || status.git!.target!.sha === notifiedUpdate) return;
  notifiedUpdate = status.git!.target!.sha;
  if (!preferences.notifications.enabled || !Notification.isSupported()) return;
  showNotification({ ...updateNotice(status.git!.target!.subject ?? '', preferences.locale === 'ko'), onClick: () => { mainWindow?.show(); mainWindow?.focus(); } });
}

/** Setup and sign-in endings are worth a notification only while the user is elsewhere; in the app the setup notice shows them. */
const awayFromMain = () => !mainWindow?.isFocused() && preferences.notifications.enabled && Notification.isSupported();

let notifiedSetup = '';
/** One notification per finished setup run (`setup-run` feature event): it can take half an hour, or end in "restart this PC". */
async function notifySetup(): Promise<void> {
  const response = await serverFetch(`${origin}/api/setup/status`, { signal: AbortSignal.timeout(SERVER_REPLY_MS), redirect: 'error' });
  if (!response.ok) return;
  const notice = setupNotification(await response.json() as SetupStatus);
  if (!notice || notice.key === notifiedSetup) return;
  notifiedSetup = notice.key;
  if (awayFromMain()) appNotification(preferences.locale === 'ko' ? notice.ko : notice.en, () => dispatchCommand('setup'));
}

const logins = new Map<string, OAuthStatus>();
/** A Claude/Codex sign-in ends in the browser, so say so when it connects or fails (`auth` feature event). */
async function notifyLogin(): Promise<void> {
  const response = await serverFetch(`${origin}/api/auth`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) return;
  for (const status of (await response.json() as { providers: OAuthStatus[] }).providers) {
    const notice = loginNotification(logins.get(status.provider), status);
    logins.set(status.provider, status);
    if (notice && awayFromMain()) appNotification(preferences.locale === 'ko' ? notice.ko : notice.en, () => showMain());
  }
}

async function consumeActivity(): Promise<void> {
  while (!activityController.signal.aborted) {
    try {
      const response = await serverFetch(`${origin}/api/activity`, { headers: activityCursor ? { 'Last-Event-ID': activityCursor } : {}, signal: activityController.signal, redirect: 'error' });
      if (!response.ok || !response.body) throw new Error('Activity stream unavailable.');
      void notifySweep().catch(() => undefined);
      void notifyRoutineEvents().catch(() => undefined);
      void notifyInitiative().catch(() => undefined);
      void notifyMailOwners().catch(() => undefined);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (!activityController.signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
          if (buffer.length > 2_000_000) throw new Error('Activity frame too large.');
          let boundary: number;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
            const lines = frame.split('\n');
            const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            if (!data) continue;
            const type = lines.find(line => line.startsWith('event:'))?.slice(6).trim() || 'message';
            const id = lines.find(line => line.startsWith('id:'))?.slice(3).trim();
            try {
              const payload = JSON.parse(data);
              if (id && /^\d{1,20}$/.test(id)) activityCursor = id;
              if (type === 'feature') {
                if (payload.topic === 'preferences') await refreshPreferences();
                if (payload.topic === 'local-update') await notifyUpdate().catch(() => undefined);
                if (payload.topic === 'setup-run') await notifySetup().catch(() => undefined);
                if (payload.topic === 'cabinet-sweep') await notifySweep().catch(() => undefined);
                if (payload.topic === 'routine-event-notices') await notifyRoutineEvents().catch(() => undefined);
                if (payload.topic === 'initiative') await notifyInitiative().catch(() => undefined);
                if (payload.topic === 'mail-owners') await notifyMailOwners().catch(() => undefined);
                if (payload.topic === 'auth') await notifyLogin().catch(() => undefined);
                scheduleTray();
              } else if (typeof payload.sessionId === 'string' && payload.event) {
                const event = payload.event;
                if (event.type === 'status') scheduleTray();
                if (event.type === 'status' && event.status === 'completed' && !event.quiet) await notifyActivity(payload.sessionId, 'completed', typeof event.turnId === 'string' ? event.turnId : undefined);
                if (event.type === 'approval' && event.status === 'pending') await notifyActivity(payload.sessionId, 'approval', undefined, typeof event.tool === 'string' ? event.tool : undefined);
              }
            } catch { /* An individual malformed frame must not terminate native activity. */ }
          }
        }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    } catch { /* Reconnect while the app remains alive; no notification is fabricated. */ }
    if (!activityController.signal.aborted) await delay(2000, undefined, { signal: activityController.signal }).catch(() => undefined);
  }
}

/** Moves a staged update's freshly installed node_modules (package-lock.json changed) into the checkout. */
async function installStagedModules(staging: string, checkout: string, moved: { from: string; to: string }[]): Promise<void> {
  const staged = path.join(staging, 'node_modules');
  const info = await lstat(staged).catch(() => undefined);
  if (!info?.isDirectory() || info.isSymbolicLink()) return;
  const current = path.join(checkout, 'node_modules');
  const previous = path.join(staging, 'previous', 'node_modules');
  await mkdir(path.dirname(previous), { recursive: true });
  try { await rename(current, previous); moved.push({ from: current, to: previous }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await rename(staged, current);
  moved.push({ from: staged, to: current });
}

async function restartForUpdate(): Promise<void> {
  if (!ownedServer || ownedServer.exitCode !== null || updateRestarting) throw new Error('Restart is only available when this desktop owns its server. Stop an independently launched server yourself, then launch My-bot.');
  updateRestarting = true;
  const moved: { from: string; to: string }[] = [];
  let staging: string | undefined;
  try {
    const response = await serverFetch(`${origin}/api/preferences/update/restart-lock`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: '{}', signal: AbortSignal.timeout(10000), redirect: 'error' });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || 'Cannot restart while tasks are active.');
    staging = await realpath(body.stagedDirectory);
    const allowedParent = await realpath(path.join(sourceDirectory, '.local-update'));
    if (path.dirname(staging) !== allowedParent || !path.basename(staging).startsWith('local-update-')) throw new Error('Invalid staged update directory.');
    if (standalone && process.platform !== 'win32') throw new Error('A packaged app updates itself on Windows only.');
    // What replaces what: the built bundles in dist/ of a checkout app; in the Windows folder app the app layer of
    // resources/app (desktop/package.mjs APP_LAYER) when Electron, the packages and Python are unchanged.
    const layer = path.join(staging, 'dist', 'native', 'My-bot-app-layer');
    const swap = !standalone ? { from: path.join(staging, 'dist'), to: path.join(root, 'dist'), names: ['server.js', 'web', 'desktop', 'local-build.json'], checkout: root }
      : await access(layer).then(async () => ({ from: layer, to: root, names: await readdir(layer), checkout: sourceDirectory }), () => undefined);
    if (!swap) {
      // Otherwise the staged build was packaged into a whole new folder app that replaces this one after exit.
      const stagedApp = path.join(staging, 'dist', 'native', `My-bot-win32-${process.arch}`);
      for (const file of ['My-bot.exe', path.join('resources', 'app', 'dist', 'server.js'), path.join('resources', 'app', 'dist', 'local-build.json')]) await access(path.join(stagedApp, file));
      await mkdir(stateDirectory, { recursive: true });
      const script = path.join(stateDirectory, 'update-helper.ps1');
      const ready = path.join(staging, `update-helper-${randomBytes(12).toString('hex')}.ready`);
      await writeFile(script, WINDOWS_SWAP_SCRIPT);
      const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      // Its own working directory: an app opened from Explorer runs in its own folder, and a helper that inherited that
      // folder would hold it open, so the folder could never be moved aside.
      const relay = startWindowsSwap(powershell, { waitPid: process.pid, install: path.dirname(process.execPath), staged: stagedApp, staging, log: updateLog, ready, script }, stateDirectory);
      // The server stops only once the helper runs (it then waits for this process to exit). Where PowerShell is blocked
      // (security software) the relay fails at once; stopping or quitting anyway would leave the PC with no working app.
      const ko = preferences.locale === 'ko';
      let failure: Error | undefined;
      relay.once('error', error => { failure = error; });
      relay.once('exit', code => { if (code !== 0) failure = new Error(ko ? `업데이트 도우미(PowerShell) 실행 실패 · 앱은 그대로 유지 (종료 코드 ${code})\n이 PC에서 PowerShell 스크립트 실행이 막혀 있는지 확인` : `The update helper (PowerShell) did not run · the app was left as it is (exit code ${code})\nCheck whether this PC blocks PowerShell scripts`); });
      for (let waited = 0; !failure && !await access(ready).then(() => true, () => false); waited += 200) {
        if (waited >= 30_000) failure = new Error(ko ? '업데이트 도우미(PowerShell)가 30초 안에 시작되지 않음 · 앱은 그대로 유지' : 'The update helper (PowerShell) did not start within 30 seconds · the app was left as it is');
        else await delay(200);
      }
      try {
        if (failure) throw failure;
        await persistState();
        await stopOwnedServer();
        await installStagedModules(staging, sourceDirectory, moved);
        await recordUpdate(path.join(stagedApp, 'resources', 'app', 'dist', 'local-build.json'));
        await writeFile(`${ready}.apply`, '', { flag: 'wx' });
      } catch (error) {
        // Never kill a PID read from disk. Without explicit approval this helper cannot swap, even after a late start.
        await rm(ready, { force: true }).catch(() => undefined);
        throw error;
      }
      app.quit();
      return;
    }
    for (const name of ['server.js', 'local-build.json', path.join('desktop', 'main.cjs'), path.join('web', 'index.html')]) await access(path.join(swap.from, standalone ? 'dist' : '', name));
    await persistState();
    await stopOwnedServer();
    // Renamed in place while this process runs: it holds none of these files open (its own code was read at start).
    const backup = path.join(staging, 'previous');
    await mkdir(backup, { recursive: true });
    for (const name of swap.names) {
      const installed = path.join(swap.to, name), previous = path.join(backup, name);
      try { await rename(installed, previous); moved.push({ from: installed, to: previous }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await rename(path.join(swap.from, name), installed);
      moved.push({ from: path.join(swap.from, name), to: installed });
    }
    await installStagedModules(staging, swap.checkout, moved);
    await recordUpdate(path.join(root, 'dist', 'local-build.json'));
    app.relaunch(relaunchOptions());
    // The previous files include Electron's default_app.asar, on which Electron's own fs.rm never settles (see
    // ELECTRON_NO_ASAR): plain files from here on, as the app quits next.
    process.noAsar = true;
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    app.quit();
  } catch (error) {
    for (const item of moved.reverse()) await rename(item.to, item.from).catch(() => undefined);
    await rm(updateRecord, { force: true }).catch(() => undefined);
    updateRestarting = false;
    // The header button retries every few seconds until the bots are idle; a dialog per retry would bury the window.
    if (error instanceof Error && error.message === UPDATE_BUSY_MESSAGE) throw error;
    if (ownedServer?.exitCode !== null || ownedServer?.signalCode !== null) { serverFailure = ''; ownedServer = null; await ensureServer(); }
    // The window's requests failed while the server was down; the reason itself would otherwise only be a button tooltip.
    const reason = error instanceof Error ? error.message : String(error);
    await appendFile(updateLog, `${new Date().toISOString()} Restart to update failed before the swap: ${reason}\n`).catch(() => undefined);
    dialog.showErrorBox(preferences.locale === 'ko' ? '업데이트를 시작하지 못했습니다' : 'The update did not start', `${reason}\n\n${updateLog}`);
    throw error;
  }
}

/** Records that the next start should run the build stamped at `stamp`. */
async function recordUpdate(stamp: string): Promise<void> {
  const to = stampBuild(await readFile(stamp, 'utf8'));
  const from = await runningBuild;
  if (from && to) await writeFile(updateRecord, JSON.stringify({ from, to }));
}

/** An update restart that brought back the build it was meant to replace: say so, with what the helper logged. */
async function checkUpdateRecord(): Promise<void> {
  const record = await readFile(updateRecord, 'utf8').catch(() => '');
  if (updateNotInstalled(record, await runningBuild)) await reportFailedUpdate();
  else await rm(updateRecord, { force: true }).catch(() => undefined);
}

/** The helper could not install the update and started this app instead: say so, with the reason it logged. */
async function reportFailedUpdate(): Promise<void> {
  await rm(updateRecord, { force: true }).catch(() => undefined);
  const notes = lastSwapNotes(await readFile(updateLog, 'utf8').catch(() => ''));
  const ko = preferences.locale === 'ko';
  dialog.showErrorBox(ko ? '업데이트를 설치하지 못했습니다' : 'The update was not installed',
    `${ko ? '이전 버전을 다시 실행함 · 앱을 재시작하면 업데이트를 다시 시도' : 'The previous version was started again · restart the app to retry the update'}\n\n${notes}\n\n${updateLog}`);
}

function scheduleTray(): void {
  if (!tray) return;
  clearTimeout(trayTimer);
  trayTimer = setTimeout(() => { void refreshTray(); }, 300);
}

async function refreshTray(): Promise<void> {
  if (!tray || quitting) return;
  let bots: TrayBot[] = [];
  try {
    // Bot profiles carry pinned/hidden flags; fall back to plain sessions when the product service is absent.
    const response = await serverFetch(`${origin}/api/product/bots`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    const fallback = response.ok ? null : await serverFetch(`${origin}/api/sessions`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    const body: unknown = await (fallback || response).json();
    const list: unknown = body && typeof body === 'object' ? ('bots' in body ? body.bots : 'sessions' in body ? body.sessions : null) : null;
    if (Array.isArray(list)) {
      bots = list.flatMap((item: unknown): (TrayBot & { updatedAt: string })[] => {
        if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string' || !('title' in item) || typeof item.title !== 'string') return [];
        const profile = 'profile' in item && item.profile && typeof item.profile === 'object' ? item.profile : null;
        if (profile && 'hidden' in profile && profile.hidden === true) return [];
        return [{
          id: item.id, title: item.title,
          running: 'status' in item && item.status === 'running',
          pinned: !!profile && 'pinned' in profile && profile.pinned === true,
          unread: unread.get(item.id) || 0,
          updatedAt: 'updatedAt' in item && typeof item.updatedAt === 'string' ? item.updatedAt : '',
        }];
      }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
    }
  } catch { /* Keep a usable menu while the server is restarting; bot entries reappear on the next activity event. */ }
  tray?.update({ locale: preferences.locale, bots, mountedId: state.sessionId, lastId: lastSession, canCapture: !!state.sessionId && !capturing });
}

/** This start's arguments minus the one-time ones: a failed-update notice or a deep link must not repeat after a restart. */
function relaunchOptions(): Electron.RelaunchOptions {
  return { args: process.argv.slice(1).filter(argument => argument !== UPDATE_FAILED_FLAG && !argument.toLowerCase().startsWith(`${deepLinkScheme}:`)) };
}

async function relaunch(): Promise<void> {
  if (updateRestarting) throw new Error('An update restart is already in progress.');
  const response = await serverFetch(`${origin}/api/sessions`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  const body: unknown = response.ok ? await response.json() : null;
  const sessions: unknown = body && typeof body === 'object' && 'sessions' in body ? body.sessions : null;
  if (!Array.isArray(sessions)) throw new Error('Could not confirm that no task is running.');
  if (sessions.some((item: unknown) => item && typeof item === 'object' && 'status' in item && item.status === 'running')) {
    throw new Error(preferences.locale === 'ko' ? '실행 중인 작업이 있어 재시작 불가 · 작업이 끝난 뒤 다시 시도' : 'A task is running · restart after it finishes');
  }
  await persistState();
  app.relaunch(relaunchOptions());
  app.quit();
}

async function startCapture(): Promise<void> {
  const sessionId = state.sessionId;
  if (!sessionId || !panelWindow || capturing) return;
  capturing = true;
  scheduleTray();
  const ko = preferences.locale === 'ko';
  let result: DesktopCaptureResult;
  try {
    const image = await captureScreen({ locale: preferences.locale, preload: preloadPath, exclude: [panelWindow, mainWindow].filter((window): window is BrowserWindow => !!window) });
    if (!image) result = { status: 'cancelled' };
    else if (state.sessionId !== sessionId) result = { status: 'error', reason: 'failed', message: ko ? '캡처 중 고정된 봇이 바뀌어 캡처를 버렸습니다.' : 'The mounted bot changed during capture; the capture was discarded.' };
    else {
      const stamp = new Date().toLocaleString('sv-SE', { timeZone: resolveTimezone(preferences) }).replace(/[-:]/g, '').replace(' ', '-');
      const mime = image.extension === 'png' ? 'image/png' : 'image/jpeg';
      result = { status: 'captured', capture: { sessionId, name: `screen-capture-${stamp}.${image.extension}`, dataUrl: `data:${mime};base64,${image.data.toString('base64')}`, width: image.width, height: image.height, bytes: image.data.length } };
    }
  } catch (error) {
    result = { status: 'error', reason: error instanceof CaptureError ? error.reason : 'failed', message: error instanceof Error ? error.message : String(error) };
  } finally {
    capturing = false;
    scheduleTray();
  }
  if (!panelWindow || panelWindow.isDestroyed()) return;
  panelWindow.webContents.send('desktop:capture', result);
  if (result.status !== 'cancelled') openCompanion();
}

async function openSystemSettings(pane: SystemSettingsPane): Promise<void> {
  const urls: Partial<Record<NodeJS.Platform, Record<SystemSettingsPane, string>>> = {
    darwin: {
      notifications: `x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=${bundleId}`,
      'screen-recording': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    },
    win32: { notifications: 'ms-settings:notifications', 'screen-recording': 'ms-settings:privacy' },
  };
  const url = urls[process.platform]?.[pane];
  if (!url) throw new Error('System settings links are not available on this platform.');
  await shell.openExternal(url);
}

function queueDeepLink(value: string): void {
  if (!value.toLowerCase().startsWith(`${deepLinkScheme}:`) || value.length > 4096) return;
  pendingLinks.push(value);
  void drainDeepLinks();
}

async function drainDeepLinks(): Promise<void> {
  if (drainingLinks || !initialized || quitting) return;
  drainingLinks = true;
  try {
    for (let link = pendingLinks.shift(); link; link = pendingLinks.shift()) {
      try { await openDeepLink(link); }
      catch (error) { dialog.showErrorBox(preferences.locale === 'ko' ? 'My-bot 링크를 열 수 없습니다' : 'Could not open My-bot link', error instanceof Error ? error.message : String(error)); }
    }
  } finally { drainingLinks = false; }
}

/** An absolute path on this computer: no `\\host\share`, `//host`, `\\?\UNC` form, and on Windows only a drive-letter root. */
function isLocalPath(file: string): boolean {
  if (/^[\\/]{2}/.test(file)) return false;
  return process.platform !== 'win32' || /^[a-zA-Z]:[\\/]/.test(file);
}

/** Opens a mybot:// link. Links only navigate or stage content for explicit confirmation; they never send or execute anything. */
async function openDeepLink(value: string): Promise<void> {
  const ko = preferences.locale === 'ko';
  const url = new URL(value);
  if (url.protocol !== `${deepLinkScheme}:` || url.username || url.password || url.port || url.hash) throw new Error(ko ? '지원하지 않는 링크 형식입니다.' : 'Unsupported link format.');
  if (url.hostname === 'session') {
    const id = url.pathname.replace(/^\//, '');
    if (url.search || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error(ko ? '올바른 대화 링크가 아닙니다.' : 'Invalid conversation link.');
    const sessionId = await validateSession(id).catch(() => { throw new Error(ko ? '대화를 찾을 수 없음 · 삭제되었거나 다른 컴퓨터의 링크일 수 있음' : 'Conversation not found · it may have been deleted or belong to another computer'); });
    markRead(sessionId);
    handoffSession(sessionId);
    return;
  }
  if (url.hostname === 'template-import' && (url.pathname === '' || url.pathname === '/')) {
    const file = url.searchParams.get('file');
    if (!file || [...url.searchParams.keys()].some(key => key !== 'file') || !path.isAbsolute(file)) throw new Error(ko ? '템플릿 링크에는 절대 경로 file 매개변수 하나만 필요합니다.' : 'A template link needs exactly one absolute file parameter.');
    // Checked before any filesystem call: touching a UNC path makes Windows authenticate to that host (NTLM).
    if (!isLocalPath(file)) throw new Error(ko ? '네트워크 경로의 템플릿은 가져올 수 없음 · 이 컴퓨터의 로컬 드라이브 파일 사용' : 'Templates on network paths cannot be imported · use a file on a local drive');
    if (path.extname(file).toLowerCase() !== '.json') throw new Error(ko ? '.json 템플릿 파일만 가져올 수 있습니다.' : 'Only .json template files can be imported.');
    const resolved = await realpath(file);
    if (!isLocalPath(resolved) || path.extname(resolved).toLowerCase() !== '.json') throw new Error(ko ? '.json 템플릿 파일만 가져올 수 있습니다.' : 'Only .json template files can be imported.');
    const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes: Buffer;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > templateLimit) throw new Error(ko ? '템플릿은 64 MiB 이하의 일반 파일이어야 합니다.' : 'Templates must be regular files up to 64 MiB.');
      bytes = await handle.readFile();
    } finally { await handle.close(); }
    if (bytes.length > templateLimit) throw new Error(ko ? '템플릿은 64 MiB 이하여야 합니다.' : 'Templates must be at most 64 MiB.');
    // Staged only: the main window's import confirmation decides whether anything is added or created.
    const response = await serverFetch(`${origin}/api/product/templates/staged`, {
      method: 'POST', body: new Uint8Array(bytes), signal: AbortSignal.timeout(30000), redirect: 'error',
      headers: { 'Content-Type': 'application/octet-stream', Origin: origin, 'X-Template-Name': encodeURIComponent(path.basename(resolved)) },
    });
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      throw new Error(body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : `Template import failed (${response.status}).`);
    }
    showMain();
    return;
  }
  throw new Error(ko ? `지원하지 않는 My-bot 링크입니다: ${url.hostname}` : `Unsupported My-bot link: ${url.hostname}`);
}

app.setName('My-bot');

function publishState(): void {
  state.unread = state.sessionId ? unread.get(state.sessionId) || 0 : 0;
  for (const window of [mainWindow, panelWindow]) {
    if (window && !window.isDestroyed()) window.webContents.send('desktop:state', { ...state });
  }
}

function persistState(): Promise<void> {
  // Nothing is written until the server has confirmed the data folder, so desktop state never lands in a folder the
  // migration is about to replace (or in the folder of a different, older server).
  if (!storageResolved) return persistedWrites;
  const orb = { display: orbDisplayId, anchors: Object.fromEntries(orbAnchors) };
  const content = JSON.stringify({ sessionId: lastSession, mounted: state.sessionId !== null, orb, unread: Object.fromEntries(unread), activityCursor, notifiedSweep, notifiedEventNotice, notifiedInitiative, notifiedMailOwners, zoom });
  persistedWrites = persistedWrites.catch(() => undefined).then(async () => {
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(`${stateFile}.tmp`, content, { mode: 0o600 });
    await rename(`${stateFile}.tmp`, stateFile);
  });
  return persistedWrites;
}

async function validateSession(value: unknown): Promise<string> {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw new Error('Invalid session ID.');
  const response = await serverFetch(`${origin}/api/sessions/${encodeURIComponent(value)}`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) throw new Error('This session no longer exists. Open My-bot and choose another bot.');
  const body = await response.json();
  if (body?.session?.id !== value || !['claude', 'codex'].includes(body.session.provider) || !Array.isArray(body.events)) {
    throw new Error('The server did not return a My-bot session.');
  }
  return value;
}

/**
 * Startup requests to the local server. Each child process the server starts blocks its event loop while Windows
 * creates it (measured 0.5–1.4 s per process with AhnLab V3 running, 2–4 s while Docker Desktop starts), so answers can
 * take seconds; a slow answer means "not ready yet", not a failed start.
 */
const SERVER_REPLY_MS = 15_000;

function connectionCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.name === 'TimeoutError') return error.name;
  const cause = error.cause ?? error;
  return cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : undefined;
}

const transientConnection = new Set(['TimeoutError', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

async function startupJson(response: Response) {
  if (!response.ok) return null;
  try { return await response.json(); }
  catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * The access key lives in `<data folder>/api-secret` (0600), written by the server. Before any cookie is sent, whatever
 * answers on the port must prove it holds that key (HMAC of a fresh nonce), so a server another user started on the
 * port is never trusted or handed the key. False while nothing is listening yet; throws for anything that answers
 * without the proof.
 */
async function proveServer(): Promise<boolean> {
  const secret = (await readFile(path.join(dataRoot, 'api-secret'), 'utf8').catch(() => '')).trim();
  const nonce = randomBytes(16).toString('hex');
  let response: Response;
  try {
    response = await fetch(`${origin}${PROOF_PATH}?nonce=${nonce}`, { signal: AbortSignal.timeout(SERVER_REPLY_MS), redirect: 'error' });
  } catch (error) {
    if (connectionCode(error) === 'ECONNREFUSED') return false;
    throw error;
  }
  const body = await startupJson(response) as { proof?: unknown } | null;
  if (!/^[0-9a-f]{64}$/.test(secret) || typeof body?.proof !== 'string' || !equalSecret(proofFor(secret, nonce), body.proof)) {
    throw new StartupError('foreign', `포트 4318의 서버가 이 앱의 접근 키를 갖고 있지 않습니다. 데이터 폴더: ${dataRoot}`);
  }
  if (apiSecret !== secret) {
    apiSecret = secret;
    for (const target of [session.defaultSession, session.fromPartition(panelPartition)]) {
      await target.cookies.set({ url: origin, name: API_COOKIE, value: secret, httpOnly: true, sameSite: 'strict' });
    }
  }
  return true;
}

/** Fetches this app's server with the access key; only called once proveServer has confirmed the server holds it. */
function serverFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (!apiSecret) throw new Error('The My-bot server has not been verified yet.');
  const headers = new Headers(init.headers);
  headers.set('Cookie', `${API_COOKIE}=${apiSecret}`);
  return fetch(url, { ...init, headers });
}

const claude = claudeChats({
  stateFile: path.join(app.getPath('userData'), 'claude-chats.json'),
  async enabled() {
    const response = await serverFetch(`${origin}/api/history/sources`);
    if (!response.ok) throw new Error(`지난 대화 기록 상태를 읽지 못했습니다 (${response.status}).`);
    const { sources } = await response.json() as { sources: { id: string; enabled: boolean }[] };
    return sources.some(source => source.id === 'claude-web' && source.enabled);
  },
  async importBatch(body) {
    const response = await serverFetch(`${origin}/api/history/import/claude-web`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin }, body: new Uint8Array(body) });
    const result = await response.json() as { imported?: number; error?: string };
    if (!response.ok) throw new Error(result.error ?? `Claude 채팅을 가져오지 못했습니다 (${response.status}).`);
    return result.imported ?? 0;
  },
  changed(status) { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('desktop:claudeChats', status); },
});

/** `GET /api/storage/status` as a My-bot server answers it (it carries `dataRoot`); undefined for anything else. */
async function storageStatus(): Promise<(StartupStatus & { dataRoot: string }) | undefined> {
  const response = await serverFetch(`${origin}/api/storage/status`, { signal: AbortSignal.timeout(SERVER_REPLY_MS), redirect: 'error' });
  const body = await startupJson(response) as (StartupStatus & { dataRoot?: unknown }) | null;
  return body && typeof body.dataRoot === 'string' ? body as StartupStatus & { dataRoot: string } : undefined;
}

type StartupKind = 'port' | 'unreachable' | 'foreign' | 'build' | 'dataRoot' | 'exit' | 'timeout' | 'stalled';
/** A startup failure with a cause the dialog can explain; anything else is shown as an unexpected error. */
class StartupError extends Error {
  constructor(readonly kind: StartupKind, message: string, options?: ErrorOptions) { super(message, options); }
}

/** The Korean title and body for why My-bot could not start, with the server's own words and its log file. */
function startupFailureText(error: unknown): { title: string; body: string } {
  const detail = error instanceof Error ? error.message : String(error);
  const tail = serverOutput.trim().split('\n').slice(-12).join('\n');
  const where = `\n\n서버 로그: ${serverLog}${tail ? `\n${tail}` : ''}\n데이터 폴더: ${dataRoot}`;
  if (!(error instanceof StartupError)) return { title: 'My-bot을 시작하지 못했습니다', body: detail + where };
  const rebuild = standalone ? 'My-bot을 다시 설치하세요.' : `${root}에서 npm run build 후 npm run desktop을 실행하세요.`;
  const [title, body] = ({
    port: ['포트 4318을 다른 프로그램이 쓰는 중', 'My-bot 서버가 쓰는 포트 4318을 My-bot이 아닌 프로그램이 점유하고 있습니다.\n그 프로그램을 종료한 뒤 My-bot을 다시 여세요.'],
    unreachable: ['서버에 연결할 수 없음', detail],
    foreign: ['서버를 확인할 수 없음', `${origin}에서 응답한 서버가 이 앱과 일치하지 않아 연결하지 않았습니다.`],
    build: ['앱 파일을 찾을 수 없음', `서버 파일(dist/server.js)이 없습니다.\n${rebuild}`],
    dataRoot: ['이전 버전 서버가 실행 중', detail],
    exit: ['서버가 시작 중 종료됨', `My-bot 서버가 멈췄습니다 (${detail}).\n아래 서버 출력과 로그를 확인한 뒤 다시 여세요.`],
    timeout: ['서버가 제때 시작하지 않음', detail],
    stalled: ['데이터 이동이 멈춤', '데이터 이전이 진행되지 않아 기다리기를 그만뒀습니다. 원본은 그대로입니다.\n서버 로그를 확인한 뒤 다시 여세요.'],
  } satisfies Record<StartupKind, [string, string]>)[error.kind];
  return { title, body: body + where };
}

function showStartupFailure(error: unknown): void {
  const { title, body } = startupFailureText(error);
  dialog.showErrorBox(title, body);
}

/** A small window while the server starts or moves the data folder (which can take minutes); [종료] quits. */
function showStartupWindow(): void {
  const ko = preferences.locale === 'ko';
  const window = new BrowserWindow({
    title: 'My-bot', icon: path.join(root, 'dist/web/my-bot.png'), width: 420, height: 220, resizable: false, maximizable: false, fullscreenable: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#161616' : '#ffffff',
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false },
  });
  window.setMenuBarVisibility(false);
  const html = `<!doctype html><meta charset="utf-8"><style>:root{color-scheme:light dark}body{font:14px system-ui,sans-serif;margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;text-align:center}p{margin:0;opacity:.7;max-width:340px}a{margin-top:12px;padding:6px 18px;border:1px solid currentColor;border-radius:6px;color:inherit;text-decoration:none}</style><h3 style="margin:0">${ko ? 'My-bot 시작 중…' : 'Starting My-bot…'}</h3><p>${ko ? '처음 열거나 데이터 폴더를 옮길 때는 몇 분 걸릴 수 있습니다.' : 'The first launch, or moving the data folder, can take a few minutes.'}</p><a href="mybot-startup://quit">${ko ? '종료' : 'Quit'}</a>`;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { event.preventDefault(); if (url.startsWith('mybot-startup://quit')) app.quit(); });
  window.once('closed', () => { if (startupWindow === window && !quitting) app.quit(); });
  startupWindow = window;
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function closeStartupWindow(): void {
  const window = startupWindow;
  startupWindow = null;
  if (window && !window.isDestroyed()) window.destroy();
}

/**
 * `ready` once the server answers My-bot's session and health APIs. While it migrates it answers 503 on /api/sessions
 * but still serves /api/storage/status: that is "not ready yet" and carries its progress, never an occupied port.
 */
async function serverState(): Promise<{ ready: boolean; refused?: boolean; status?: StartupStatus }> {
  if (!await proveServer()) return { ready: false, refused: true };
  const response = await serverFetch(`${origin}/api/sessions`, { signal: AbortSignal.timeout(SERVER_REPLY_MS), redirect: 'error' });
  if (response.status === 503) {
    const status = await storageStatus();
    if (status) return { ready: false, status };
  }
  const sessions = await startupJson(response);
  if (!Array.isArray(sessions?.sessions)) throw new StartupError('port', 'Port 4318 is occupied by a service that is not My-bot.');
  let healthResponse: Response;
  try {
    healthResponse = await serverFetch(`${origin}/api/health`, { signal: AbortSignal.timeout(SERVER_REPLY_MS), redirect: 'error' });
  } catch (error) {
    // /api/sessions already answered as My-bot; while Docker Desktop starts, health can take longer (measured 10–15 s).
    if ((error as Error).name === 'TimeoutError') return { ready: true };
    throw error;
  }
  const health = await startupJson(healthResponse);
  if (typeof health?.docker?.available !== 'boolean' || typeof health?.docker?.imageReady !== 'boolean'
    || !Array.isArray(health?.providers) || !['claude', 'codex'].every(id => health.providers.some((provider: { id?: string }) => provider?.id === id))) {
    throw new StartupError('foreign', `The service at ${origin} does not expose the expected My-bot health API.`);
  }
  return { ready: true };
}

/** A server this desktop did not start must use the same data folder; an older build would hide the migrated bots. */
async function assertSameDataRoot(): Promise<void> {
  const status = await storageStatus();
  if (!status || path.resolve(status.dataRoot) !== dataRoot) {
    throw new StartupError('dataRoot', `이전 버전 서버가 실행 중 → 종료 후 다시 열기\n실행 중인 서버의 데이터 폴더: ${status?.dataRoot ?? '알 수 없음'}\n이 앱의 데이터 폴더: ${dataRoot}`);
  }
  storageResolved = true;
}

/**
 * Creates the 서류함 folder in the foreground, before the server starts, so macOS attributes the Documents permission
 * prompt to My-bot rather than to a background Node process. An EPERM/EACCES refusal is shown once here; the server
 * re-checks the folder itself and Settings → 준비 상태 lists it (서류함) with the fix, until it is writable.
 */
async function prepareCabinet(): Promise<void> {
  try { await mkdir(cabinetRoot, { recursive: true }); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EACCES') throw error;
    const fix = process.platform === 'darwin' ? "① 시스템 설정 > 개인정보 보호 및 보안 > 파일 및 폴더 ② My-bot의 '문서' 접근 허용 ③ 앱 다시 열기"
      : process.platform === 'win32' ? '① Windows 보안 > 바이러스 및 위협 방지 > 랜섬웨어 방지 > 제어된 폴더 액세스 ② My-bot 허용(또는 기능 끄기) ③ 앱 다시 열기'
      : "① 폴더의 소유자와 쓰기 권한 확인('ls -ld') ② 필요하면 chmod u+rwx로 권한 부여 ③ 앱 다시 열기";
    dialog.showErrorBox('서류함을 만들 수 없음', `${cabinetRoot} 접근 권한 없음\n${fix}`);
  }
}

async function ensureServer(): Promise<void> {
  if (await waitForServer(false) || quitting) return;
  await access(path.join(root, 'dist', 'server.js')).catch(error => { throw new StartupError('build', 'dist/server.js is missing.', { cause: error }); });
  await prepareCabinet();
  const environment: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production', PORT: '4318', MYBOT_DESKTOP: '1', AGENT_DESK_DATA_DIR: dataRoot, MYBOT_CABINET_DIR: cabinetRoot };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'MYBOT_IPC_SHUTDOWN', 'MYBOT_LEGACY_DATA_DIR', 'MYBOT_SOURCE_DIR']) delete environment[name];
  if (legacyDataRoot) environment.MYBOT_LEGACY_DATA_DIR = legacyDataRoot;
  // The OS certificate store, which git and the packaging step already use: on a network that inspects TLS the server's
  // own HTTPS (the GitHub CI lookup of an update, connectors) fails without it while the browser and git work.
  environment.NODE_USE_SYSTEM_CA ??= '1';
  // Electron runs the server as plain Node on every OS, so the server always gets Electron's Node — the version CI
  // tests (.node-version) — and never whatever Node happens to be on PATH.
  environment.ELECTRON_RUN_AS_NODE = '1';
  // Electron's fs treats .asar files as folders, and its fs.rm never settles on a tree holding one (an Electron build's
  // default_app.asar under an old update folder), which left updates "building" forever. The server reads no archives.
  environment.ELECTRON_NO_ASAR = '1';
  let cwd = root;
  if (standalone) {
    // No Node.js install is needed (agent SDKs run inside Docker). The cwd is the writable data folder; read-only assets
    // resolve through MYBOT_RESOURCES_DIR.
    environment.MYBOT_RESOURCES_DIR = root;
    environment.MYBOT_SOURCE_DIR = sourceDirectory;
    await mkdir(dataRoot, { recursive: true });
    cwd = dataRoot;
  }
  // Windows cannot deliver a catchable SIGTERM, so shutdown is requested over an IPC channel (see stopOwnedServer).
  const ipc = process.platform === 'win32';
  if (ipc) environment.MYBOT_IPC_SHUTDOWN = '1';
  await mkdir(path.dirname(serverLog), { recursive: true });
  serverOutput = '';
  const log = createWriteStream(serverLog, { flags: 'w', mode: 0o600 });
  log.on('error', () => undefined);
  const capture = (chunk: unknown) => { serverOutput = (serverOutput + String(chunk)).slice(-16000); log.write(String(chunk)); };
  const server = spawn(process.execPath, [path.join(root, 'dist', 'server.js')], { cwd, env: environment, stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'], windowsHide: true });
  ownedServer = server;
  server.stdout?.on('data', capture);
  server.stderr?.on('data', capture);
  server.on('error', error => { serverFailure = error.message; });
  server.on('exit', (code, signal) => {
    serverFailure = `exit ${signal || code}`;
    log.end();
    if (initialized && !quitting && !updateRestarting) void offerServerRestart();
  });
  await waitForServer(true);
}

/** Only a refused initial proof permits launching a server. A slow listener may already own the data folder. */
async function waitForServer(owned: boolean): Promise<boolean> {
  // 60 s while nothing answers; up to 10 min while the server reports migration progress that keeps moving; no limit
  // while it moves the data folder (it has no port yet), only the process ending ends that wait.
  let track = startupTrack(Date.now());
  let lastCode = '';
  for (;;) {
    if (quitting) return false;
    if (serverFailure) throw new StartupError('exit', serverFailure);
    let status: StartupStatus | undefined;
    try {
      const state = await serverState();
      if (state.refused && !owned) return false;
      if (state.ready) {
        await assertSameDataRoot();
        if (serverFailure) throw new StartupError('exit', serverFailure);
        return true;
      }
      status = state.status;
      lastCode = state.refused ? 'ECONNREFUSED' : '';
    } catch (error) {
      if (error instanceof StartupError) throw error;
      const code = connectionCode(error);
      if (!code || !transientConnection.has(code)) {
        throw new StartupError('unreachable', `${origin} 연결 실패: ${code ?? String(error)}`, { cause: error });
      }
      lastCode = code;
    }
    const waited = startupWait(status, Date.now(), track, { dataMoving: owned && dataMoving(serverOutput) });
    track = waited.track;
    if (waited.expired) break;
    await delay(200);
  }
  throw new StartupError(track.migrating ? 'stalled' : 'timeout', `${origin}에서 서버 준비를 확인하지 못했습니다.${lastCode ? ` 마지막 연결 오류: ${lastCode}` : ''}`);
}

/** The server died after My-bot opened: say why and offer to start it again instead of leaving a window with no server. */
async function offerServerRestart(): Promise<void> {
  if (restartOffered) return;
  restartOffered = true;
  try {
    const { response } = await dialog.showMessageBox({ type: 'error', title: 'My-bot', message: 'My-bot 서버가 멈췄습니다', detail: `${serverFailure}\n\n서버 로그: ${serverLog}\n${serverOutput.trim().split('\n').slice(-12).join('\n')}`, buttons: ['다시 시작', '종료'], defaultId: 0, cancelId: 1, noLink: true });
    if (response !== 0 || quitting) { app.quit(); return; }
    serverFailure = '';
    ownedServer = null;
    await ensureServer();
    for (const window of [mainWindow, panelWindow]) if (window && !window.isDestroyed()) window.webContents.reload();
  } catch (error) {
    showStartupFailure(error);
    app.quit();
  } finally { restartOffered = false; }
}

function secureWindow(window: BrowserWindow, panel: boolean): void {
  const allowedURL = new URL(panel ? '/?desktop=panel' : '/', origin).href;
  window.webContents.setWindowOpenHandler(({ url }) => {
    void openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== allowedURL) { event.preventDefault(); void openExternal(url); }
  });
  window.webContents.on('will-frame-navigate', event => {
    if (event.isMainFrame) { if (event.url !== allowedURL) event.preventDefault(); return; }
    // Subframes may only load sandboxed artifact previews served (with their own CSP) by this server.
    try {
      const url = new URL(event.url);
      if (url.origin === origin && /^\/api\/artifacts\/[^/]+\/(content|visual)$/.test(url.pathname)) return;
    } catch { /* Unparseable URLs are blocked below. */ }
    event.preventDefault();
  });
  window.webContents.on('will-redirect', (event, url) => {
    if (url !== allowedURL) event.preventDefault();
  });
  window.webContents.on('will-attach-webview', event => { event.preventDefault(); });
  // A preview with unsaved edits asks to keep its page (beforeunload), which cancels the quit after the server and tray
  // are already gone: a window with nothing behind it, and on an update restart an app that never comes back.
  window.webContents.on('will-prevent-unload', event => { if (quitting) event.preventDefault(); });
  window.webContents.on('context-menu', (_event, params) => {
    if (!params.isEditable) return;
    const ko = preferences.locale === 'ko';
    const template: MenuItemConstructorOptions[] = [];
    if (params.misspelledWord) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 6)) template.push({ label: suggestion, click: () => window.webContents.replaceMisspelling(suggestion) });
      if (!params.dictionarySuggestions.length) template.push({ label: ko ? '추천 단어 없음' : 'No suggestions', enabled: false });
      template.push({ label: ko ? '사전에 추가' : 'Add to dictionary', click: () => { window.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord); } }, { type: 'separator' });
    }
    template.push({ role: 'cut', enabled: params.editFlags.canCut }, { role: 'copy', enabled: params.editFlags.canCopy }, { role: 'paste', enabled: params.editFlags.canPaste }, { type: 'separator' }, { role: 'selectAll' });
    Menu.buildFromTemplate(template).popup({ window });
  });
  const trusted = (contents: Electron.WebContents | null, requestingOrigin: string): boolean => {
    if (!contents || (contents !== mainWindow?.webContents && contents !== panelWindow?.webContents)) return false;
    const expected = origin;
    try { return new URL(requestingOrigin).origin === expected && new URL(contents.getURL()).origin === expected; } catch { return false; }
  };
  // Copy buttons (device login codes, code blocks, messages) write through navigator.clipboard, which Electron asks
  // for as clipboard-sanitized-write; reading the clipboard stays denied.
  const clipboardWrite = (permission: string, contents: Electron.WebContents | null, requestingOrigin: string) => permission === 'clipboard-sanitized-write' && trusted(contents, requestingOrigin);
  window.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(clipboardWrite(permission, contents, details.requestingUrl));
  });
  window.webContents.session.setPermissionCheckHandler((contents, permission, requestingOrigin) => clipboardWrite(permission, contents, requestingOrigin));
}

async function openExternal(value: string): Promise<void> {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) await shell.openExternal(url.href);
  } catch { /* Invalid or unsupported external URLs stay blocked. */ }
}

/**
 * Windows/Linux: the window controls are drawn over the app's own 52px header row (as macOS's inset traffic lights
 * are), so no separate title bar or menu bar row; menu accelerators stay registered. Symbols follow the app theme.
 */
function titleBarOverlay(): Electron.TitleBarOverlay {
  return { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#ececec' : '#1f1f1f', height: 52 };
}

let zoom = 1;
function syncMacControls(window: BrowserWindow): void {
  if (process.platform !== 'darwin') return;
  const { position, left, top } = macWindowControls(zoom, window.isFullScreen());
  if (!window.isFullScreen()) window.setWindowButtonPosition(position);
  window.webContents.send('desktop:windowInsets', left, top);
}

/** The main window's zoom, kept across restarts (the panel is on another host, so it stays at 100%). */
function applyZoom(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.setZoomFactor(zoom);
  syncMacControls(mainWindow);
}
function changeZoom(direction: 1 | -1 | 0): void {
  const next = nextZoom(zoom, direction);
  if (next === zoom) return;
  zoom = next; applyZoom();
  void persistState().catch(() => undefined);
}
/** ⌘/Ctrl +, −, 0 in a My-bot window, whatever the keyboard layout (the View menu only shows them). */
function zoomKeys(window: BrowserWindow): void {
  window.webContents.on('before-input-event', (event, input) => {
    const direction = zoomKey(input, process.platform === 'darwin');
    if (direction === undefined) return;
    event.preventDefault();
    changeZoom(direction);
  });
  window.webContents.on('did-finish-load', applyZoom);
}

function mainLoadFailed(window: BrowserWindow, error: Error & { code?: string; errno?: number }): void {
  if (window !== mainWindow || window.isDestroyed() || quitting || updateRestarting || restartOffered) return;
  if (error.code === 'ERR_ABORTED' || error.errno === -3) return;
  // A failed navigation leaves a live error page. Don't focus it on the next tray/shortcut activation.
  window.destroy();
  const refused = error.code === 'ERR_CONNECTION_REFUSED' || error.errno === -102;
  const ko = preferences.locale === 'ko';
  if (!refused) {
    dialog.showErrorBox(ko ? 'My-bot을 열 수 없습니다' : 'My-bot could not open', error.message);
    return;
  }
  // The child may still own the port without accepting connections. Never spawn a second server
  // alongside it. A confirmed relaunch goes through before-quit and stops only our own child.
  const response = dialog.showMessageBoxSync({
    type: 'error', title: 'My-bot',
    message: ko ? 'My-bot 서버에 연결할 수 없습니다' : 'Cannot connect to the My-bot server',
    detail: (ko ? '앱을 다시 시작하면 진행 중인 작업이 중단될 수 있습니다.' : 'Restarting the app may interrupt running tasks.') + `\n\n${error.message}`,
    buttons: ko ? ['앱 다시 시작', '취소'] : ['Restart app', 'Cancel'],
    defaultId: 1, cancelId: 1, noLink: true,
  });
  if (response === 0 && !quitting && !updateRestarting) {
    app.relaunch(relaunchOptions());
    app.quit();
  }
}

function showMain(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    rendererReady = false;
    commandReady = false;
    mainWindow = new BrowserWindow({
      title: 'My-bot', icon: path.join(root, 'dist/web/my-bot.png'), width: 1220, height: 850, minWidth: 760, minHeight: 540, show: false,
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
      ...(process.platform === 'darwin' ? { trafficLightPosition: macWindowControls(zoom, false).position } : { titleBarOverlay: titleBarOverlay() }),
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#161616' : '#ffffff',
      webPreferences: { preload: preloadPath, nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false },
    });
    const window = mainWindow;
    secureWindow(window, false);
    zoomKeys(window);
    if (process.platform === 'darwin') {
      window.on('enter-full-screen', () => syncMacControls(window));
      window.on('leave-full-screen', () => syncMacControls(window));
    }
    window.webContents.on('did-start-loading', () => { rendererReady = false; commandReady = false; });
    window.once('ready-to-show', () => { if (!quitting) { window.show(); window.focus(); } });
    window.on('focus', () => { if (viewedSession) markRead(viewedSession); });
    window.on('close', event => {
      if (!quitting && state.sessionId) { event.preventDefault(); window.hide(); }
    });
    // A main window hidden behind the mounted quick chat is destroyed after a while to free its renderer; showMain recreates it.
    let release: NodeJS.Timeout | undefined;
    window.on('hide', () => { clearTimeout(release); release = setTimeout(() => { if (!quitting && !window.isDestroyed() && !window.isVisible()) window.destroy(); }, 10 * 60_000); });
    window.on('show', () => clearTimeout(release));
    window.on('closed', () => { clearTimeout(release); if (mainWindow === window) { mainWindow = null; rendererReady = false; } });
    // Chromium also fires did-finish-load for its network error page.
    void window.loadURL(origin).then(
      () => console.log(`My-bot desktop ready pid=${process.pid} origin=${origin}`),
      error => mainLoadFailed(window, error),
    );
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

/** The orb's resting display: the one it was last placed on, else any connected display it has a remembered spot on, else the primary. */
function restingDisplay(): Display {
  const displays = screen.getAllDisplays();
  return displays.find(display => String(display.id) === orbDisplayId) ?? displays.find(display => orbAnchors.has(String(display.id))) ?? screen.getPrimaryDisplay();
}

/** Range of orb centres inside a work area, edge margin included. */
function orbRange(area: Rectangle): { left: number; right: number; top: number; bottom: number } {
  const { orb, margin } = desktopPanelMetrics;
  const left = area.x + margin + orb / 2;
  const top = area.y + margin + orb / 2;
  return { left, right: Math.max(left, area.x + area.width - margin - orb / 2), top, bottom: Math.max(top, area.y + area.height - margin - orb / 2) };
}

function anchorCentre(display: Display, anchor: OrbAnchor): Point {
  const { left, right, top, bottom } = orbRange(display.workArea);
  return { x: Math.round(left + (right - left) * anchor.x), y: Math.round(top + (bottom - top) * anchor.y) };
}

/** Distance within which a released orb is pulled flush to a screen edge. */
const orbMagnet = 28;

/** Anchor for a released orb: it stays where it was dropped, pulled flush to any screen edge it was dropped near. */
function placeAnchor(point: Point): { display: Display; anchor: OrbAnchor } {
  const display = screen.getDisplayNearestPoint({ x: Math.round(point.x), y: Math.round(point.y) });
  const { left, right, top, bottom } = orbRange(display.workArea);
  const fraction = (value: number, start: number, end: number) => {
    if (end <= start) return 0.5;
    if (value - start < orbMagnet) return 0;
    if (end - value < orbMagnet) return 1;
    return Math.max(0, Math.min(1, (value - start) / (end - start)));
  };
  return { display, anchor: { x: fraction(point.x, left, right), y: fraction(point.y, top, bottom) } };
}

/** Current orb centre and its display's work area. A dragged orb stays fully on its nearest display. */
function orbCentre(): { centre: Point; area: Rectangle } {
  const half = desktopPanelMetrics.orb / 2;
  if (orbPoint) {
    const area = screen.getDisplayNearestPoint({ x: Math.round(orbPoint.x), y: Math.round(orbPoint.y) }).workArea;
    return { area, centre: { x: Math.max(area.x + half, Math.min(area.x + area.width - half, orbPoint.x)), y: Math.max(area.y + half, Math.min(area.y + area.height - half, orbPoint.y)) } };
  }
  const display = restingDisplay();
  return { area: display.workArea, centre: anchorCentre(display, orbAnchors.get(String(display.id)) ?? { x: 1, y: 0.82 }) };
}

/**
 * Sizes the transparent panel window around what it shows. Beside the orb, the requested surface opens toward the screen's
 * interior and grows up from the orb's bottom edge (lower half) or down from its top edge (upper half); the renderer
 * anchors the orb and surface to the same window edges, so growth never moves the orb. The quick bar is centred on the
 * display it was summoned on, without the orb.
 */
function layoutPanel(): void {
  const { orb, gap, pad, margin } = desktopPanelMetrics;
  const request = panelLayout;
  let bounds: Rectangle;
  if (request.surface === 'quickbar') {
    const area = (screen.getAllDisplays().find(display => display.id === quickbarDisplay?.id) ?? screen.getDisplayNearestPoint(screen.getCursorScreenPoint())).workArea;
    state.maxContentWidth = Math.max(0, area.width - 2 * pad);
    state.maxContentHeight = Math.max(0, area.height - 2 * pad);
    const width = Math.ceil(Math.min(request.width, state.maxContentWidth) + 2 * pad);
    const height = Math.ceil(Math.min(request.height, state.maxContentHeight) + 2 * pad);
    bounds = { x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round(Math.min(area.height * 0.24, area.height - height)), width, height };
  } else {
    const { centre, area } = orbCentre();
    const half = orb / 2;
    state.composerSide = centre.x < area.x + area.width / 2 ? 'right' : 'left';
    state.menuSide = centre.y > area.y + area.height / 2 ? 'above' : 'below';
    state.maxContentWidth = Math.max(0, Math.floor(state.composerSide === 'right' ? area.x + area.width - margin - (centre.x + half + gap) : centre.x - half - gap - area.x - margin));
    state.maxContentHeight = Math.max(orb, Math.floor(state.menuSide === 'above' ? centre.y + half - area.y - margin : area.y + area.height - margin - (centre.y - half)));
    const content = request.surface === 'none' ? null : { width: Math.min(request.width, state.maxContentWidth), height: Math.min(request.height, state.maxContentHeight) };
    const width = Math.ceil(2 * pad + orb + (content ? gap + content.width : 0));
    const height = Math.ceil(2 * pad + Math.max(orb, content?.height ?? 0));
    const x = state.composerSide === 'right' ? centre.x - half - pad : centre.x + half + pad - width;
    const y = state.menuSide === 'above' ? centre.y + half + pad - height : centre.y - half - pad;
    bounds = { x: Math.round(x), y: Math.round(y), width, height };
  }
  state.surface = request.surface;
  if (panelWindow && !panelWindow.isDestroyed()) panelWindow.setBounds(bounds, false);
  publishState();
}

/** Releases a dragged orb where it was dropped (pulled flush to a nearby edge) and remembers that spot for its display. */
function settleOrb(): void {
  if (!orbPoint) return;
  const start = orbCentre().centre;
  const { display, anchor } = placeAnchor(start);
  orbAnchors.set(String(display.id), anchor);
  orbDisplayId = String(display.id);
  const target = anchorCentre(display, anchor);
  clearInterval(orbSpring);
  if (systemPreferences.getAnimationSettings().prefersReducedMotion) { orbPoint = null; layoutPanel(); return; }
  // Slightly under-damped spring (ζ ≈ 0.75): a soft landing with a few pixels of overshoot in about 300 ms.
  const stiffness = 420, damping = 31, step = 1 / 60;
  const position = { ...start }, velocity = { x: 0, y: 0 };
  orbSpring = setInterval(() => {
    for (const axis of ['x', 'y'] as const) {
      velocity[axis] += (stiffness * (target[axis] - position[axis]) - damping * velocity[axis]) * step;
      position[axis] += velocity[axis] * step;
    }
    if (Math.hypot(target.x - position.x, target.y - position.y) < 0.5 && Math.hypot(velocity.x, velocity.y) < 8) {
      clearInterval(orbSpring);
      orbSpring = undefined;
      orbPoint = null;
    } else orbPoint = { ...position };
    layoutPanel();
  }, 16);
}

function resetPanelLayout(): void {
  clearInterval(orbSpring);
  orbSpring = undefined;
  orbPoint = null;
  moving = null;
  panelLayout = { surface: 'none', width: 0, height: 0 };
}

async function mountSession(value: unknown): Promise<void> {
  const generation = ++mountGeneration;
  const sessionId = await validateSession(value);
  if (generation !== mountGeneration || quitting) return;
  state.sessionId = sessionId;
  lastSession = sessionId;
  if (!panelWindow || panelWindow.isDestroyed()) {
    resetPanelLayout();
    panelInteractive = false;
    panelWindow = new BrowserWindow({
      title: 'My-bot Quick Chat', width: 2 * desktopPanelMetrics.pad + desktopPanelMetrics.orb, height: 2 * desktopPanelMetrics.pad + desktopPanelMetrics.orb, type: 'panel',
      frame: false, transparent: true, hasShadow: false, resizable: false, minimizable: false,
      maximizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, show: false,
      backgroundColor: '#00000000',
      webPreferences: { preload: preloadPath, nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false, partition: panelPartition },
    });
    const window = panelWindow;
    secureWindow(window, true);
    window.setIgnoreMouseEvents(true, { forward: true });
    window.setAlwaysOnTop(true, 'floating');
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    window.once('ready-to-show', () => { if (!quitting && panelWindow === window) window.showInactive(); });
    window.on('focus', () => { if (state.sessionId) markRead(state.sessionId); });
    window.on('closed', () => {
      if (panelWindow !== window) return;
      panelWindow = null;
      if (!quitting) {
        state.sessionId = null;
        resetPanelLayout();
        publishState();
        updateMenu();
        void persistState().catch(error => { dialog.showErrorBox('Desktop state could not be saved', String(error)); });
      }
    });
    layoutPanel();
    try { await window.loadURL(`${origin}/?desktop=panel`); }
    catch (error) { unmountSession(); throw error; }
  } else {
    panelWindow.setIgnoreMouseEvents(!panelInteractive, { forward: true });
    layoutPanel();
    panelWindow.showInactive();
  }
  updateMenu();
  await persistState();
}

function unmountSession(): void {
  ++mountGeneration;
  state.sessionId = null;
  resetPanelLayout();
  const window = panelWindow;
  panelWindow = null;
  window?.destroy();
  publishState();
  updateMenu();
}

/** Rebuilds mount-dependent native surfaces: app menu, capture shortcut (active only while mounted) and tray. */
function updateMenu(): void {
  syncCaptureShortcut();
  scheduleTray();
  const template: MenuItemConstructorOptions[] = [{
    label: 'My-bot', submenu: [
      { label: 'Open My-bot', click: () => { showMain(); } },
      { label: 'New Conversation', accelerator: 'CmdOrCtrl+N', click: () => dispatchCommand('new-session') },
      { label: 'Preferences…', accelerator: 'CmdOrCtrl+,', click: () => dispatchCommand('preferences') },
      { label: 'Search Conversations', accelerator: 'CmdOrCtrl+K', click: () => dispatchCommand('search') },
      { label: 'Open Mounted Conversation', enabled: !!state.sessionId, click: () => { if (state.sessionId) handoffSession(state.sessionId); } },
      { type: 'separator' },
      { label: 'Mount Last Bot', enabled: !state.sessionId && !!lastSession, click: () => { if (lastSession) void mountSession(lastSession).catch(error => { dialog.showErrorBox('Could not mount bot', String(error)); }); } },
      { label: 'Capture Screen into Quick Chat…', enabled: !!state.sessionId, click: () => { void startCapture(); } },
      { label: 'Unmount Bot', enabled: !!state.sessionId, click: () => { unmountSession(); void persistState().catch(error => { dialog.showErrorBox('Desktop state could not be saved', String(error)); }); } },
      { type: 'separator' },
      { label: 'Quit My-bot', accelerator: 'CmdOrCtrl+Q', click: () => { app.quit(); } },
    ],
  }, { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
  // Shown for discovery only: the keys are handled per window (zoomKeys) so + works without Shift and on every layout.
  { label: 'View', submenu: [
    { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', registerAccelerator: false, click: () => changeZoom(0) },
    { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', registerAccelerator: false, click: () => changeZoom(1) },
    { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', registerAccelerator: false, click: () => changeZoom(-1) },
  ] }];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function handoffSession(sessionId: string): void {
  pendingSession = sessionId;
  showMain();
  if (rendererReady && mainWindow) {
    mainWindow.webContents.send('desktop:openSession', pendingSession);
    pendingSession = null;
  }
}

const cabinetId = /^[0-9a-f-]{36}$/i;
/**
 * Opens a 서류함 file or request folder. The server names the location; this side re-checks that it resolves (symlinks
 * included) inside the 서류함 and opens nothing else: Korean documents in Hancom, folders in Finder/Explorer, and a
 * reveal for any file. Attachments are never launched with their default app (A3). `open-output` opens the 서류함's
 * `output/` folder (every result), creating it first, and needs no item id.
 */
async function openCabinet(request: CabinetOpenRequest): Promise<void> {
  const { action, fileId, taskId } = request;
  if (!['open-hancom', 'reveal', 'open-folder', 'open-output'].includes(action)) throw new Error('Unknown cabinet action.');
  if (action === 'open-output') {
    if (fileId !== undefined || taskId !== undefined) throw new Error('The results folder takes no cabinet item.');
    const outputDir = path.join(cabinetRoot, OUTPUT_DIR);
    await mkdir(outputDir, { recursive: true });
    const [rootReal, outputReal] = await Promise.all([realpath(cabinetRoot), realpath(outputDir)]);
    if (!outputReal.startsWith(`${rootReal}${path.sep}`)) throw new Error('서류함 밖의 경로는 열지 않습니다.');
    if (!(await lstat(outputReal)).isDirectory()) throw new Error('폴더가 아닙니다.');
    const failure = await shell.openPath(outputReal);
    if (failure) throw new Error(failure);
    return;
  }
  const id = fileId ?? taskId;
  if (typeof id !== 'string' || !cabinetId.test(id) || (fileId && taskId)) throw new Error('Choose one cabinet item.');
  const response = await serverFetch(`${origin}/api/cabinet/${fileId ? 'files' : 'tasks'}/${id}/location`);
  if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error || '서류함 항목을 찾을 수 없습니다.');
  const location = await response.json() as { path?: string; folder: string };
  const root = await realpath(cabinetRoot);
  const target = action === 'open-folder' ? location.folder : location.path;
  if (typeof target !== 'string') throw new Error('서류함 항목을 찾을 수 없습니다.');
  const real = await realpath(target);
  if (real !== path.resolve(target) || !real.startsWith(`${root}${path.sep}`)) throw new Error('서류함 밖의 경로는 열지 않습니다.');
  const info = await lstat(real);
  if (action === 'open-folder') {
    if (!info.isDirectory()) throw new Error('폴더가 아닙니다.');
    const failure = await shell.openPath(real);
    if (failure) throw new Error(failure);
    return;
  }
  if (!info.isFile()) throw new Error('파일이 아닙니다.');
  if (action === 'reveal') { shell.showItemInFolder(real); return; }
  if (!isKoreanDocumentName(real)) throw new Error('한컴으로는 한글 문서만 엽니다.');
  if (process.platform === 'darwin') {
    await exec('/usr/bin/open', ['-a', 'Hancom Office HWP', real]).catch((error: Error & { stderr?: string }) => {
      const detail = (error.stderr || error.message).trim();
      throw new Error(`한컴오피스 한글로 열지 못함 · 설치 여부 확인${detail ? `\n${detail}` : ''}`, { cause: error });
    });
  }
  else { const failure = await shell.openPath(real); if (failure) throw new Error(failure); }
}

function authorize(event: IpcMainInvokeEvent | IpcMainEvent, capability: 'both' | 'main' | 'panel'): 'main' | 'panel' {
  const window = event.sender === mainWindow?.webContents ? mainWindow : event.sender === panelWindow?.webContents ? panelWindow : null;
  if (!window || window.isDestroyed() || event.senderFrame !== event.sender.mainFrame) throw new Error('Desktop IPC is only available to its trusted main frame.');
  const role = window === mainWindow ? 'main' : 'panel';
  const url = new URL(event.senderFrame.url);
  if (url.origin !== origin || url.pathname !== '/' || url.hash || url.search !== (role === 'panel' ? '?desktop=panel' : '')) throw new Error('Untrusted desktop origin.');
  if (capability !== 'both' && role !== capability) throw new Error('This desktop capability is not available in this window.');
  return role;
}

function registerIPC(): void {
  ipcMain.handle('desktop:readState', event => { authorize(event, 'both'); return { ...state }; });
  ipcMain.handle('desktop:claudeChats', (event, action: unknown) => {
    authorize(event, 'main');
    if (action === 'status') return claude.status();
    if (action === 'login') return claude.login();
    if (action === 'sync') return claude.sync(true);
    if (action === 'logout') return claude.logout();
    throw new Error('Unknown Claude chats action.');
  });
  ipcMain.handle('desktop:nativeStatus', event => { authorize(event, 'both'); return nativeStatus(); });
  ipcMain.handle('desktop:refreshPreferences', async event => { authorize(event, 'both'); await refreshPreferences(); return nativeStatus(); });
  ipcMain.handle('desktop:restartForUpdate', async event => { authorize(event, 'main'); await restartForUpdate(); });
  ipcMain.handle('desktop:relaunch', async event => { authorize(event, 'main'); await relaunch(); });
  ipcMain.handle('desktop:capture', event => {
    authorize(event, 'panel');
    // Runs in the background; the outcome arrives through desktop:capture so overlay selection never blocks IPC.
    void startCapture();
  });
  ipcMain.handle('desktop:openSystemSettings', async (event, pane: unknown) => {
    authorize(event, 'both');
    if (pane !== 'notifications' && pane !== 'screen-recording') throw new Error('Unknown settings pane.');
    await openSystemSettings(pane);
  });
  ipcMain.handle('desktop:openCabinet', async (event, request: unknown) => {
    authorize(event, 'main');
    if (!request || typeof request !== 'object') throw new Error('Invalid cabinet request.');
    await openCabinet(request as CabinetOpenRequest);
  });
  ipcMain.handle('desktop:testNotification', async event => {
    authorize(event, 'main');
    if (!Notification.isSupported()) throw new Error('This OS does not support native notifications.');
    appNotification(preferences.locale === 'ko' ? '알림 테스트\n알림에는 대화 내용이 보이지 않음' : 'Test notification\nNotifications never show conversation content');
    return nativeStatus();
  });
  registerCaptureIPC();
  ipcMain.handle('desktop:markRead', async (event, value: unknown) => {
    const role = authorize(event, 'both');
    if (role === 'panel' && value !== state.sessionId) throw new Error('The quick panel can only mark its mounted conversation read.');
    const sessionId = await validateSession(value);
    if (role === 'main') viewedSession = sessionId;
    const window = role === 'main' ? mainWindow : panelWindow;
    if (window?.isFocused()) markRead(sessionId);
  });
  ipcMain.on('desktop:commandListenerReady', event => {
    try { authorize(event, 'main'); } catch { return; }
    commandReady = true;
    if (pendingCommand) { event.sender.send('desktop:command', pendingCommand); pendingCommand = null; }
  });
  ipcMain.handle('desktop:mount', async (event, sessionId: unknown) => { authorize(event, 'both'); await mountSession(sessionId); });
  ipcMain.handle('desktop:unmount', async event => { authorize(event, 'both'); unmountSession(); await persistState(); });
  ipcMain.handle('desktop:openSession', async (event, value: unknown) => {
    const role = authorize(event, 'both');
    if (role === 'panel' && value !== state.sessionId) throw new Error('The quick panel can only open its mounted conversation.');
    const sessionId = await validateSession(value);
    handoffSession(sessionId);
  });
  ipcMain.handle('desktop:setInteractive', (event, interactive: unknown) => {
    authorize(event, 'panel');
    if (typeof interactive !== 'boolean') throw new Error('Interactive must be boolean.');
    panelInteractive = interactive;
    panelWindow?.setIgnoreMouseEvents(!interactive && !moving, { forward: true });
  });
  ipcMain.handle('desktop:beginMove', event => {
    authorize(event, 'panel');
    if (!panelWindow) return;
    clearInterval(orbSpring);
    orbSpring = undefined;
    moving = { cursor: screen.getCursorScreenPoint(), orb: orbCentre().centre };
    panelWindow.setIgnoreMouseEvents(false);
  });
  ipcMain.handle('desktop:move', event => {
    authorize(event, 'panel');
    if (!moving) return;
    const cursor = screen.getCursorScreenPoint();
    orbPoint = { x: moving.orb.x + cursor.x - moving.cursor.x, y: moving.orb.y + cursor.y - moving.cursor.y };
    layoutPanel();
  });
  ipcMain.handle('desktop:endMove', async event => {
    authorize(event, 'panel');
    if (moving) {
      const cursor = screen.getCursorScreenPoint();
      orbPoint = { x: moving.orb.x + cursor.x - moving.cursor.x, y: moving.orb.y + cursor.y - moving.cursor.y };
      moving = null;
      panelWindow?.setIgnoreMouseEvents(!panelInteractive, { forward: true });
      settleOrb();
      await persistState();
    }
  });
  ipcMain.handle('desktop:setLayout', (event, value: unknown) => {
    authorize(event, 'panel');
    const request = value && typeof value === 'object' ? value as Partial<Record<keyof DesktopLayoutRequest, unknown>> : {};
    const size = (dimension: unknown) => typeof dimension === 'number' && Number.isFinite(dimension) && dimension >= 0 && dimension <= 10000;
    if (!desktopSurfaces.includes(request.surface as DesktopSurface) || !size(request.width) || !size(request.height)) throw new Error('Invalid panel layout.');
    const surface = request.surface as DesktopSurface;
    if (surface === 'quickbar' && panelLayout.surface !== 'quickbar') quickbarDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    panelLayout = { surface, width: Math.ceil(request.width as number), height: Math.ceil(request.height as number) };
    layoutPanel();
  });
  ipcMain.on('desktop:sessionListenerReady', event => {
    try { authorize(event, 'main'); } catch { return; }
    rendererReady = true;
    if (pendingSession) { event.sender.send('desktop:openSession', pendingSession); pendingSession = null; }
  });
}

async function restoreState(): Promise<void> {
  let saved: { sessionId?: unknown; mounted?: unknown; orb?: { display?: unknown; anchors?: Record<string, unknown> }; avatar?: { x?: unknown; y?: unknown }; unread?: Record<string, unknown>; activityCursor?: unknown; notifiedSweep?: unknown; notifiedEventNotice?: unknown; notifiedInitiative?: unknown; notifiedMailOwners?: unknown; zoom?: unknown };
  try { saved = JSON.parse(await readFile(stateFile, 'utf8')); }
  catch { return; }
  if (!saved || typeof saved !== 'object') return;
  if (saved.unread && typeof saved.unread === 'object') for (const [id, count] of Object.entries(saved.unread)) {
    if (/^[a-zA-Z0-9_-]{1,128}$/.test(id) && typeof count === 'number' && Number.isSafeInteger(count) && count > 0) unread.set(id, count);
  }
  if (typeof saved.activityCursor === 'string' && /^\d{1,20}$/.test(saved.activityCursor)) activityCursor = saved.activityCursor;
  if (typeof saved.notifiedSweep === 'string') notifiedSweep = saved.notifiedSweep;
  if (Number.isSafeInteger(saved.notifiedEventNotice)) notifiedEventNotice = saved.notifiedEventNotice as number;
  if (Number.isSafeInteger(saved.notifiedInitiative)) notifiedInitiative = saved.notifiedInitiative as number;
  if (Number.isSafeInteger(saved.notifiedMailOwners)) notifiedMailOwners = saved.notifiedMailOwners as number;
  if (typeof saved.zoom === 'number' && (ZOOM_FACTORS as readonly number[]).includes(saved.zoom)) { zoom = saved.zoom; applyZoom(); }
  updateBadge();
  if (saved.orb && typeof saved.orb === 'object') {
    if (typeof saved.orb.display === 'string' && /^\d{1,20}$/.test(saved.orb.display)) orbDisplayId = saved.orb.display;
    if (saved.orb.anchors && typeof saved.orb.anchors === 'object') for (const [id, value] of Object.entries(saved.orb.anchors)) {
      const anchor = value as { x?: unknown; y?: unknown; edge?: unknown } | null;
      const unit = (number: unknown): number is number => typeof number === 'number' && number >= 0 && number <= 1;
      if (!/^\d{1,20}$/.test(id) || !anchor || !unit(anchor.y)) continue;
      // Anchors saved while the orb snapped to side edges carry `edge` instead of `x`.
      const x = unit(anchor.x) ? anchor.x : anchor.edge === 'left' ? 0 : anchor.edge === 'right' ? 1 : null;
      if (x !== null) orbAnchors.set(id, { x, y: anchor.y });
    }
  } else if (typeof saved.avatar?.x === 'number' && Number.isFinite(saved.avatar.x) && typeof saved.avatar.y === 'number' && Number.isFinite(saved.avatar.y)) {
    // Free position saved by the original avatar panel.
    const { display, anchor } = placeAnchor({ x: saved.avatar.x, y: saved.avatar.y });
    orbAnchors.set(String(display.id), anchor);
    orbDisplayId = String(display.id);
  }
  layoutPanel();
  if (typeof saved.sessionId !== 'string') return;
  try {
    lastSession = await validateSession(saved.sessionId);
    if (saved.mounted === true) await mountSession(lastSession);
  } catch {
    lastSession = null;
    unmountSession();
    await persistState();
  }
  updateMenu();
}

async function stopOwnedServer(): Promise<void> {
  const child = ownedServer;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => { child.once('exit', () => { resolve(); }); });
  // Windows: kill() would be TerminateProcess, so ask over IPC for the same graceful shutdown SIGTERM triggers elsewhere.
  if (process.platform === 'win32' && child.connected) child.send('shutdown');
  else child.kill('SIGTERM');
  await Promise.race([exited, delay(5000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([exited, delay(1000)]);
  }
}

/**
 * Windows shows toasts only for an AppUserModelID backed by a Start-menu shortcut, which a folder app has no installer
 * to create; the shortcut is (re)written to point at this executable.
 */
function registerWindowsShortcut(): void {
  app.setAppUserModelId(bundleId);
  const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'My-bot.lnk');
  let current: ShortcutDetails | undefined;
  try { current = shell.readShortcutLink(link); } catch { /* No shortcut yet. */ }
  if (current?.target === process.execPath && current.appUserModelId === bundleId) return;
  if (!shell.writeShortcutLink(link, current ? 'replace' : 'create', { target: process.execPath, appUserModelId: bundleId, description: 'My-bot', icon: process.execPath, iconIndex: 0 })) console.warn(`Could not write ${link}; notifications may not appear.`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('open-url', (event, url) => { event.preventDefault(); queueDeepLink(url); });
  for (const argument of process.argv) queueDeepLink(argument);
  app.on('second-instance', (_event, argv) => {
    const links = argv.filter(argument => argument.toLowerCase().startsWith(`${deepLinkScheme}:`));
    for (const link of links) queueDeepLink(link);
    // Still starting: bring the startup window forward (the link waits in the queue until the server is ready).
    if (!initialized && startupWindow && !startupWindow.isDestroyed()) { if (startupWindow.isMinimized()) startupWindow.restore(); startupWindow.show(); startupWindow.focus(); }
    if (initialized && !quitting && !links.length) showMain();
    // The helper gave up while this app was already open again.
    if (initialized && !quitting && argv.includes(UPDATE_FAILED_FLAG)) void reportFailedUpdate();
  });
  app.on('activate', () => {
    // Focusing the floating chat also activates the app; only explicit handoff opens its main window.
    if (initialized && !quitting && !state.sessionId) showMain();
  });
  // The menu-bar tray keeps My-bot available after its windows close.
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !state.sessionId && !tray) app.quit(); });
  app.on('before-quit', event => {
    quitting = true;
    activityController.abort();
    globalShortcut.unregisterAll();
    clearTimeout(trayTimer);
    tray?.destroy();
    tray = null;
    if (cleanupComplete) return;
    event.preventDefault();
    if (cleanupStarted) return;
    cleanupStarted = true;
    void (async () => {
      await persistState().catch(() => undefined);
      await stopOwnedServer();
      cleanupComplete = true;
      app.quit();
    })();
  });
  process.on('SIGINT', () => { app.quit(); });
  process.on('SIGTERM', () => { app.quit(); });
  void app.whenReady().then(async () => {
    app.dock?.setIcon(path.join(root, 'dist/web/my-bot.png'));
    if (standalone && process.platform === 'win32') registerWindowsShortcut();
    registerIPC();
    if (process.platform !== 'darwin') nativeTheme.on('updated', () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitleBarOverlay(titleBarOverlay()); });
    if (app.isPackaged && !app.isDefaultProtocolClient(deepLinkScheme)) app.setAsDefaultProtocolClient(deepLinkScheme);
    showStartupWindow();
    await ensureServer();
    if (quitting) return;
    if (installCheck && standalone && process.platform === 'win32' && !ownedServer) {
      throw new StartupError('port', 'Another server started on port 4318 during installation.');
    }
    initialized = true;
    tray = new DesktopTray({
      openMain: showMain,
      openSession: id => { void validateSession(id).then(sessionId => { markRead(sessionId); handoffSession(sessionId); }).catch(error => { dialog.showErrorBox('My-bot', error instanceof Error ? error.message : String(error)); }); },
      mount: id => { void mountSession(id).catch(error => { dialog.showErrorBox('Could not mount bot', error instanceof Error ? error.message : String(error)); }); },
      unmount: () => { unmountSession(); void persistState().catch(error => { dialog.showErrorBox('Desktop state could not be saved', String(error)); }); },
      quickChat: openCompanion,
      capture: () => { void startCapture(); },
      preferences: () => dispatchCommand('preferences'),
      quit: () => app.quit(),
    }, path.join(root, process.platform === 'darwin' ? 'dist/web/my-bot-trayTemplate.png' : 'dist/web/my-bot.png'));
    updateMenu();
    showMain();
    closeStartupWindow();
    await restoreState();
    await refreshPreferences();
    await reportInstallStart(true);
    void consumeActivity();
    void drainDeepLinks();
    void claude.start();
    const displayChanged = () => {
      layoutPanel();
      void persistState().catch(error => { dialog.showErrorBox('Desktop position could not be saved', String(error)); });
    };
    screen.on('display-added', displayChanged);
    screen.on('display-removed', displayChanged);
    screen.on('display-metrics-changed', displayChanged);
    if (process.argv.includes(UPDATE_FAILED_FLAG)) await reportFailedUpdate();
    else await checkUpdateRecord();
  }).catch(async error => {
    if (quitting) return;
    await reportInstallStart(false);
    closeStartupWindow();
    showStartupFailure(error);
    app.quit();
  });
}
