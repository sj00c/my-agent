/** The UI is only served to this computer, so the browser's OS is the server's OS. */
export const isWindows = typeof navigator !== 'undefined' && navigator.userAgent.includes('Windows');
/** Where My-bot keeps secrets: Windows Credential Manager on Windows, the login Keychain on macOS. */
export const SECURE_STORE = isWindows ? 'Windows 자격 증명 관리자' : 'macOS 키체인';
/** English name of the same store, for bilingual `t(ko, en)` strings. */
export const SECURE_STORE_EN = isWindows ? 'Windows Credential Manager' : 'macOS Keychain';
/** How the UI refers to the computer that stores secrets and data. */
export const THIS_COMPUTER = isWindows ? '이 PC' : '이 Mac';
