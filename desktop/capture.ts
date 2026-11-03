import { app, BrowserWindow, desktopCapturer, ipcMain, screen, systemPreferences } from 'electron';
import type { Display, IpcMainInvokeEvent, NativeImage } from 'electron';
import { setTimeout as delay } from 'node:timers/promises';
import type { CaptureOverlayInit, CaptureWindowSource, ScreenPermission } from '../shared/desktop.js';
import { captureOverlayUrl } from './capture-overlay.js';

export class CaptureError extends Error {
  constructor(readonly reason: 'permission' | 'unsupported' | 'busy' | 'failed', message: string) { super(message); }
}
export interface CapturedImage { data: Buffer; extension: 'png' | 'jpg'; width: number; height: number }
type Selection = { kind: 'region'; display: Display; image: NativeImage; rect: { x: number; y: number; width: number; height: number } } | { kind: 'window'; id: string } | { kind: 'cancel' } | { kind: 'error'; error: CaptureError };
interface Overlay { window: BrowserWindow; init: CaptureOverlayInit; display: Display; image: NativeImage }

const uploadLimit = 20 * 1024 * 1024;
let active: { overlays: Overlay[]; settle: (selection: Selection) => void } | null = null;

export function screenPermission(): ScreenPermission {
  if (process.platform !== 'darwin') return process.platform === 'win32' ? 'granted' : 'unknown';
  const status = systemPreferences.getMediaAccessStatus('screen');
  return status === 'unknown' ? 'unknown' : status;
}

function overlayFor(event: IpcMainInvokeEvent): Overlay {
  const overlay = active?.overlays.find(item => !item.window.isDestroyed() && item.window.webContents === event.sender);
  if (!overlay || event.senderFrame !== event.sender.mainFrame) throw new Error('Capture IPC is only available to an active capture overlay.');
  return overlay;
}

export function registerCaptureIPC(): void {
  ipcMain.handle('capture:init', event => overlayFor(event).init);
  ipcMain.handle('capture:cancel', event => { overlayFor(event); active?.settle({ kind: 'cancel' }); });
  ipcMain.handle('capture:selectWindow', (event, id: unknown) => {
    const overlay = overlayFor(event);
    if (typeof id !== 'string' || !overlay.init.windows.some(source => source.id === id)) throw new Error('Unknown window.');
    active?.settle({ kind: 'window', id });
  });
  ipcMain.handle('capture:selectRegion', (event, value: unknown) => {
    const overlay = overlayFor(event);
    const rect = value as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | null;
    const numbers = [rect?.x, rect?.y, rect?.width, rect?.height];
    if (!numbers.every(item => typeof item === 'number' && Number.isFinite(item))) throw new Error('Invalid capture region.');
    const [x, y, width, height] = numbers as number[];
    const { width: maxWidth, height: maxHeight } = overlay.display.bounds;
    const left = Math.max(0, Math.min(maxWidth, x));
    const top = Math.max(0, Math.min(maxHeight, y));
    const clipped = { x: left, y: top, width: Math.min(maxWidth, x + width) - left, height: Math.min(maxHeight, y + height) - top };
    if (clipped.width < 2 || clipped.height < 2) throw new Error('The capture region is too small.');
    active?.settle({ kind: 'region', display: overlay.display, image: overlay.image, rect: clipped });
  });
}

function pixelSize(displays: Display[]): { width: number; height: number } {
  return {
    width: Math.max(...displays.map(display => Math.round(display.bounds.width * display.scaleFactor))),
    height: Math.max(...displays.map(display => Math.round(display.bounds.height * display.scaleFactor))),
  };
}

function encode(image: NativeImage): CapturedImage {
  const { width, height } = image.getSize();
  const png = image.toPNG();
  if (png.length <= uploadLimit) return { data: png, extension: 'png', width, height };
  for (const quality of [90, 75, 60]) {
    const jpeg = image.toJPEG(quality);
    if (jpeg.length <= uploadLimit) return { data: jpeg, extension: 'jpg', width, height };
  }
  throw new CaptureError('failed', 'The capture is larger than the 20 MB attachment limit. Select a smaller region.');
}

/**
 * Freezes every display (with My-bot windows hidden), lets the user pick a region or another app's window,
 * and returns the encoded image, or null when cancelled. Nothing is written to disk here.
 */
