/** What the floating quick-chat panel shows besides its orb; main sizes and places the window for it. */
import type { CabinetOpenRequest } from './cabinet.js';

export type DesktopSurface = 'none' | 'preview' | 'menu' | 'companion' | 'quickbar';
export const desktopSurfaces: readonly DesktopSurface[] = ['none', 'preview', 'menu', 'companion', 'quickbar'];
/** Panel geometry shared by main (window bounds) and the renderer (CSS anchors), in DIPs. */
export const desktopPanelMetrics = { orb: 52, gap: 10, pad: 18, margin: 14 } as const;
/** Renderer → main: the surface to show and its wanted size; main clamps it to the screen. */
export interface DesktopLayoutRequest { surface: DesktopSurface; width: number; height: number }
export interface DesktopState {
  sessionId: string | null;
  /** Surface the current window bounds were laid out for; content stays hidden until it matches the requested one. */
  surface: DesktopSurface;
  /** Side the surface opens toward from the orb (toward the wider half of the screen). */
  composerSide: 'left' | 'right';
  /** Whether the surface grows upward from the orb's bottom edge or downward from its top edge. */
  menuSide: 'above' | 'below';
  maxContentWidth: number;
  maxContentHeight: number;
  /** Unread replies/approvals of the mounted bot. */
  unread: number;
}

/** 'quick-chat' opens the quick bar (or the main composer when nothing is mounted); 'companion' opens the panel's chat window; 'setup' opens the setup notice in the main window. */
export type DesktopCommand = 'new-session' | 'preferences' | 'search' | 'quick-chat' | 'companion' | 'setup';
export type NotificationPermission = 'granted' | 'denied' | 'not-determined' | 'provisional' | 'unsupported' | 'unknown';
export type ScreenPermission = 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unsupported' | 'unknown';
export type SystemSettingsPane = 'notifications' | 'screen-recording';
export interface DesktopNativeStatus {
  shortcut: string; shortcutError: string;
  /** Registered only while a bot is mounted; empty while unmounted or disabled. */
  captureShortcut: string; captureShortcutError: string;
  notificationsSupported: boolean; notificationPermission: NotificationPermission;
  screenPermission: ScreenPermission;
  /** Requested = saved preference applied at the next launch; effective = this running process. */
  hardwareAcceleration: { requested: boolean; effective: boolean };
  spellCheck: boolean;
  canRestart: boolean;
}

/** A screenshot accepted in the capture overlay, destined for the mounted bot's quick-chat draft. Never sent automatically. */
export interface DesktopCapture { sessionId: string; name: string; dataUrl: string; width: number; height: number; bytes: number }
export type DesktopCaptureResult =
  | { status: 'captured'; capture: DesktopCapture }
  | { status: 'cancelled' }
  | { status: 'error'; reason: 'permission' | 'unsupported' | 'busy' | 'failed'; message: string };

/** Automatic import of Claude chats (claude.ai) through the app's own claude.ai login; desktop only. */
export interface ClaudeChatsStatus { loggedIn: boolean; syncing: boolean; syncedAt?: string; imported?: number; error?: string }
export type ClaudeChatsAction = 'status' | 'login' | 'sync' | 'logout';

