import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { claudeOAuthService } from './auth.js';
import { featureService, keychainCommand } from './secrets.js';
import { windowsCredentialStore, type CredentialStore } from './windows-credentials.js';

/**
 * Tables whose rows mean a credential was saved under `My-bot.features.<hash>`. Each is optional: a missing table is
 * simply "no evidence" (the feature was never used on this data folder).
 */
const FEATURE_EVIDENCE_TABLES = [
  'feature_secrets', 'feature_cards', 'feature_web_logins', 'feature_connector_accounts',
  'dooray_account', 'google_accounts', 'mail_inboxes', 'listener_connections', 'slack_config',
] as const;

export type IdentityResult = 'match' | 'none-saved' | 'mismatch' | 'error';
export interface ServiceCheck { service: string; result: IdentityResult; evidence: string[]; detail?: string }
export interface IdentityReport { instanceKeyHash: string; services: ServiceCheck[]; ok: boolean }

/** Whether the OS credential store holds any item under `service`. Throws when the lookup itself fails. */
export type CredentialProbe = (service: string) => Promise<boolean>;

export type KeychainRunner = (args: string[]) => Promise<{ code: number | null; value: string }>;

export function platformProbe(platform: NodeJS.Platform = process.platform, credentials: () => CredentialStore = windowsCredentialStore, runner: KeychainRunner = keychainCommand): CredentialProbe {
  if (platform === 'win32') return async service => credentials().list(`${service}/`).length > 0;
  if (platform === 'darwin') return async service => {
    const result = await runner(['find-generic-password', '-s', service]);
    if (result.code === 0) return true;
    if (result.code === 44) return false;
    throw new Error(`Keychain 조회 실패 (exit ${String(result.code)})`);
  };
  return async () => false;
}

function evidenceRows(db: DatabaseSync): string[] {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(row => row.name));
  return FEATURE_EVIDENCE_TABLES.filter(table => tables.has(table) && Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n) > 0);
}

/**
 * Before a data folder moves, prove that the identity it will keep (`instanceKey`) is the one its saved credentials
 * really live under. Evidence comes from the DB (rows that only exist after a credential was saved) and from
 * `auth/claude-account`; the OS store is then asked for each service. Evidence without an item is a `mismatch`: the
 * credentials were saved under a different root string, and migrating would silently log the user out of everything.
 */
export async function checkKeychainIdentity({ instanceKey, db, root, probe = platformProbe() }: { instanceKey: string; db: DatabaseSync; root: string; probe?: CredentialProbe }): Promise<IdentityReport> {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
  const targets = [
    { service: featureService(instanceKey), evidence: evidenceRows(db) },
    { service: claudeOAuthService(instanceKey), evidence: existsSync(path.join(root, 'auth', 'claude-account')) ? ['auth/claude-account'] : [] },
  ];
  const services: ServiceCheck[] = [];
  for (const target of targets) {
    if (!target.evidence.length) { services.push({ ...target, result: 'none-saved' }); continue; }
    try { services.push({ ...target, result: (await probe(target.service)) ? 'match' : 'mismatch' }); }
    catch (error) { services.push({ ...target, result: 'error', detail: error instanceof Error ? error.message : String(error) }); }
  }
  return { instanceKeyHash: hash(instanceKey).slice(0, 8), services, ok: services.every(item => item.result === 'match' || item.result === 'none-saved') };
}

export function describeIdentityFailure(report: IdentityReport): string {
  return report.services.filter(item => item.result === 'mismatch' || item.result === 'error')
    .map(item => item.result === 'mismatch'
      ? `${item.service}: 저장 기록(${item.evidence.join(', ')})은 있는데 자격 증명 저장소에 항목이 없습니다`
      : `${item.service}: 자격 증명 저장소 조회 실패 (${item.detail ?? '알 수 없음'})`).join('; ');
}
