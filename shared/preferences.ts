export interface Preferences {
  theme: 'system' | 'light' | 'dark';
  locale: 'ko' | 'en';
  notifications: { enabled: boolean; completed: boolean; approval: boolean; badge: boolean };
  /** Native notifications play the OS default sound when enabled. */
  sound: { enabled: boolean };
  quickChatShortcut: string;
  /** Global shortcut that captures a window/region into the mounted quick chat draft; blank disables. */
  captureShortcut: string;
  spellCheck: boolean;
  /** IANA timezone used for new routine defaults and timestamps; blank follows the OS. */
  timezone: string;
  /** Requested Chromium GPU acceleration; applied by the desktop app on its next launch. */
  hardwareAcceleration: boolean;
  /** A bot that waits for mail all day: the desktop app starts at sign-in and keeps the computer from idle sleep (the screen may still turn off). */
  standby: { openAtLogin: boolean; keepAwake: boolean };
  budget: { monthlyUsd: number | null; monthlyTokens: number | null };
  /** 봇이 먼저 제안: off by default. `times`: the two daily check-in times (HH:MM, the timezone above). */
  initiative: { checkins: boolean; botId: string | null; times: [string, string] };
}
export const defaultPreferences: Preferences = {
  theme: 'system', locale: 'ko',
  notifications: { enabled: true, completed: true, approval: true, badge: true },
  sound: { enabled: true },
  quickChatShortcut: 'CommandOrControl+Shift+Space',
  captureShortcut: 'Alt+Shift+Space',
  spellCheck: true,
  timezone: '',
  hardwareAcceleration: true,
  standby: { openAtLogin: true, keepAwake: true },
  budget: { monthlyUsd: null, monthlyTokens: null },
  initiative: { checkins: false, botId: null, times: ['09:00', '14:00'] },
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
/** CI result for a commit on GitHub: `none` means the commit is not pushed yet (or has no CI runs). */
export type DevCiState = 'success' | 'failure' | 'pending' | 'none' | 'unknown';
export interface DevCommit { sha: string; subject: string; date: string }
/** The checkout's position against its own branch on origin (`main` or `dev`; other branches follow nothing) and the CI result of the commit an update installs. */
export interface DevChannel {
  /** False when the checkout is on another branch: only local rebuilds are offered then. */
  following: boolean;
  branch: string | null; head: string; remote: string | null;
  /** Commits on the followed origin branch not in HEAD (newest first, at most 20) and how many there are. */
  behind: number; ahead: number; incoming: DevCommit[];
  dirty: boolean;
  /** The commit an update would build: the origin branch when behind, else HEAD. */
  target: DevCommit | null;
  ci: DevCiState; ciUrl?: string;
  /** Why an update cannot be installed right now. */
  blocked?: string;
  /** Fetch or GitHub lookup failure (the rest is from the last known state). */
  error?: string;
}
export interface LocalUpdateStatus {
  state: 'unchecked' | 'check-failed' | 'current' | 'available' | 'building' | 'ready' | 'failed';
  version: string; sourceFingerprint?: string; buildFingerprint?: string;
  checkedAt?: string; message: string; restartRequired: boolean;
  git?: DevChannel;
}
/** What the update endpoints answer while a bot works; the header button and the desktop match it to wait quietly instead of showing an error. */
export const UPDATE_BUSY_MESSAGE = '봇이 작업 중이거나 대기 중인 작업이 있어 업데이트할 수 없습니다. 모두 끝나면 이어서 진행합니다.';
/**
 * A CI-passed commit of the followed origin branch that the running app does not run yet: one this checkout can
 * fast-forward to, or the one it already sits on cleanly when the commit landed here first (committed in this checkout,
 * or pulled by hand) and the running build predates it. Local edits or unpushed commits alone are not an update.
 */
export function upstreamUpdate(status: LocalUpdateStatus | null | undefined): boolean {
  const git = status?.git;
  if (status?.state !== 'available' || !git?.following || git.blocked || git.ci !== 'success' || !git.target) return false;
  return git.behind > 0 || (!git.dirty && git.ahead === 0 && git.head === git.remote);
}
/**
 * Why a new commit on the followed origin branch stays uninstalled until something on this PC changes: local edits or
 * commits in the way, or a CI result that could not be read (no GitHub login, a blocked network). Undefined when there
 * is nothing new, when it can be installed, and while CI runs or failed, which resolves upstream.
 */
export function updateHeldBack(status: LocalUpdateStatus | null | undefined): string | undefined {
  const git = status?.git;
  if (status?.state !== 'available' || !git?.following || !git.behind || git.ci === 'pending' || git.ci === 'failure' || git.ci === 'none') return undefined;
  if (git.blocked) return git.blocked;
  if (git.ci !== 'unknown') return undefined;
  const hint = git.error ? githubFailureHint(git.error) : undefined;
  return `새 버전이 있지만 GitHub에서 CI 결과를 확인하지 못해 받지 않았습니다.${hint ? ` ${hint}` : ''}${git.error ? ` (${git.error})` : ''}`;
}

/** What to do about a failed GitHub call, from its error text; undefined when the text names no known cause. */
export function githubFailureHint(error: string): string | undefined {
  if (/CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)/.test(error)) return '회사망의 인증서 검사 때문에 GitHub에 연결하지 못했습니다. 인증서를 Windows 인증서 저장소에 설치하세요.';
  if (/ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT|TimeoutError|timed out|Could not resolve host/i.test(error)) return 'GitHub에 연결하지 못했습니다. 인터넷 연결을 확인하세요. 연결되면 다시 확인합니다.';
  if (/GitHub API 401|HTTP 401/.test(error)) return '이 PC의 GitHub 로그인이 만료됐습니다. 저장소 폴더에서 git fetch를 실행해 다시 로그인하세요.';
  if (/GitHub API 403|HTTP 403/.test(error)) return 'GitHub 조회 한도를 넘었습니다(로그인 없이 시간당 60번). 잠시 뒤 다시 확인합니다.';
  if (/GitHub API 404|HTTP 404/.test(error)) return 'GitHub에서 저장소를 찾지 못했습니다. 저장소가 비공개로 바뀌었거나 주소가 바뀌었는지 확인하세요.';
  if (/not recognized|ENOENT|gh auth login/i.test(error)) return '이 PC에 GitHub 로그인이 없습니다. 저장소 폴더에서 git fetch를 한 번 실행해 로그인하세요.';
  return undefined;
}