export interface DesktopBridge {
  /** process.platform of the desktop app; the renderer leaves room for that platform's window controls. */
  readonly platform: NodeJS.Platform;
  readState(): Promise<DesktopState>;
  mount(sessionId: string): Promise<void>;
  unmount(): Promise<void>;
  openSession(sessionId: string): Promise<void>;
  setInteractive(interactive: boolean): Promise<void>;
  beginMove(): Promise<void>;
  move(): Promise<void>;
  endMove(): Promise<void>;
  /** Sizes and places the quick panel for the given surface (quick panel only). */
  setLayout(request: DesktopLayoutRequest): Promise<void>;
  markRead(sessionId: string): Promise<void>;
  nativeStatus(): Promise<DesktopNativeStatus>;
  refreshPreferences(): Promise<DesktopNativeStatus>;
  restartForUpdate(): Promise<void>;
  /** Relaunches the app to apply launch-time preferences; refused while any bot is running. */
  relaunch(): Promise<void>;
  /** Starts the window/region capture overlay for the mounted bot (quick panel only). */
  capture(): Promise<void>;
  openSystemSettings(pane: SystemSettingsPane): Promise<void>;
  /** Opens a 서류함 item natively; main resolves it through the server and opens only paths inside the 서류함. */
  openCabinet(request: CabinetOpenRequest): Promise<void>;
  /** Shows a content-free test notification, prompting for permission when not yet determined. */
  testNotification(): Promise<DesktopNativeStatus>;
  onCommand(listener: (command: DesktopCommand) => void): () => void;
  onState(listener: (state: DesktopState) => void): () => void;
  onOpenSession(listener: (sessionId: string) => void): () => void;
  onCapture(listener: (result: DesktopCaptureResult) => void): () => void;
  /** Claude chats import: read the status, sign in to claude.ai (opens a window), import now, or sign out. */
  claudeChats(action: ClaudeChatsAction): Promise<ClaudeChatsStatus>;
  onClaudeChats(listener: (status: ClaudeChatsStatus) => void): () => void;
}

/** Narrow bridge exposed only inside the capture overlay windows. */
export interface CaptureWindowSource { id: string; name: string; thumbnail: string }
export interface CaptureOverlayInit { locale: 'ko' | 'en'; screenshot: string; windows: CaptureWindowSource[]; primary: boolean }
export interface CaptureOverlayBridge {
  init(): Promise<CaptureOverlayInit>;
  selectRegion(rect: { x: number; y: number; width: number; height: number }): Promise<void>;
  selectWindow(id: string): Promise<void>;
  cancel(): Promise<void>;
}

declare global {
  interface Window {
    agentDeskDesktop?: DesktopBridge;
    agentDeskCapture?: CaptureOverlayBridge;
  }
}

/** Window zoom steps (Chrome's): ⌘/Ctrl + and − move one step, ⌘/Ctrl 0 returns to 100%. */
export const ZOOM_FACTORS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

/** The header scales with page zoom, but macOS draws its buttons in window points. */
export function macWindowControls(zoom: number, fullscreen: boolean) {
  const position = { x: 18, y: Math.round(26 * zoom) - 8 };
  // Reserve the three native buttons (up to 58pt across) plus 12pt of clearance.
  return {
    position,
    left: fullscreen ? 0 : (position.x + 58 + 12) / zoom,
    top: fullscreen ? 0 : (position.y + 16 + 12) / zoom,
  };
}

/** The zoom a key press asks for, or undefined when it is not a zoom key. `code` keeps it independent of the keyboard layout. */
export function zoomKey(input: { type: string; code: string; meta: boolean; control: boolean; alt: boolean }, mac: boolean): 1 | -1 | 0 | undefined {
  if (input.type !== 'keyDown' || input.alt || !(mac ? input.meta : input.control)) return undefined;
  if (input.code === 'Equal' || input.code === 'NumpadAdd') return 1;
  if (input.code === 'Minus' || input.code === 'NumpadSubtract') return -1;
  if (input.code === 'Digit0' || input.code === 'Numpad0') return 0;
  return undefined;
}

/** The next zoom factor: one step from the nearest step of `current`, 1 for a reset, clamped to the ends. */
export function nextZoom(current: number, direction: 1 | -1 | 0): number {
  if (direction === 0) return 1;
  const nearest = ZOOM_FACTORS.reduce((best, factor, index) => Math.abs(factor - current) < Math.abs(ZOOM_FACTORS[best]! - current) ? index : best, 0);
  return ZOOM_FACTORS[Math.min(ZOOM_FACTORS.length - 1, Math.max(0, nearest + direction))]!;
}
