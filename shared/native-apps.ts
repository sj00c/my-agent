export type NativeAppDecision = 'allow' | 'ask' | 'refuse';
export type NativePermissionKind = 'accessibility' | 'screenRecording';

export interface NativeAppGrant { bundleId: string; name: string; decision: NativeAppDecision; updatedAt: string }
export interface NativeAppEntry {
  bundleId: string; name: string; running: boolean; pid?: number;
  /** Human-readable block category; blocked apps can never be targeted, regardless of grants. */
  blocked?: string;
  decision: NativeAppDecision;
}
/** The single app currently under model control on this Mac (one app at a time, host-wide). */
export interface NativeAppControl {
  sessionId: string; sessionTitle: string; bundleId: string; name: string; pid: number;
  startedAt: string; lastActionAt: string; lastAction: string; busy: boolean;
}
export interface NativeHelperStatus {
  state: 'unsupported' | 'missing' | 'stopped' | 'running' | 'failed';
  path: string; detail: string; buildCommand: string;
}
export interface NativePermissions {
  accessibility: boolean; screenRecording: boolean;
  /** 'helper': TCC grants belong to My-bot Computer Use itself; 'inherited': to the launching app. */
  attribution: 'helper' | 'inherited';
}
export interface NativeAppsStatus {
  helper: NativeHelperStatus;
  permissions: NativePermissions | null;
  control: NativeAppControl | null;
  grants: NativeAppGrant[];
  saveScreenshots: boolean;
}
