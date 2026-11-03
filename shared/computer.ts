export interface BrowserRecordingStep {
  at: number;
  tabId: string;
  action: 'navigate' | 'click' | 'type' | 'key' | 'scroll' | 'tab';
  url?: string;
  operation?: 'new' | 'select' | 'close';
  selector?: string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  deltaX?: number;
  deltaY?: number;
  redacted?: boolean;
}
export interface BrowserRecording {
  id: string;
  sessionId: string;
  startedAt: number;
  stoppedAt: number | null;
  steps: BrowserRecordingStep[];
}
export interface ComputerTab { id: string; title: string; url: string }
export interface ComputerStatus {
  running: boolean;
  humanOwned: boolean;
  ownerMatches: boolean;
  csrfToken: string;
  tabs: ComputerTab[];
  activeTabId: string | null;
  recording: BrowserRecording | null;
  error: string | null;
  image: string;
  viewport: { width: number; height: number };
  live: { maxFps: number; maxViewers: number };
}
/** Human-only live input. Model tools never accept these kinds. */
export type ComputerInputEvent =
  | { action: 'pointer'; type: 'down' | 'up' | 'move'; x: number; y: number; button: 'none' | 'left' | 'middle' | 'right'; buttons: number; clickCount?: number; modifiers: number }
  | { action: 'wheel'; x: number; y: number; deltaX: number; deltaY: number; modifiers: number }
  | { action: 'keyboard'; type: 'down' | 'up'; key: string; code: string; keyCode: number; location: number; modifiers: number; autoRepeat?: boolean }
  | { action: 'ime'; type: 'composition' | 'commit'; text: string; selectionStart?: number; selectionEnd?: number }
  | { action: 'paste'; text: string };
export interface WebAuthnDevice { path: string; label: string }
export type WebAuthnStage = 'consent' | 'pin' | 'select' | 'touch' | 'working';
/** Public consent view. Never contains challenges, credential IDs, user handles, PINs, or results. */
export interface WebAuthnRequestView {
  id: string;
  sessionId: string;
  kind: 'get' | 'create';
  origin: string;
  rpId: string;
  rpName?: string;
  userName?: string;
  userVerification: 'required' | 'preferred' | 'discouraged';
  stage: WebAuthnStage;
  devices: WebAuthnDevice[];
  device?: WebAuthnDevice;
  pinInvalid?: boolean;
  pinRetries?: number | null;
  accounts?: { index: number; label: string }[];
  message?: string;
  createdAt: number;
  expiresAt: number;
}
export interface WebAuthnStatus {
  enabled: boolean;
  toolsReady: boolean;
  canInstall: boolean;
  setup: { state: 'idle' | 'installing' | 'ready' | 'failed' | 'cancelled'; error?: string };
  csrfToken: string;
  requests: WebAuthnRequestView[];
}
