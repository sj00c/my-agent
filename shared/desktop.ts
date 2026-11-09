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

/** 'quick-chat' opens the quick bar (or the main composer when nothing is mounted); 'companion' opens the panel's chat window. */
export type DesktopCommand = 'new-session' | 'preferences' | 'search' | 'quick-chat' | 'companion';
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
