import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { Request, Response } from 'express';
import puppeteer from 'puppeteer-core';
import type { Browser, CDPSession, Page, KeyInput, ElementHandle, Protocol } from 'puppeteer-core';
import { z } from 'zod';
import { FeatureError, requireSession, route } from './feature-context.js';
import type { FeatureContext, FeatureService } from './feature-context.js';
import { taskRegistry } from './tasks.js';
import { mountValue } from './tool-bridge.js';
import { readWorkspaceFile, uploadFile } from './files.js';
import { fillInPage, fillableFrames, normalizeFillOrigin, secretsInPage, validateFillFields } from './computer-fill.js';
import type { SecureFillKind, SecureFillRequest, SecureFillResult } from './computer-fill.js';
import { bridgeSource, installWebAuthn } from './webauthn.js';
import type { WebAuthnOutcome, WebAuthnService } from './webauthn.js';
import type { BrowserRecording, BrowserRecordingStep, ComputerStatus } from '../shared/computer.js';

export type { SecureFillKind, SecureFillRequest, SecureFillResult } from './computer-fill.js';

const exec = promisify(execFile);
export const computerImage = process.env.AGENT_DESK_COMPUTER_IMAGE || 'agent-desk-computer:local';
const viewport = { width: 1280, height: 800 };
const live = { maxFps: 8, maxViewers: 4, quality: 60 };
const maximumFile = 32 * 1024 * 1024;
const token = () => randomBytes(32).toString('hex');
const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const text = (value: unknown, max = 4096): string => {
  if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) throw new FeatureError(400, '올바른 문자열이 필요합니다.');
  return value;
};
const number = (value: unknown, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new FeatureError(400, '입력 좌표/범위가 올바르지 않습니다.');
  return value;
};
const filename = (value: unknown): string => {
  const name = text(value, 200);
  if (name === '.' || name === '..' || /[/\\\x00-\x1f\x7f]/.test(name)) throw new FeatureError(400, '파일명만 입력하세요. 경로는 허용되지 않습니다.');
  return name;
};
function safeUrl(value: string): string {
  try { const url = new URL(value); return `${url.origin}${url.pathname}`; } catch { return 'about:blank'; }
}
function navigation(value: unknown): string {
  let url: URL;
  try { url = new URL(text(value)); } catch { throw new FeatureError(400, '올바른 HTTP(S) 주소가 필요합니다.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new FeatureError(400, '인증정보 없는 HTTP(S) 주소만 허용됩니다.');
  return url.href;
}
const blankUrl = (url: string) => !url || url === 'about:blank' || url.startsWith('chrome://newtab') || url.startsWith('chrome://new-tab-page');

// Human live input (pointer/wheel/keyboard/IME/paste). Model tools never reach these shapes.
const modifiers = z.number().int().min(0).max(15).default(0);
const coordinate = (max: number) => z.number().finite().min(0).max(max);
const liveInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('pointer'), type: z.enum(['down', 'up', 'move']), x: coordinate(viewport.width), y: coordinate(viewport.height), button: z.enum(['none', 'left', 'middle', 'right']).default('none'), buttons: z.number().int().min(0).max(7).default(0), clickCount: z.number().int().min(0).max(3).optional(), modifiers }),
  z.object({ action: z.literal('wheel'), x: coordinate(viewport.width), y: coordinate(viewport.height), deltaX: z.number().finite().min(-4000).max(4000).default(0), deltaY: z.number().finite().min(-4000).max(4000), modifiers }),
  z.object({ action: z.literal('keyboard'), type: z.enum(['down', 'up']), key: z.string().min(1).max(32).regex(/^[^\0\r\n]+$/), code: z.string().max(32).regex(/^[A-Za-z0-9]*$/).default(''), keyCode: z.number().int().min(0).max(255).default(0), location: z.number().int().min(0).max(3).default(0), modifiers, autoRepeat: z.boolean().default(false) }),
  z.object({ action: z.literal('ime'), type: z.enum(['composition', 'commit']), text: z.string().max(16000), selectionStart: z.number().int().min(0).max(16000).optional(), selectionEnd: z.number().int().min(0).max(16000).optional() }),
  z.object({ action: z.literal('paste'), text: z.string().min(1).max(100000) }),
]);
type LiveInput = z.infer<typeof liveInput>;
const savedTabs = z.array(z.object({ url: z.string().max(8192), active: z.boolean() })).max(20);
const bridgeMessage = z.object({ type: z.enum(['get', 'create', 'cancel']), id: z.string().uuid(), options: z.unknown().optional() });

interface Viewer { res: Response; owner: string; busy: boolean; heartbeat: NodeJS.Timeout }
interface Bridge { contexts: Map<number, { origin: string; frameId?: string; isDefault: boolean }>; scriptId: string | null }
interface State {
  id: string; name: string; csrf: string; cdpToken: string; owner: string | null; humanOwned: boolean;
  browser?: Browser; pages: Map<string, Page>; active: string | null;
  queue: Promise<unknown>; error: string | null; recording: BrowserRecording | null;
  clients: Map<string, Promise<CDPSession>>; bridges: Map<string, Bridge>;
  viewers: Set<Viewer>; cast: { pageId: string; client: CDPSession; listener: (event: Protocol.Page.ScreencastFrameEvent) => void } | null;
  lastFrame: string | null; liveSync: Promise<void>; stateTimer: NodeJS.Timeout | null;
  press: { x: number; y: number; selector?: string } | null;
  /** Last agent/human use; idle browsers are put to sleep after IDLE_SLEEP_MS. */
  lastUsed: number;
}

/** Secret-safe fill entry points, one per installed computer service. */
const fillers = new WeakMap<FeatureContext, (sessionId: string, request: SecureFillRequest) => Promise<SecureFillResult>>();
/**
 * Fills detected fields in the session browser's active tab only when its top-level origin equals `request.origin`.
 * Only frames with that same origin are filled (cross-origin payment iframes are reported as missing).
 * Values are never returned, recorded, logged, or exposed to the model; the caller must obtain user approval first.
 */
export async function fillSecureFields(context: FeatureContext, sessionId: string, request: SecureFillRequest): Promise<SecureFillResult> {
  const fill = fillers.get(context);
  if (!fill) throw new FeatureError(503, '컴퓨터 서비스가 실행 중이 아닙니다.');
  return fill(sessionId, request);
}

type PageWork = <T>(sessionId: string, signal: AbortSignal, work: (page: Page) => Promise<T>, options?: { url?: string }) => Promise<T>;
const pageRunners = new WeakMap<FeatureContext, PageWork>();
/**
 * Runs `work` on the session browser's active tab inside the computer's serial queue, starting the
 * container when needed. Throws 423 while the human owns the browser and 409 once `signal` aborts,
 * both before and after `work`. `options.url` navigates first. Feature services use this instead of raw CDP.
 */
export async function withComputerPage<T>(context: FeatureContext, sessionId: string, signal: AbortSignal, work: (page: Page) => Promise<T>, options?: { url?: string }): Promise<T> {
  const run = pageRunners.get(context);
  if (!run) throw new FeatureError(503, '컴퓨터 서비스가 실행 중이 아닙니다.');
  return run(sessionId, signal, work, options);
}

/** A bot browser unused this long is shut down (profile kept) to free memory; it restarts on the next use. */
const IDLE_SLEEP_MS = 10 * 60_000;

