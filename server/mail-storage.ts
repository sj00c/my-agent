import type { Store } from './store.js';

const SETTING_KEY = 'auto_save';

function ensureSettings(store: Store): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS mail_storage_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL CHECK(value IN ('0', '1')))`);
}

/** Whether the user's opt-in for saving attachments from received requests is enabled. */
export function autoSaveMail(store: Store): boolean {
  ensureSettings(store);
  const row = store.db.prepare('SELECT value FROM mail_storage_settings WHERE key=?').get(SETTING_KEY) as { value: string } | undefined;
  return row?.value === '1';
}

/** Persist the global mail attachment setting separately from other global preferences. */
export function setAutoSaveMail(store: Store, enabled: boolean): void {
  ensureSettings(store);
  store.db.prepare(`INSERT INTO mail_storage_settings(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(SETTING_KEY, enabled ? '1' : '0');
}

/** Explicit tool inputs win; implicit saving is limited to the exact mail delivered to the received-request bot. */
export function shouldSaveMailAttachments(
  store: Store,
  sessionId: string,
  submission: { source?: string; mailKey?: string } | undefined,
  mailKey: string,
  requested?: boolean,
  gmailAccount?: { selected: string; received?: string },
): boolean {
  if (requested !== undefined) return requested;
  if (!autoSaveMail(store) || submission?.source !== 'mail' || submission.mailKey !== mailKey) return false;
  const inbox = store.db.prepare('SELECT 1 FROM product_profiles WHERE session_id=? AND inbox=1').get(sessionId);
  if (!inbox) return false;
  if (mailKey.startsWith('gmail:')) return !!gmailAccount?.received && gmailAccount.selected === gmailAccount.received;
  return true;
}
