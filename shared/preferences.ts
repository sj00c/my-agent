export const notificationTones = ['system', 'chime', 'bell', 'pop', 'marimba', 'soft'] as const;
export type NotificationTone = typeof notificationTones[number];
export interface Preferences {
  theme: 'system' | 'light' | 'dark';
  locale: 'ko' | 'en';
  notifications: { enabled: boolean; completed: boolean; approval: boolean; badge: boolean };
  /** One sound per completion/approval notification: 'system' uses the OS notification sound, other tones are synthesized locally and the native notification is silent. */
  sound: { enabled: boolean; tone: NotificationTone };
  quickChatShortcut: string;
  /** Global shortcut that captures a window/region into the mounted quick chat draft; blank disables. */
  captureShortcut: string;
  spellCheck: boolean;
  /** IANA timezone used for new routine defaults and timestamps; blank follows the OS. */
  timezone: string;
  /** Requested Chromium GPU acceleration; applied by the desktop app on its next launch. */
  hardwareAcceleration: boolean;
  speech: { enabled: boolean; autoSpeak: boolean; language: string; voice: string; rate: number };
  budget: { monthlyUsd: number | null; monthlyTokens: number | null };
}
export const defaultPreferences: Preferences = {
  theme: 'system', locale: 'ko',
  notifications: { enabled: true, completed: true, approval: true, badge: true },
  sound: { enabled: true, tone: 'system' },
  quickChatShortcut: 'CommandOrControl+Shift+Space',
  captureShortcut: 'Alt+Shift+Space',
  spellCheck: true,
  timezone: '',
  hardwareAcceleration: true,
  speech: { enabled: true, autoSpeak: false, language: 'ko-KR', voice: '', rate: 1 },
  budget: { monthlyUsd: null, monthlyTokens: null },
};
export const shortcutPattern = /^(?:(?:CommandOrControl|CmdOrCtrl|Command|Control|Alt|Option|Shift|Super)\+)+(?:[A-Z0-9]|Space|F(?:[1-9]|1[0-9]|2[0-4]))$/i;

/** True when `value` is an IANA zone accepted by this runtime's Intl implementation. */
export function isValidTimezone(value: string): boolean {
  if (!value || value.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; } catch { return false; }
}

/** The configured IANA timezone, or the OS zone when unset or unsupported. */
export function resolveTimezone(preferences: Pick<Preferences, 'timezone'>): string {
  if (isValidTimezone(preferences.timezone)) return preferences.timezone;
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** Normalized shortcut identity, so CmdOrCtrl+Shift+A and CommandOrControl+shift+a compare equal. */
export function shortcutKey(value: string): string {
  const parts = value.split('+').map(part => part.toLowerCase());
  const key = parts.pop() || '';
  const aliases: Record<string, string> = { cmdorctrl: 'commandorcontrol', option: 'alt' };
  return [...new Set(parts.map(part => aliases[part] || part))].sort().concat(key).join('+');
}
export interface LocalUsage {
  month: string; inputTokens: number; outputTokens: number; reportedCostUsd: number;
  costReportedEvents: number; events: number; since: string;
}
export interface LocalUpdateStatus {
  state: 'unchecked' | 'current' | 'available' | 'building' | 'ready' | 'failed';
  version: string; sourceFingerprint?: string; buildFingerprint?: string;
  checkedAt?: string; message: string; restartRequired: boolean;
}