export async function captureScreen(options: { locale: 'ko' | 'en'; preload: string; exclude: BrowserWindow[] }): Promise<CapturedImage | null> {
  if (active) throw new CaptureError('busy', options.locale === 'ko' ? '이미 화면 캡처가 진행 중입니다.' : 'A capture is already in progress.');
  if (!['darwin', 'win32'].includes(process.platform)) throw new CaptureError('unsupported', 'Screen capture is available on macOS and Windows.');
  const ko = options.locale === 'ko';
  const permissionError = new CaptureError('permission', ko
    ? '화면 기록 권한이 필요합니다. 시스템 설정 › 개인정보 보호 및 보안 › 화면 및 시스템 오디오 녹음에서 My-bot을 허용한 뒤 My-bot을 다시 시작하세요.'
    : 'Screen Recording permission is required. Allow My-bot in System Settings › Privacy & Security › Screen & System Audio Recording, then restart My-bot.');
  if (['denied', 'restricted'].includes(screenPermission())) throw permissionError;
  const ownIds = new Set<string>();
  for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) ownIds.add(window.getMediaSourceId());
  const hidden = options.exclude.filter(window => !window.isDestroyed() && window.isVisible());
  let settled = false;
  active = { overlays: [], settle: () => undefined };
  const selection = new Promise<Selection>(resolve => {
    active!.settle = value => { if (!settled) { settled = true; resolve(value); } };
  });
  const displayChanged = () => active?.settle({ kind: 'error', error: new CaptureError('failed', ko ? '캡처 중 디스플레이 구성이 바뀌어 취소했습니다.' : 'Display configuration changed during capture; capture cancelled.') });
  try {
    for (const window of hidden) window.hide();
    if (hidden.length) await delay(250);
    const displays = screen.getAllDisplays();
    const size = pixelSize(displays);
    const [screens, windows] = await Promise.all([
      desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size }),
      desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 480, height: 300 } }),
    ]);
    if (['denied', 'restricted', 'not-determined'].includes(screenPermission())) throw permissionError;
    const picker: CaptureWindowSource[] = windows
      .filter(source => !ownIds.has(source.id) && source.name.trim() && !source.thumbnail.isEmpty())
      .slice(0, 60)
      .map(source => ({ id: source.id, name: source.name.slice(0, 200), thumbnail: source.thumbnail.toDataURL() }));
    const cursorDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    for (const [index, display] of displays.entries()) {
      const source = screens.find(item => item.display_id === String(display.id)) || (screens.length === displays.length ? screens[index] : undefined);
      if (!source || source.thumbnail.isEmpty()) continue;
      const window = new BrowserWindow({
        ...display.bounds, frame: false, transparent: false, resizable: false, movable: false, minimizable: false, maximizable: false,
        fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, enableLargerThanScreen: true, show: false,
        backgroundColor: '#000000', title: 'My-bot Capture',
        webPreferences: { preload: options.preload, nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false, spellcheck: false, additionalArguments: ['--my-bot-capture-overlay'] },
      });
      window.setAlwaysOnTop(true, 'screen-saver');
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', event => event.preventDefault());
      window.webContents.on('will-attach-webview', event => event.preventDefault());
      window.on('closed', () => active?.settle({ kind: 'cancel' }));
      const primary = display.id === cursorDisplay.id;
      active.overlays.push({ window, display, image: source.thumbnail, init: { locale: options.locale, screenshot: source.thumbnail.toDataURL(), windows: primary ? picker : [], primary } });
    }
    if (!active.overlays.length) throw new CaptureError('failed', ko ? '화면 이미지를 가져오지 못했습니다.' : 'Could not read the screen image.');
    screen.on('display-added', displayChanged);
    screen.on('display-removed', displayChanged);
    for (const overlay of active.overlays) {
      await overlay.window.loadURL(captureOverlayUrl);
      overlay.window.setBounds(overlay.display.bounds);
      overlay.window.show();
    }
    if (process.platform === 'darwin') app.focus({ steal: true });
    (active.overlays.find(overlay => overlay.init.primary) || active.overlays[0]).window.focus();
    const chosen = await selection;
    for (const overlay of active.overlays) if (!overlay.window.isDestroyed()) overlay.window.hide();
    if (chosen.kind === 'cancel') return null;
    if (chosen.kind === 'error') throw chosen.error;
    if (chosen.kind === 'region') {
      const { width } = chosen.image.getSize();
      const scale = width / chosen.display.bounds.width;
      const crop = { x: Math.round(chosen.rect.x * scale), y: Math.round(chosen.rect.y * scale), width: Math.round(chosen.rect.width * scale), height: Math.round(chosen.rect.height * scale) };
      return encode(chosen.image.crop(crop));
    }
    await delay(150);
    const fresh = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: size });
    const target = fresh.find(source => source.id === chosen.id);
    if (!target || target.thumbnail.isEmpty()) throw new CaptureError('failed', ko ? '선택한 창을 더 이상 찾을 수 없습니다.' : 'The selected window is no longer available.');
    return encode(target.thumbnail);
  } catch (error) {
    if (error instanceof CaptureError) throw error;
    throw new CaptureError('failed', error instanceof Error ? error.message : String(error));
  } finally {
    screen.removeListener('display-added', displayChanged);
    screen.removeListener('display-removed', displayChanged);
    const overlays = active?.overlays || [];
    active = null;
    for (const overlay of overlays) if (!overlay.window.isDestroyed()) overlay.window.destroy();
    for (const window of hidden) if (!window.isDestroyed()) window.showInactive();
  }
}