export function installComputer(context: FeatureContext): FeatureService {
  const { db } = context.store;
  db.exec(`CREATE TABLE IF NOT EXISTS computer_sessions (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, human_owned INTEGER NOT NULL DEFAULT 0, cdp_token TEXT);
    CREATE TABLE IF NOT EXISTS computer_recordings (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, started_at INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS computer_recordings_session ON computer_recordings(session_id,started_at);`);
  const columns = (db.prepare('PRAGMA table_info(computer_sessions)').all() as { name: string }[]).map(column => column.name);
  if (!columns.includes('cdp_token')) db.exec('ALTER TABLE computer_sessions ADD COLUMN cdp_token TEXT');
  if (!columns.includes('tabs')) db.exec('ALTER TABLE computer_sessions ADD COLUMN tabs TEXT');
  const states = new Map<string, State>();
  const namespace = createHash('sha256').update(context.store.instanceKey).digest('hex').slice(0, 12);
  const webauthn: WebAuthnService = installWebAuthn(context);
  const binding = `__mybotKey${randomBytes(8).toString('hex')}`, resolver = `__mybotKeyResult${randomBytes(8).toString('hex')}`;
  const bridgeScript = bridgeSource(binding, resolver);
  let closed = false;
  // Lifecycle cleanup must reach durable resources after the public session ID is reserved for deletion.
  const internalState = (id: string): State => {
    let current = states.get(id);
    if (!current) {
      const row = db.prepare('SELECT human_owned,cdp_token FROM computer_sessions WHERE session_id=?').get(id) as { human_owned: number; cdp_token: string | null } | undefined;
      const cdpToken = row?.cdp_token || token();
      db.prepare('INSERT INTO computer_sessions(session_id,cdp_token) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET cdp_token=excluded.cdp_token').run(id, cdpToken);
      current = {
        id, name: `mybot-computer-${namespace}-${createHash('sha256').update(id).digest('hex').slice(0, 20)}`, csrf: token(), cdpToken, owner: null, humanOwned: !!row?.human_owned,
        pages: new Map(), active: null, queue: Promise.resolve(), error: null, recording: null, clients: new Map(), bridges: new Map(),
        viewers: new Set(), cast: null, lastFrame: null, liveSync: Promise.resolve(), stateTimer: null, press: null, lastUsed: Date.now(),
      };
      const latest = db.prepare('SELECT data FROM computer_recordings WHERE session_id=? ORDER BY started_at DESC LIMIT 1').get(id) as { data: string } | undefined;
      if (latest) {
        current.recording = JSON.parse(latest.data) as BrowserRecording;
        if (!current.recording.stoppedAt) {
          current.recording.stoppedAt = Date.now();
          db.prepare('UPDATE computer_recordings SET data=? WHERE id=?').run(JSON.stringify(current.recording), current.recording.id);
        }
      }
      states.set(id, current);
    }
    return current;
  };
  const state = (id: string): State => {
    requireSession(context, id);
    if (closed) throw new FeatureError(503, '컴퓨터 서비스가 종료 중입니다.');
    return internalState(id);
  };
  /** `use: false` for read-only polling (status) so it does not keep an idle browser awake. */
  const serial = <T>(s: State, work: () => Promise<T>, use = true): Promise<T> => {
    if (use) s.lastUsed = Date.now();
    const next = s.queue.catch(() => {}).then(work);
    s.queue = next.catch(() => {});
    return next;
  };
  const docker = async (args: string[], timeout = 30000): Promise<string> => {
    try { return (await exec('docker', args, { timeout, maxBuffer: 1024 * 1024 })).stdout.trim(); }
    catch { throw new FeatureError(503, 'Docker 컴퓨터 작업에 실패했습니다. Docker Desktop과 컴퓨터 이미지를 확인한 뒤 복구하세요.'); }
  };
  const inspect = async (s: State): Promise<{ running: boolean; port?: number } | null> => {
    try {
      const result = JSON.parse((await exec('docker', ['inspect', '--format', '{"label":{{json (index .Config.Labels "mybot.computer")}},"running":{{json .State.Running}},"ports":{{json .NetworkSettings.Ports}}}', s.name], { timeout: 5000, maxBuffer: 65536 })).stdout);
      if (result.label !== namespace) throw new FeatureError(409, '다른 런타임 소유의 컨테이너입니다.');
      const binding = result.ports?.['9223/tcp']?.[0];
      if (binding && binding.HostIp !== '127.0.0.1') throw new FeatureError(409, '컴퓨터 포트는 루프백에만 연결되어야 합니다.');
      return { running: !!result.running, port: binding ? Number(binding.HostPort) : undefined };
    } catch (error) { if (error instanceof FeatureError) throw error; return null; }
  };

  // Live view: one CDP screencast per session on the active tab, shared by at most `live.maxViewers` loopback viewers.
  const endViewer = (s: State, viewer: Viewer, reason: string) => {
    if (!s.viewers.delete(viewer)) return;
    clearInterval(viewer.heartbeat);
    try { viewer.res.end(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`); } catch { /* Client already gone. */ }
    syncLive(s);
  };
  const deliverFrame = (s: State, viewer: Viewer, frame: string) => {
    // Private takeover: only the current owner's viewer may see pixels. Checked per frame, not only at connect.
    if (s.humanOwned && !(s.owner && equal(viewer.owner, s.owner))) { endViewer(s, viewer, 'private'); return; }
    if (viewer.busy) return; // Slow viewer: drop frames instead of buffering unbounded JPEGs.
    if (!viewer.res.write(frame)) { viewer.busy = true; viewer.res.once('drain', () => { viewer.busy = false; }); }
  };
  const notifyState = (s: State) => {
    if (s.stateTimer || !s.viewers.size) return;
    s.stateTimer = setTimeout(() => { s.stateTimer = null; for (const viewer of s.viewers) if (!viewer.busy) viewer.res.write('event: state\ndata: {}\n\n'); }, 200);
  };
  const pageClient = (s: State, id: string): Promise<CDPSession> => {
    let client = s.clients.get(id);
    if (!client) {
      const page = s.pages.get(id);
      if (!page || page.isClosed()) throw new FeatureError(404, '열린 브라우저 탭을 선택하세요.');
      client = page.createCDPSession();
      s.clients.set(id, client);
      client.catch(() => { if (s.clients.get(id) === client) s.clients.delete(id); });
    }
    return client;
  };
  function syncLive(s: State): void {
    s.liveSync = s.liveSync.then(async () => {
      const wanted = s.viewers.size && s.browser?.connected && s.active && s.pages.has(s.active) ? s.active : null;
      if (s.cast?.pageId === wanted && wanted) return;
      if (s.cast) {
        const { client, listener } = s.cast;
        s.cast = null;
        client.off('Page.screencastFrame', listener);
        await client.send('Page.stopScreencast').catch(() => {});
      }
      s.lastFrame = null;
      if (!wanted) return;
      const client = await pageClient(s, wanted);
      let next = 0;
      const listener = (event: Protocol.Page.ScreencastFrameEvent) => {
        if (s.cast?.listener !== listener) return;
        const frame = `event: frame\ndata: ${JSON.stringify({ data: event.data, width: event.metadata.deviceWidth, height: event.metadata.deviceHeight })}\n\n`;
        s.lastFrame = frame;
        for (const viewer of s.viewers) deliverFrame(s, viewer, frame);
        // Chromium sends the next frame only after an ack; delaying the ack bounds the frame rate.
        const now = Date.now(), wait = Math.max(0, next - now);
        next = Math.max(now, next) + 1000 / live.maxFps;
        setTimeout(() => { void client.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {}); }, wait);
      };
      s.cast = { pageId: wanted, client, listener };
      client.on('Page.screencastFrame', listener);
      try { await client.send('Page.startScreencast', { format: 'jpeg', quality: live.quality, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1 }); }
      catch (error) { client.off('Page.screencastFrame', listener); if (s.cast?.listener === listener) s.cast = null; throw error; }
    }).catch(() => { /* The next tab/connection change retries; viewers stay attached. */ });
  }

  // Security-key bridge: page options in, origin from Chromium's execution context, result only to the calling context.
  const attachBridge = async (s: State, pageId: string): Promise<void> => {
    let bridge = s.bridges.get(pageId);
    const client = await pageClient(s, pageId);
    if (!bridge) {
      const created: Bridge = { contexts: new Map(), scriptId: null };
      bridge = created;
      s.bridges.set(pageId, created);
      const cancel = (match: (contextId: number) => boolean) => webauthn.broker.cancel(target => target.sessionId === s.id && target.pageId === pageId && match(target.contextId), '페이지가 바뀌어 보안 키 요청이 취소되었습니다.');
      client.on('Runtime.executionContextCreated', ({ context: item }) => { created.contexts.set(item.id, { origin: item.origin, frameId: item.auxData?.frameId, isDefault: item.auxData?.isDefault === true }); });
      client.on('Runtime.executionContextDestroyed', ({ executionContextId }) => { created.contexts.delete(executionContextId); cancel(id => id === executionContextId); });
      client.on('Runtime.executionContextsCleared', () => { created.contexts.clear(); cancel(() => true); });
      client.on('Runtime.bindingCalled', event => {
        if (event.name !== binding || event.payload.length > 65536) return;
        let parsed: z.infer<typeof bridgeMessage>;
        try { const result = bridgeMessage.safeParse(JSON.parse(event.payload)); if (!result.success) return; parsed = result.data; } catch { return; }
        const contextId = event.executionContextId, callId = parsed.id;
        const target = { sessionId: s.id, pageId, contextId, callId };
        if (parsed.type === 'cancel') { webauthn.broker.cancel(item => item.sessionId === s.id && item.pageId === pageId && item.contextId === contextId && item.callId === callId); return; }
        // The result is evaluated only inside the execution context that issued this call.
        const deliver = (outcome: WebAuthnOutcome) => { void client.send('Runtime.evaluate', { contextId, expression: `globalThis[${JSON.stringify(resolver)}]?.(${JSON.stringify(callId)}, ${JSON.stringify(outcome)})` }).catch(() => {}); };
        const reject = (message: string) => deliver({ ok: false, error: { name: 'NotAllowedError', message } });
        if (!webauthn.enabled()) { reject('보안 키 전달이 꺼져 있습니다. 컴퓨터 패널에서 켜세요.'); return; }
        const origin = created.contexts.get(contextId);
        if (!origin?.isDefault) { reject('알 수 없는 실행 컨텍스트입니다.'); return; }
        void client.send('Page.getFrameTree').then(({ frameTree }) => {
          if (origin.frameId !== frameTree.frame.id) { reject('iframe 안의 보안 키 요청은 지원되지 않습니다.'); return; }
          webauthn.broker.submit(target, parsed.type === 'get' ? 'get' : 'create', origin.origin, parsed.options, deliver);
        }, () => reject('탭 정보를 확인할 수 없습니다.'));
      });
      await client.send('Runtime.addBinding', { name: binding });
      await client.send('Runtime.enable');
      await client.send('Page.enable');
    }
    if (!bridge.scriptId && webauthn.enabled()) bridge.scriptId = (await client.send('Page.addScriptToEvaluateOnNewDocument', { source: bridgeScript, runImmediately: true })).identifier;
  };
  const detachBridges = async (s: State): Promise<void> => {
    for (const [pageId, bridge] of s.bridges) {
      if (!bridge.scriptId) continue;
      const identifier = bridge.scriptId; bridge.scriptId = null;
      await s.clients.get(pageId)?.then(client => client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })).catch(() => {});
    }
  };
  webauthn.onEnabled(enabled => {
    for (const s of states.values()) {
      if (!s.browser?.connected) continue;
      if (enabled) for (const pageId of s.pages.keys()) void attachBridge(s, pageId).catch(() => {});
      else void detachBridges(s);
    }
  });

  const register = async (s: State, page: Page): Promise<string> => {
    const existing = [...s.pages].find(([, candidate]) => candidate === page);
    if (existing) return existing[0];
    const id = randomUUID();
    s.pages.set(id, page);
    if (!s.active) s.active = id;
    await page.setViewport(viewport);
    page.setDefaultTimeout(10000);
    page.setDefaultNavigationTimeout(30000);
    page.on('dialog', dialog => { void dialog.dismiss().catch(() => {}); });
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) notifyState(s); });
    page.on('close', () => {
      s.pages.delete(id); s.clients.delete(id); s.bridges.delete(id);
      webauthn.broker.cancel(target => target.sessionId === s.id && target.pageId === id, '탭이 닫혀 보안 키 요청이 취소되었습니다.');
      if (s.active === id) s.active = s.pages.keys().next().value ?? null;
      notifyState(s); syncLive(s);
    });
    if (webauthn.enabled()) await attachBridge(s, id).catch(() => {});
    notifyState(s);
    return id;
  };
  const resetBrowser = (s: State) => {
    s.pages.clear(); s.active = null; s.clients.clear(); s.bridges.clear(); s.cast = null; s.lastFrame = null; s.press = null;
    webauthn.broker.cancel(target => target.sessionId === s.id, '브라우저 연결이 끊겨 보안 키 요청이 취소되었습니다.');
  };
  const connect = async (s: State, attempts = 40): Promise<void> => {
    if (s.browser?.connected) return;
    const info = await inspect(s);
    if (!info?.running || !info.port) throw new FeatureError(409, '컴퓨터를 먼저 시작하세요.');
    const origin = `http://127.0.0.1:${info.port}`;
    let browser: Browser | undefined;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await fetch(`${origin}/json/version`, { headers: { Authorization: `Bearer ${s.cdpToken}` }, signal: AbortSignal.timeout(1500) });
        const version = await response.json() as { webSocketDebuggerUrl: string };
        const socket = new URL(version.webSocketDebuggerUrl);
        socket.host = `127.0.0.1:${info.port}`;
        browser = await puppeteer.connect({ browserWSEndpoint: socket.href, headers: { Authorization: `Bearer ${s.cdpToken}` }, defaultViewport: viewport, protocolTimeout: 30000 });
        break;
      } catch { await delay(250); }
    }
    if (!browser) throw new FeatureError(503, 'Chromium에 연결할 수 없습니다. 프로필을 유지한 채 복구를 실행하세요.');
    s.browser = browser; resetBrowser(s);
    browser.on('disconnected', () => {
      if (s.browser !== browser) return;
      s.browser = undefined; s.error = '브라우저 연결이 끊겼습니다. 시작 또는 복구를 선택하세요.';
      resetBrowser(s); notifyState(s); syncLive(s);
    });
    browser.on('targetcreated', target => { void target.page().then(page => page && register(s, page)).catch(() => {}); });
    const client = await browser.target().createCDPSession();
    await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/workspace' });
    await client.detach();
    for (const page of await browser.pages()) await register(s, page);
    if (!s.pages.size) await register(s, await browser.newPage());
    s.error = null;
    syncLive(s);
  };
  /**
   * Reopens the tabs saved at the last graceful stop into a freshly started browser. Chromium's own
   * --restore-last-session (kept for session cookies) may already have reopened some: those are reused,
   * missing ones are opened, tabs not in the saved list are closed, and the saved active tab is reselected.
   */
  const restoreTabs = async (s: State): Promise<void> => {
    const row = db.prepare('SELECT tabs FROM computer_sessions WHERE session_id=?').get(s.id) as { tabs: string | null } | undefined;
    if (!row?.tabs || !s.browser) return;
    db.prepare('UPDATE computer_sessions SET tabs=NULL WHERE session_id=?').run(s.id);
    const parsed = savedTabs.safeParse(JSON.parse(row.tabs));
    if (!parsed.success || !parsed.data.length) return;
    const browser = s.browser;
    // Let Chromium's session restore finish creating targets before reconciling.
    for (let checks = 0, count = -1, stable = 0; checks < 12 && stable < 3; checks++) {
      const next = (await browser.pages()).length;
      stable = next === count ? stable + 1 : 0; count = next;
      await delay(250);
    }
    for (const page of await browser.pages()) await register(s, page);
    const claimed = new Set<string>(), navigations: Promise<unknown>[] = [];
    let activeId: string | null = null;
    for (const tab of parsed.data) {
      const free = [...s.pages].filter(([id]) => !claimed.has(id));
      let entry = free.find(([, page]) => page.url() === tab.url);
      if (!entry) {
        entry = free.find(([, page]) => blankUrl(page.url()));
        if (!entry) { const page = await browser.newPage(); entry = [await register(s, page), page]; }
        navigations.push(entry[1].goto(navigation(tab.url), { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {}));
      }
      claimed.add(entry[0]);
      if (tab.active) activeId = entry[0];
    }
    await Promise.all(navigations);
    // The saved list is authoritative: tabs Chromium restored on its own that were not saved are closed too.
    for (const [id, page] of [...s.pages]) if (!claimed.has(id)) await page.close().catch(() => {});
    const activePage = activeId ? s.pages.get(activeId) : undefined;
    if (activeId && activePage) { s.active = activeId; await activePage.bringToFront().catch(() => {}); }
    notifyState(s); syncLive(s);
  };
  const saveTabs = (s: State, activeOnly = false) => {
    if (!s.browser?.connected) return;
    const tabs = [...s.pages].filter(([id, page]) => !page.isClosed() && /^https?:/.test(page.url()) && (!activeOnly || id === s.active)).map(([id, page]) => ({ url: page.url(), active: id === s.active })).slice(0, 20);
    db.prepare('UPDATE computer_sessions SET tabs=? WHERE session_id=?').run(tabs.length ? JSON.stringify(tabs) : null, s.id);
  };
  // The CDP token reaches the container as a read-only bind-mounted file: `--env` would put it in Config.Env, visible to `docker inspect`.
  // The 0700 directory keeps other host users out; the file is world-readable so the container's fixed uid 1000 can read it.
  const cdpTokenDir = path.join(context.store.root, 'computer-secrets');
  const cdpTokenFile = (s: State) => path.join(cdpTokenDir, s.name);
  const removeCdpToken = (s: State) => rm(cdpTokenFile(s), { force: true });
  const launch = async (s: State): Promise<void> => {
    const existing = await inspect(s);
    await mkdir(cdpTokenDir, { recursive: true, mode: 0o700 });
    await removeCdpToken(s);
    await writeFile(cdpTokenFile(s), s.cdpToken, { mode: 0o444 });
    if (existing) { if (!existing.running) await docker(['start', s.name]); }
    else await docker(['run', '-d', '--name', s.name, '--hostname', s.name, '--label', `mybot.computer=${namespace}`, '--label', `session=${s.id}`,
      '--user', '1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--read-only', '--pids-limit=256', '--memory=2g', '--cpus=2',
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=536870912,mode=1777', '--publish', '127.0.0.1::9223',
      '--mount', mountValue(['type=bind', `src=${cdpTokenFile(s)}`, 'dst=/run/secrets/cdp-token', 'readonly']), '--mount', `type=volume,src=${s.name}-profile,dst=/profile`, '--mount', `type=volume,src=${s.name}-workspace,dst=/workspace`, computerImage]);
    await connect(s);
    if (!existing?.running) await restoreTabs(s);
  };
  const disconnect = (s: State) => { const browser = s.browser; s.browser = undefined; browser?.disconnect(); resetBrowser(s); notifyState(s); syncLive(s); };
  /**
   * SIGTERM alone loses Chromium's unflushed cookie store; Browser.close shuts down cleanly and persists logins.
   * `activeOnly` (idle sleep) saves just the active tab so the relaunch does not reopen every old tab.
   */
  const stopContainer = async (s: State, activeOnly = false): Promise<void> => {
    const existing = await inspect(s);
    if (!existing) return;
    if (existing.running) {
      try { if (!s.browser?.connected) await connect(s, 4); saveTabs(s, activeOnly); await s.browser?.close(); } catch { /* Unreachable browser: fall back to docker stop. */ }
      disconnect(s);
      try { await exec('docker', ['wait', s.name], { timeout: 15000 }); } catch { /* Still running after graceful close; docker stop below. */ }
      if ((await inspect(s))?.running) await docker(['stop', '--time', '15', s.name]);
    } else disconnect(s);
    await docker(['rm', s.name]);
    await removeCdpToken(s);
  };
  const currentPage = (s: State, id?: unknown): Page => {
    const page = s.pages.get(typeof id === 'string' ? id : s.active ?? '');
    if (!page || page.isClosed()) throw new FeatureError(404, '열린 브라우저 탭을 선택하세요.');
    return page;
  };
  const loopbackRequest = (req: Request) => {
    const host = req.get('host');
    if (!host || !/^((127\.0\.0\.1)|(localhost)):\d+$/.test(host)) throw new FeatureError(403, '동일 출처 로컬 요청만 허용됩니다.');
    return host;
  };
  const checkRequest = (req: Request, s: State, own = false) => {
    if (req.get('origin') !== `http://${loopbackRequest(req)}`) throw new FeatureError(403, '동일 출처 로컬 요청만 허용됩니다.');
    if (!equal(req.get('x-computer-csrf') || '', s.csrf)) throw new FeatureError(403, '컴퓨터 화면을 새로고침하세요.');
    if (own && (!s.humanOwned || !s.owner || !equal(req.get('x-computer-owner') || '', s.owner))) throw new FeatureError(423, '먼저 직접 제어를 시작하세요.');
  };
  const matches = (req: Request, s: State) => !!s.owner && equal(req.get('x-computer-owner') || '', s.owner);
  const saveRecording = (s: State) => {
    if (!s.recording) return;
    db.prepare('INSERT INTO computer_recordings(id,session_id,started_at,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(s.recording.id, s.id, s.recording.startedAt, JSON.stringify(s.recording));
  };
  const record = (s: State, step: Omit<BrowserRecordingStep, 'at' | 'tabId'>) => {
    if (!s.recording || s.recording.stoppedAt) return;
    if (s.recording.steps.length >= 5000) { s.recording.stoppedAt = Date.now(); saveRecording(s); throw new FeatureError(409, '기록이 5,000단계 한도에 도달해 저장·중지되었습니다.'); }
    s.recording.steps.push({ ...step, at: Date.now(), tabId: s.active ?? '' }); saveRecording(s);
  };
  /** Live typing arrives key by key; one redacted step stands for a burst of typed characters. */
  const recordTyping = (s: State) => {
    const last = s.recording?.steps.at(-1);
    if (last?.action === 'type' && last.redacted && !last.selector && Date.now() - last.at < 5000) return;
    record(s, { action: 'type', redacted: true });
  };
  const selectorAt = (page: Page, x: number, y: number) => page.evaluate(({ x, y }) => {
    const element = document.elementFromPoint(x, y); if (!element) return undefined;
    if (element.id) return `#${CSS.escape(element.id)}`;
    const parts: string[] = []; let node: Element | null = element;
    while (node && node !== document.documentElement && parts.length < 6) { const parent: Element | null = node.parentElement; parts.unshift(`${node.tagName.toLowerCase()}:nth-child(${parent ? [...parent.children].indexOf(node) + 1 : 1})`); node = parent; }
    return parts.join(' > ');
  }, { x, y });
  const status = async (req: Request, s: State): Promise<ComputerStatus> => {
    if (!s.browser?.connected) { const info = await inspect(s); if (info?.running) { try { await connect(s); } catch (error) { s.error = error instanceof Error ? error.message : '브라우저 연결 실패'; } } }
    const visible = !s.humanOwned || matches(req, s);
    const tabs = visible ? await Promise.all([...s.pages].map(async ([id, page]) => ({ id, title: await page.title().catch(() => '브라우저'), url: page.url() }))) : [];
    const stillVisible = !s.humanOwned || matches(req, s);
    return { running: !!s.browser?.connected, humanOwned: s.humanOwned, ownerMatches: matches(req, s), csrfToken: s.csrf, tabs: stillVisible ? tabs : [], activeTabId: stillVisible ? s.active : null, recording: s.recording, error: s.error, image: computerImage, viewport, live: { maxFps: live.maxFps, maxViewers: live.maxViewers } };
  };
  const action = async (s: State, input: Record<string, unknown>, human: boolean): Promise<unknown> => {
    const kind = text(input.action, 24);
    if (kind === 'tab') {
      if (input.operation === 'list') return { activeTabId: s.active, tabs: await Promise.all([...s.pages].map(async ([id, page]) => ({ id, title: await page.title(), url: safeUrl(page.url()) }))) };
      if (input.operation === 'new') s.active = await register(s, await s.browser!.newPage());
      else if (input.operation === 'close') { await currentPage(s, input.tabId).close(); if (!s.pages.size) s.active = await register(s, await s.browser!.newPage()); }
      else if (input.operation === 'select') { currentPage(s, input.tabId); s.active = text(input.tabId, 100); }
      else throw new FeatureError(400, '올바른 탭 동작을 선택하세요.');
      await currentPage(s).bringToFront().catch(() => {});
      if (human) record(s, { action: 'tab', operation: input.operation as 'new' | 'select' | 'close' });
      notifyState(s); syncLive(s);
      return { tabId: s.active };
    }
    const page = currentPage(s, input.tabId);
    if (typeof input.tabId === 'string' && s.active !== input.tabId) { s.active = input.tabId; notifyState(s); syncLive(s); }
    if (kind === 'navigate') {
      const url = navigation(input.url); await page.goto(url, { waitUntil: 'domcontentloaded' });
      if (human) record(s, { action: 'navigate', url: safeUrl(url) });
    } else if (kind === 'click') {
      if (input.selector) { const selector = text(input.selector, 1000); await page.click(selector); if (human) record(s, { action: 'click', selector }); }
      else {
        const x = number(input.x, 0, viewport.width), y = number(input.y, 0, viewport.height);
        const selector = await selectorAt(page, x, y);
        await page.mouse.click(x, y); if (human) record(s, { action: 'click', x, y, selector });
      }
    } else if (kind === 'type') {
      const value = text(input.text, 16000);
      if (input.selector) await page.focus(text(input.selector, 1000));
      if (!human) {
        const secret = await page.evaluate(() => { const e = document.activeElement; return e instanceof HTMLInputElement && (e.type === 'password' || /password|one-time-code|cc-/.test(e.autocomplete)); });
        if (secret) throw new FeatureError(403, '비밀 입력란은 사용자가 직접 제어에서 입력해야 합니다.');
      }
      try { await page.keyboard.sendCharacter(value); } catch { throw new FeatureError(502, '입력에 실패했습니다. 입력란을 다시 선택하세요. 입력 내용은 저장되지 않았습니다.'); }
      // All entered text is deliberately redacted: passwords can use ordinary text fields.
      if (human) record(s, { action: 'type', selector: typeof input.selector === 'string' ? input.selector : undefined, redacted: true });
    } else if (kind === 'key') {
      const key = text(input.key, 30);
      const allowed = ['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
      if (!allowed.includes(key)) throw new FeatureError(400, '지원되는 탐색 키를 선택하세요. 텍스트는 보안 입력란을 사용하세요.');
      await page.keyboard.press(key as KeyInput); if (human) record(s, { action: 'key', key });
    } else if (kind === 'scroll') {
      const deltaX = number(input.deltaX ?? 0, -4000, 4000), deltaY = number(input.deltaY, -4000, 4000);
      await page.mouse.wheel({ deltaX, deltaY }); if (human) record(s, { action: 'scroll', deltaX, deltaY });
    } else throw new FeatureError(400, '지원되지 않는 브라우저 동작입니다.');
    return { url: human ? page.url() : safeUrl(page.url()), tabId: s.active };
  };
  /** Raw CDP input for the human owner: pointer down/up/move (drag), wheel, keys with modifiers, IME, and text paste. */
  const liveAction = async (s: State, input: LiveInput): Promise<void> => {
    const page = currentPage(s);
    const client = await pageClient(s, s.active!);
    if (input.action === 'pointer') {
      const { x, y } = input;
      if (input.type === 'down' && input.button === 'left' && s.recording && !s.recording.stoppedAt) s.press = { x, y, selector: await selectorAt(page, x, y).catch(() => undefined) };
      await client.send('Input.dispatchMouseEvent', { type: input.type === 'down' ? 'mousePressed' : input.type === 'up' ? 'mouseReleased' : 'mouseMoved', x, y, button: input.button, buttons: input.buttons, clickCount: input.clickCount ?? (input.type === 'move' ? 0 : 1), modifiers: input.modifiers });
      if (input.type === 'up' && input.button === 'left' && s.press) {
        const press = s.press; s.press = null;
        // Drags are performed but not taught: recordings only describe clicks, keys, scrolls, tabs and navigation.
        if (Math.hypot(press.x - x, press.y - y) < 6) record(s, { action: 'click', x: press.x, y: press.y, selector: press.selector });
      }
    } else if (input.action === 'wheel') {
      await client.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: input.x, y: input.y, deltaX: input.deltaX, deltaY: input.deltaY, modifiers: input.modifiers });
      record(s, { action: 'scroll', deltaX: input.deltaX, deltaY: input.deltaY });
    } else if (input.action === 'keyboard') {
      const printable = [...input.key].length === 1, shortcut = (input.modifiers & 6) !== 0;
      const typed = input.type === 'down' && !shortcut ? (printable ? input.key : input.key === 'Enter' ? '\r' : undefined) : undefined;
      await client.send('Input.dispatchKeyEvent', {
        type: input.type === 'up' ? 'keyUp' : typed ? 'keyDown' : 'rawKeyDown', key: input.key, code: input.code, windowsVirtualKeyCode: input.keyCode, nativeVirtualKeyCode: input.keyCode,
        location: input.location, modifiers: input.modifiers, autoRepeat: input.autoRepeat, ...(typed ? { text: typed, unmodifiedText: typed } : {}),
      });
      if (input.type === 'down' && !input.autoRepeat && !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(input.key)) {
        if (printable && !shortcut) recordTyping(s);
        else record(s, { action: 'key', key: [input.modifiers & 2 ? 'Control' : '', input.modifiers & 4 ? 'Meta' : '', input.modifiers & 1 ? 'Alt' : '', input.modifiers & 8 && !printable ? 'Shift' : '', printable ? input.key.toLowerCase() : input.key].filter(Boolean).join('+') });
      }
    } else if (input.action === 'ime') {
      if (input.type === 'composition') await client.send('Input.imeSetComposition', { text: input.text, selectionStart: input.selectionStart ?? input.text.length, selectionEnd: input.selectionEnd ?? input.text.length });
      else if (input.text) { await client.send('Input.insertText', { text: input.text }); recordTyping(s); }
    } else {
      // Host clipboard text: page paste handlers see a paste event; unhandled pastes insert into the focused field.
      const handled = await page.evaluate(value => {
        const target = document.activeElement ?? document.body;
        const data = new DataTransfer(); data.setData('text/plain', value);
        return !target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
      }, input.text).catch(() => false);
      if (!handled) await client.send('Input.insertText', { text: input.text });
      recordTyping(s);
    }
  };

  context.app.get('/api/computer/:sessionId/status', route(async (req, res) => { const s = state(req.params.sessionId); res.json(await serial(s, () => status(req, s), false)); }));
  context.app.get('/api/computer/:sessionId/live', route(async (req, res) => {
    const s = state(req.params.sessionId);
    loopbackRequest(req);
    const site = req.get('sec-fetch-site');
    if ((site && site !== 'same-origin') || !equal(req.get('x-computer-csrf') || '', s.csrf)) throw new FeatureError(403, '컴퓨터 화면을 새로고침하세요.');
    if (s.humanOwned && !matches(req, s)) throw new FeatureError(423, '직접 제어 중인 화면은 소유자만 볼 수 있습니다.');
    if (s.viewers.size >= live.maxViewers) throw new FeatureError(429, '실시간 화면 연결이 너무 많습니다. 다른 창의 컴퓨터 패널을 닫으세요.');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': live\n\n');
    const viewer: Viewer = { res, owner: req.get('x-computer-owner') || '', busy: false, heartbeat: setInterval(() => { if (!viewer.busy) res.write(': ping\n\n'); }, 15000) };
    s.viewers.add(viewer);
    req.on('close', () => endViewer(s, viewer, 'closed'));
    if (s.lastFrame) deliverFrame(s, viewer, s.lastFrame);
    void serial(s, async () => { if (!s.browser?.connected && (await inspect(s))?.running) await connect(s); }).catch(() => {}).finally(() => syncLive(s));
  }));
  for (const operation of ['start', 'restart', 'recover', 'update', 'reset']) context.app.post(`/api/computer/:sessionId/${operation}`, route(async (req, res) => {
    const s = state(req.params.sessionId); checkRequest(req, s);
    if (s.humanOwned && !matches(req, s)) throw new FeatureError(423, '현재 직접 제어 소유자가 런타임을 관리해야 합니다.');
    if (operation === 'reset' && req.body?.confirmation !== 'RESET BROWSER PROFILE') throw new FeatureError(400, '프로필 삭제 확인 문구가 필요합니다: RESET BROWSER PROFILE');
    await serial(s, async () => {
      try {
        if (operation === 'update') await docker(['image', 'inspect', computerImage]);
        if (operation !== 'start') {
          await stopContainer(s);
          if (operation === 'reset') {
            db.prepare('UPDATE computer_sessions SET tabs=NULL WHERE session_id=?').run(s.id);
            let exists = false;
            try { await exec('docker', ['volume', 'inspect', `${s.name}-profile`], { timeout: 5000 }); exists = true; } catch { /* No profile exists before first launch. */ }
            if (exists) await docker(['volume', 'rm', `${s.name}-profile`]);
          }
        }
        await launch(s); context.changed('computer', s.id);
      } catch (error) { s.error = error instanceof Error ? error.message : '컴퓨터 작업 실패'; throw error; }
    });
    res.json(await status(req, s));
  }));
  context.app.post('/api/computer/:sessionId/takeover', route(async (req, res) => {
    const s = state(req.params.sessionId); checkRequest(req, s);
    if (s.humanOwned && !matches(req, s) && req.body?.reclaim !== true) throw new FeatureError(423, '다른 화면에서 제어 중입니다. 명시적으로 제어권을 회수하세요.');
    // Set the lock before waiting for in-flight agent work. No later agent input or observation can pass.
    s.humanOwned = true; s.owner = token(); db.prepare('UPDATE computer_sessions SET human_owned=1 WHERE session_id=?').run(s.id);
    // Every existing live stream predates the new owner token; viewers reconnect with it.
    for (const viewer of [...s.viewers]) endViewer(s, viewer, 'takeover');
    await serial(s, async () => {}); context.changed('computer', s.id); res.json({ ownerToken: s.owner });
  }));
  context.app.post('/api/computer/:sessionId/release', route(async (req, res) => {
    const s = state(req.params.sessionId); checkRequest(req, s, true);
    await serial(s, async () => { checkRequest(req, s, true); if (s.recording && !s.recording.stoppedAt) { s.recording.stoppedAt = Date.now(); saveRecording(s); } s.humanOwned = false; s.owner = null; s.press = null; db.prepare('UPDATE computer_sessions SET human_owned=0 WHERE session_id=?').run(s.id); });
    context.changed('computer', s.id); res.json({ released: true });
  }));
  context.app.post('/api/computer/:sessionId/input', route(async (req, res) => {
    const s = state(req.params.sessionId); checkRequest(req, s, true);
    const body: unknown = req.body ?? {};
    if (body && typeof body === 'object' && 'events' in body) {
      const events = z.array(liveInput).min(1).max(100).safeParse(body.events);
      if (!events.success) throw new FeatureError(400, '실시간 입력 형식이 올바르지 않습니다.');
      await serial(s, async () => { checkRequest(req, s, true); await connect(s); for (const event of events.data) await liveAction(s, event); });
      res.json({ tabId: s.active }); return;
    }
    const result = await serial(s, async () => { checkRequest(req, s, true); await connect(s); return action(s, req.body ?? {}, true); }); res.json(result);
  }));
  context.app.get('/api/computer/:sessionId/recording', route(async (req, res) => {
    const s = state(req.params.sessionId);
    const latest = db.prepare('SELECT data FROM computer_recordings WHERE session_id=? ORDER BY started_at DESC LIMIT 1').get(s.id) as { data: string } | undefined;
    res.json({ recording: s.recording ?? (latest ? JSON.parse(latest.data) : null) });
  }));
  context.app.get('/api/computer/:sessionId/recordings', route(async (req, res) => {
    requireSession(context, req.params.sessionId);
    const rows = db.prepare('SELECT data FROM computer_recordings WHERE session_id=? ORDER BY started_at DESC LIMIT 100').all(req.params.sessionId) as { data: string }[];
    res.json({ recordings: rows.map(row => JSON.parse(row.data)) });
  }));
  context.app.post('/api/computer/:sessionId/recording', route(async (req, res) => {
    const s = state(req.params.sessionId); checkRequest(req, s, true);
    await serial(s, async () => {
      checkRequest(req, s, true);
      if (req.body?.action === 'start') {
        if (s.recording && !s.recording.stoppedAt) throw new FeatureError(409, '이미 기록 중입니다.');
        s.recording = { id: randomUUID(), sessionId: s.id, startedAt: Date.now(), stoppedAt: null, steps: [] };
        if (s.browser?.connected && s.active) record(s, { action: 'navigate', url: safeUrl(currentPage(s).url()) });
      } else if (req.body?.action === 'stop' && s.recording) s.recording.stoppedAt = Date.now();
      else throw new FeatureError(400, '기록 시작 또는 중지를 선택하세요.');
      saveRecording(s);
    }); context.changed('computer-recordings', s.id); res.json({ recording: s.recording });
  }));

  // Only explicit single-file copies bridge the browser volume and this session's workspace.
  const transfer = (s: State, script: string, args: string[], input?: Buffer): Promise<Buffer> => {
    const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
    const child = spawn('docker', ['exec', '-i', s.name, 'python3', '-c', script, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = []; let size = 0; let failed = false;
    const timer = setTimeout(() => { failed = true; child.kill(); }, 30000);
    child.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > maximumFile + 65536) { failed = true; child.kill(); } else chunks.push(chunk); });
    child.stderr.resume(); child.stdin.on('error', () => {});
    child.on('error', () => { clearTimeout(timer); reject(new FeatureError(503, '파일 전송을 시작할 수 없습니다.')); });
    child.on('close', code => { clearTimeout(timer); if (code || failed) reject(new FeatureError(400, '파일 전송 실패: 일반 파일, 크기 한도(32MB), 중복 파일명을 확인하세요.')); else resolve(Buffer.concat(chunks)); });
    child.stdin.end(input);
    return promise;
  };
  context.app.get('/api/computer/:sessionId/files', route(async (req, res) => {
    const s = state(req.params.sessionId);
    if (s.humanOwned && !matches(req, s)) throw new FeatureError(423, '직접 제어 소유자만 파일을 볼 수 있습니다.');
    const bytes = await serial(s, () => transfer(s, 'import os,json,stat\np="/workspace"\nr=[]\nfor n in os.listdir(p):\n s=os.lstat(p+"/"+n)\n if stat.S_ISREG(s.st_mode): r.append({"name":n,"size":s.st_size})\nprint(json.dumps(r[:1000]))', []));
    res.json({ files: JSON.parse(bytes.toString()) });
  }));
  context.app.post('/api/computer/:sessionId/files', route(async (req, res) => {
    const s = state(req.params.sessionId); checkRequest(req, s, true);
    await serial(s, async () => {
      checkRequest(req, s, true); await connect(s);
      const name = filename(req.body?.name);
      if (req.body?.direction === 'import') {
        const source = readWorkspaceFile(context.store.workspace(s.id), text(req.body?.path), maximumFile);
        await transfer(s, 'import os,sys\nb=sys.stdin.buffer.read(33554433)\nassert len(b)<=33554432\nf=os.open("/workspace/"+sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)\nwith os.fdopen(f,"wb") as out: out.write(b)', [name], source.bytes);
      } else if (req.body?.direction === 'export') {
        const bytes = await transfer(s, 'import os,sys,stat\nf=os.open("/workspace/"+sys.argv[1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)\ns=os.fstat(f)\nassert stat.S_ISREG(s.st_mode) and s.st_size<=33554432\nwith os.fdopen(f,"rb") as inp: b=inp.read(33554433)\nassert len(b)<=33554432\nsys.stdout.buffer.write(b)', [name]);
        await uploadFile(context.store.workspace(s.id), name, bytes);
        await taskRegistry(context.store).fileReceived(s.id, { name, bytes, source: '브라우저에서 내려받음', tool: 'computer', workspacePath: name, cabinet: false });
      } else if (req.body?.direction === 'attach') {
        const handle = await currentPage(s).$(text(req.body?.selector, 1000));
        if (!handle) throw new FeatureError(404, '파일 입력란을 찾을 수 없습니다.');
        try {
          if (!(await handle.evaluate(element => element instanceof HTMLInputElement && element.type === 'file'))) throw new FeatureError(400, '파일 입력란 선택자가 필요합니다.');
          await transfer(s, 'import os,sys,stat\ns=os.lstat("/workspace/"+sys.argv[1]); assert stat.S_ISREG(s.st_mode)', [name]);
          await (handle as ElementHandle<HTMLInputElement>).uploadFile(`/workspace/${name}`);
        } finally { await handle.dispose(); }
      } else throw new FeatureError(400, 'import, export 또는 attach 전송 방향이 필요합니다.');
    }); context.changed('files', s.id); res.json({ transferred: true });
  }));

  fillers.set(context, async (sessionId, request) => {
    const s = state(sessionId);
    const origin = normalizeFillOrigin(request.origin);
    const fields = validateFillFields(request.fields);
    return serial(s, async () => {
      if (request.signal?.aborted) throw new FeatureError(409, '자동 입력이 취소되었습니다.');
      if (!s.browser?.connected) throw new FeatureError(409, '컴퓨터 브라우저가 실행 중이 아닙니다.');
      const page = currentPage(s);
      const frames = fillableFrames(origin, page.url(), page.frames().map(frame => ({ frame, url: frame.url() })));
      const filled = new Set<SecureFillKind>();
      for (const { frame } of frames) {
        const remaining = fields.filter(field => !filled.has(field.kind));
        if (!remaining.length || request.signal?.aborted) break;
        const kinds = await frame.evaluate(fillInPage, origin, remaining).catch(() => [] as SecureFillKind[]);
        for (const kind of kinds) if (remaining.some(field => field.kind === kind)) filled.add(kind);
      }
      try { for (let index = 0; index < filled.size; index++) record(s, { action: 'type', redacted: true }); } catch { /* Recording limit reached; the fill itself already happened. */ }
      return { filled: [...filled], missing: fields.filter(field => !filled.has(field.kind)).map(field => field.kind) };
    });
  });
  pageRunners.set(context, (sessionId, signal, work, options) => {
    const s = state(sessionId);
    return serial(s, async () => {
      const guard = () => { if (signal.aborted) throw new FeatureError(409, '브라우저 작업이 취소되었습니다.'); if (s.humanOwned) throw new FeatureError(423, '사용자가 직접 제어 중입니다. 해제할 때까지 브라우저에 접근할 수 없습니다.'); };
      guard(); await launch(s); guard();
      const page = currentPage(s);
      if (options?.url) { await page.goto(navigation(options.url), { waitUntil: 'domcontentloaded' }); guard(); }
      const result = await work(page);
      guard(); notifyState(s);
      return result;
    });
  });

  // browser_* = this bot's own isolated Docker browser. Names must stay distinct from the macOS app computer_* tools
  // (native-apps.ts); a shared name silently replaced one set with the other.
  const tools = [
    { name: 'browser_navigate', description: 'Navigate this bot\'s own isolated browser (bot computer) to an HTTP(S) URL. Human takeover blocks access.', risk: 'external' as const, properties: { url: { type: 'string' } }, required: ['url'], action: 'navigate' },
    { name: 'browser_click', description: 'Click a CSS selector or viewport coordinates in this bot\'s own browser.', risk: 'external' as const, properties: { selector: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: [], action: 'click' },
    { name: 'browser_type', description: 'Type nonsecret text into a selected or focused field of this bot\'s own browser. Never send credentials: for a saved site login use list_saved_logins + login_fill; otherwise ask the user to take over for secrets.', risk: 'external' as const, properties: { selector: { type: 'string' }, text: { type: 'string' } }, required: ['text'], action: 'type' },
    { name: 'browser_key', description: 'Press a navigation key, such as Enter or Tab, in this bot\'s own browser. Enter may submit a form.', risk: 'external' as const, properties: { key: { type: 'string' } }, required: ['key'], action: 'key' },
    { name: 'browser_scroll', description: 'Scroll this bot\'s own browser viewport.', risk: 'read' as const, properties: { deltaY: { type: 'number' }, deltaX: { type: 'number' } }, required: ['deltaY'], action: 'scroll' },
    { name: 'browser_tabs', description: 'List, create, select, or close tabs of this bot\'s own browser.', risk: 'write' as const, properties: { operation: { type: 'string', enum: ['list', 'new', 'select', 'close'] }, tabId: { type: 'string' } }, required: ['operation'], action: 'tab' },
    { name: 'browser_read', description: 'Read visible page text and link/button selectors in this bot\'s own browser, excluding form values. Unavailable during human takeover.', risk: 'read' as const, properties: {}, required: [], action: 'read' },
    { name: 'browser_screenshot', description: 'Capture this bot\'s own browser viewport; the user sees it in the chat. Unavailable during human takeover or while autofilled card/password/one-time-code fields still hold values.', risk: 'read' as const, properties: {}, required: [], action: 'screenshot' },
  ];
  for (const definition of tools) if (context.tools.has(definition.name)) throw new Error(`Duplicate tool ${definition.name}`); else context.tools.set(definition.name, {
    name: definition.name, description: definition.description, risk: definition.risk,
    inputSchema: { type: 'object', properties: { ...definition.properties, tabId: { type: 'string' } }, required: definition.required, additionalProperties: false },
    execute: async (input, call) => {
      const s = state(call.sessionId);
      return serial(s, async () => {
        const guard = () => { if (call.signal.aborted) throw new FeatureError(409, '브라우저 작업이 취소되었습니다.'); if (s.humanOwned) throw new FeatureError(423, '사용자가 직접 제어 중입니다. 해제할 때까지 브라우저에 접근할 수 없습니다.'); };
        guard(); await launch(s); guard();
        const page = currentPage(s, input.tabId);
        if (definition.action === 'screenshot') {
          for (const frame of page.frames()) if (await frame.evaluate(secretsInPage).catch(() => false)) throw new FeatureError(423, '카드·비밀번호·인증 코드가 자동 입력된 화면은 모델이 캡처할 수 없습니다. 제출하거나 값을 지운 뒤 다시 시도하세요.');
          const bytes = await page.screenshot({ type: 'png' }); guard();
          return { content: [{ type: 'image' as const, data: Buffer.from(bytes).toString('base64'), mimeType: 'image/png' }] };
        }
        let result: unknown;
        if (definition.action === 'read') result = await page.evaluate(() => {
          const clone = document.body.cloneNode(true) as HTMLElement;
          clone.querySelectorAll('input,textarea,select,script,style,[contenteditable]').forEach(element => element.remove());
          return { text: clone.innerText?.slice(0, 40000) || clone.textContent?.slice(0, 40000), targets: [...document.querySelectorAll('a,button,input,select,textarea')].slice(0, 150).map(element => ({ tag: element.tagName.toLowerCase(), selector: element.id ? `#${CSS.escape(element.id)}` : undefined, label: element.tagName === 'INPUT' ? '[input]' : element.textContent?.trim().slice(0, 120), type: element.getAttribute('type') })) };
        });
        else result = await action(s, { ...input, action: definition.action }, false);
        guard(); return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
      });
    },
  });
  const removeSession = async (id: string) => {
    const s = internalState(id); s.humanOwned = true;
    for (const viewer of [...s.viewers]) endViewer(s, viewer, 'deleted');
    webauthn.broker.cancel(target => target.sessionId === id, '대화가 삭제되었습니다.');
    // Accepted operations already in this queue settle before resources disappear.
    // New HTTP/tool requests must pass state()/requireSession and cannot enter after reservation.
    await serial(s, async () => { disconnect(s); const existing = await inspect(s); if (existing) { if (existing.running) await docker(['stop', '--time', '15', s.name]); await docker(['rm', s.name]); } await removeCdpToken(s); for (const suffix of ['profile', 'workspace']) { const volume = `${s.name}-${suffix}`; try { await exec('docker', ['volume', 'inspect', volume], { timeout: 5000 }); } catch { continue; } await docker(['volume', 'rm', volume]); } });
    await s.liveSync;
    clearTimeout(s.stateTimer ?? undefined);
    states.delete(id);
  };
  context.beforeDeleteSession.add(removeSession);
  // Idle sleep: a bot browser nobody used for IDLE_SLEEP_MS (no tool call, viewer, takeover, recording or running turn)
  // is shut down cleanly (cookies and the active tab saved, profile volume kept) and relaunched on its next use.
  const sleepIdle = async () => {
    if (closed) return;
    let names: string[] = [];
    try { names = (await exec('docker', ['ps', '--filter', `label=mybot.computer=${namespace}`, '--format', '{{.Label "session"}}'], { timeout: 5000, maxBuffer: 65536 })).stdout.split('\n').filter(Boolean); } catch { return; }
    for (const id of names) {
      if (closed || !context.store.get(id) || context.deletingSessions.has(id)) continue;
      const s = internalState(id);
      const busy = s.viewers.size > 0 || s.humanOwned || (s.recording && !s.recording.stoppedAt) || context.isBusy(id);
      if (busy) { s.lastUsed = Date.now(); continue; }
      if (Date.now() - s.lastUsed < IDLE_SLEEP_MS) continue;
      // serial() stamps lastUsed; any later use stamps it again, so only stop if ours is still the latest use.
      let mark = 0;
      const sleep = serial(s, async () => { if (s.lastUsed === mark && !s.viewers.size && !s.humanOwned && !context.isBusy(id)) await stopContainer(s, true); });
      mark = s.lastUsed;
      await sleep.catch(() => {});
      context.changed('computer', id);
    }
  };
  const idleTimer = setInterval(() => void sleepIdle(), 2 * 60_000);
  idleTimer.unref();
  return { close: async () => {
    clearInterval(idleTimer);
    closed = true; context.beforeDeleteSession.delete(removeSession); fillers.delete(context); pageRunners.delete(context);
    for (const definition of tools) context.tools.delete(definition.name);
    for (const s of states.values()) { for (const viewer of [...s.viewers]) endViewer(s, viewer, 'closed'); clearTimeout(s.stateTimer ?? undefined); }
    await webauthn.close();
    // Tabs are snapshotted so a later unclean container stop (Docker quit, reboot) can still reopen them.
    await Promise.all([...states.values()].map(s => serial(s, async () => { if (s.recording && !s.recording.stoppedAt) { s.recording.stoppedAt = Date.now(); saveRecording(s); } saveTabs(s); disconnect(s); })));
    // Persistent containers/profile volumes intentionally survive app shutdown; no cloud process exists.
  } };
}
