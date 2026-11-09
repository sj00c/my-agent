/**
 * Recovery CLI for the storage redesign: runs Phase A (data folder), Phase C (workspaces) and Phase B (서류함 filing)
 * without the app. Stop My-bot first; Phase A refuses a live server itself.
 *
 *   npx tsx server/storage-migration-cli.ts --legacy <dir> --data <dir> --cabinet <dir> [--dry-run] [--instance-key k] [--report-orphans]
 *
 * --dry-run runs every phase on a temporary copy (data and cabinet) and prints the reports; nothing real changes.
 * --report-orphans only lists workspace folders whose bot no longer exists. Nothing is ever deleted.
 */
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DataRootError, migrateDataRoot } from './data-root.js';
import { Store } from './store.js';
import { fileLegacy, moveWorkspaces } from './storage-migration.js';

const { values } = parseArgs({ options: {
  legacy: { type: 'string' }, data: { type: 'string' }, cabinet: { type: 'string' },
  'dry-run': { type: 'boolean', default: false }, 'instance-key': { type: 'string' }, 'report-orphans': { type: 'boolean', default: false },
} });
if (!values.data || !values.cabinet) {
  console.error('usage: storage-migration-cli --legacy <dir> --data <dir> --cabinet <dir> [--dry-run] [--instance-key k] [--report-orphans]');
  process.exit(2);
}
let data = path.resolve(values.data), cabinet = path.resolve(values.cabinet);
let legacy = values.legacy ? path.resolve(values.legacy) : undefined;
// Credentials stay keyed by the original legacy path, also when a dry run works on a copy.
const instanceKey = values['instance-key'] ?? legacy;

async function orphans(): Promise<string[]> {
  const store = new Store(data, { cabinetRoot: cabinet, ...(values['instance-key'] ? { instanceKey: values['instance-key'] } : {}) });
  try {
    const known = new Set(store.list().map(session => session.id));
    return (await readdir(path.join(data, 'workspaces'), { withFileTypes: true }).catch(() => []))
      .filter(entry => entry.isDirectory() && !known.has(entry.name)).map(entry => path.join(data, 'workspaces', entry.name));
  } finally { store.close(); }
}

if (values['report-orphans']) {
  if (!existsSync(path.join(data, 'sessions.sqlite'))) { console.error(`${data}에 데이터가 없습니다.`); process.exit(1); }
  console.log(JSON.stringify({ orphans: await orphans() }, null, 2));
  process.exit(0);
}

let scratch: string | undefined;
if (values['dry-run']) {
  scratch = await mkdtemp(path.join(tmpdir(), 'mybot-migration-dry-'));
  const copy = async (from: string | undefined, name: string) => {
    if (!from || !existsSync(from)) return path.join(scratch!, name);
    await cp(from, path.join(scratch!, name), { recursive: true, verbatimSymlinks: true });
    return path.join(scratch!, name);
  };
  legacy = legacy && existsSync(legacy) ? await copy(legacy, 'legacy') : legacy;
  data = await copy(data, 'data');
  cabinet = await copy(cabinet, 'cabinet');
}

try {
  const phaseA = legacy ? await migrateDataRoot({ legacy, target: data, log: line => console.error(line), ...(instanceKey ? { instanceKey } : {}) }) : undefined;
  const store = new Store(data, { cabinetRoot: cabinet, ...(values['instance-key'] ? { instanceKey: values['instance-key'] } : {}) });
  try {
    const phaseC = await moveWorkspaces(data, new Set(store.list().map(session => session.id)));
    const phaseB = await fileLegacy(store);
    console.log(JSON.stringify({ dryRun: values['dry-run'], phaseA, phaseC, phaseB: { ...phaseB, filed: phaseB.filed.length, details: phaseB.filed } }, null, 2));
    if (phaseB.failed.length) process.exitCode = 1;
  } finally { store.close(); }
} catch (error) {
  if (!(error instanceof DataRootError)) throw error;
  console.error(`My-bot data error: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (scratch) await rm(scratch, { recursive: true, force: true });
}
