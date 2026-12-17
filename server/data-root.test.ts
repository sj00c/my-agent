import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { DataRootError, migrateDataRoot } from './data-root.js';
import { checkKeychainIdentity, platformProbe } from './identity-preflight.js';
import { cabinetRoot, defaultDataRoot, icloudDocumentsStatus } from './paths.js';
import { moveWorkspaces } from './storage-migration.js';
import { featureService } from './secrets.js';
import { readInstanceFile, Store } from './store.js';

async function sandbox(t: TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), 'mybot-data-root-'));
  const open: { close(): void }[] = [];
  // One hook closes every opened store before the folder goes: Windows cannot delete an open database.
  t.after(async () => { for (const item of open) item.close(); await rm(base, { recursive: true, force: true }); });
  const own = <T extends { close(): void }>(item: T) => { open.push(item); return item; };
  return { base, own, legacy: path.join(base, 'repo', '.agent-desk'), target: path.join(base, 'Application Support', 'My-bot', 'data') };
}

/** A legacy dev folder with a real database, one saved secret row, one bot and its workspace file. */
async function legacyFolder(legacy: string, { secret = true } = {}) {
  const store = new Store(legacy);
  const bot = store.create('claude');
  if (secret) store.db.exec("CREATE TABLE feature_secrets (id TEXT); INSERT INTO feature_secrets VALUES ('x')");
  store.close();
  await writeFile(path.join(store.workspace(bot.session.id), 'note.txt'), 'hello');
  await mkdir(path.join(legacy, 'local-update-abc'), { recursive: true });
  await writeFile(path.join(legacy, 'local-update-abc', 'big.bin'), 'skip me');
  return bot.session.id;
}

const always = (found: boolean) => async () => found;
const quiet = () => {};

test('default data root is the per-user app data folder on every platform', () => {
  assert.equal(defaultDataRoot('darwin', {}, '/Users/a'), '/Users/a/Library/Application Support/My-bot/data');
  assert.equal(defaultDataRoot('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'C:\\Users\\a'), 'C:\\Users\\a\\AppData\\Roaming\\My-bot\\data');
  assert.equal(defaultDataRoot('linux', {}, '/home/a'), '/home/a/.local/share/My-bot/data');
  assert.equal(cabinetRoot('darwin', {}, '/Users/a'), '/Users/a/Documents/My-bot');
  assert.equal(cabinetRoot('darwin', { MYBOT_CABINET_DIR: '/x/My-bot' }, '/Users/a'), path.resolve('/x/My-bot'));
  assert.equal(icloudDocumentsStatus('/x/My-bot', 'win32'), 'not-applicable');
});

test('a store keeps one identity: fresh roots record it, existing roots adopt it, saved identities win', async t => {
  const { base } = await sandbox(t);
  const fresh = new Store(path.join(base, 'fresh'));
  assert.equal(fresh.instanceOrigin, 'fresh');
  assert.equal(fresh.instanceKey, path.join(base, 'fresh'));
  fresh.close();
  const existing = new Store(path.join(base, 'fresh'));
  assert.equal(existing.instanceOrigin, 'existing');
  existing.close();

  const old = path.join(base, 'old');
  new Store(old).close();
  await rm(path.join(old, 'instance.json'));
  const adopted = new Store(old);
  assert.equal(adopted.instanceOrigin, 'adopted');
  assert.equal(readInstanceFile(old)?.instanceKey, old);
  adopted.close();

  await writeFile(path.join(old, 'instance.json'), '{broken');
  assert.throws(() => new Store(old), /손상/);
});

test('preflight: saved-credential evidence must have an item under the kept identity', async t => {
  const { base } = await sandbox(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const none = await checkKeychainIdentity({ instanceKey: base, db, root: base, probe: always(false) });
  assert.deepEqual(none.services.map(item => item.result), ['none-saved', 'none-saved']);
  assert.equal(none.ok, true);

  db.exec("CREATE TABLE dooray_account (id TEXT); INSERT INTO dooray_account VALUES ('a')");
  const asked: string[] = [];
  const match = await checkKeychainIdentity({ instanceKey: base, db, root: base, probe: async service => { asked.push(service); return true; } });
  assert.equal(match.services[0].result, 'match');
  assert.deepEqual(match.services[0].evidence, ['dooray_account']);
  assert.deepEqual(asked, [featureService(base)]);

  await mkdir(path.join(base, 'auth'));
  await writeFile(path.join(base, 'auth', 'claude-account'), 'acct');
  const mismatch = await checkKeychainIdentity({ instanceKey: base, db, root: base, probe: async service => service.startsWith('My-bot.features.') });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.services[1].result, 'mismatch');

  const failed = await checkKeychainIdentity({ instanceKey: base, db, root: base, probe: async () => { throw new Error('locked'); } });
  assert.deepEqual(failed.services.map(item => item.result), ['error', 'error']);
});

test('preflight: a saved IMAP account counts as saved-credential evidence', async t => {
  const { base } = await sandbox(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE imap_accounts (id TEXT); INSERT INTO imap_accounts VALUES ('a')");
  const report = await checkKeychainIdentity({ instanceKey: base, db, root: base, probe: always(false) });
  assert.deepEqual(report.services[0].evidence, ['imap_accounts']);
  assert.equal(report.services[0].result, 'mismatch');
});

test('phase A moves the legacy folder, keeps the identity and archives the original', async t => {
  const { legacy, target, own } = await sandbox(t);
  const id = await legacyFolder(legacy);
  const report = await migrateDataRoot({ legacy, target, probe: always(true), log: quiet, now: new Date('2026-11-09T00:00:00Z') });
  assert.equal(report.outcome, 'migrated');
  assert.ok(report.archivedLegacy && existsSync(path.join(report.archivedLegacy, 'sessions.sqlite')));
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(`${target}.partial`), false);
  assert.equal(existsSync(path.join(target, 'local-update-abc')), false);
  const instance = readInstanceFile(target)!;
  assert.equal(instance.instanceKey, legacy);
  assert.equal(instance.migratedFrom, legacy);
  assert.equal((await readdir(path.join(target, 'migrations'))).length, 1);

  const store = own(new Store(target));
  assert.equal(store.instanceKey, legacy);
  assert.equal(store.instanceOrigin, 'migrated');
  assert.equal(store.get(id)?.id, id);
  assert.equal(await readFile(path.join(store.workspace(id), 'note.txt'), 'utf8'), 'hello');
});

test('phase A does nothing without legacy data and refuses split-brain without creating a database', async t => {
  const { legacy, target } = await sandbox(t);
  assert.equal((await migrateDataRoot({ legacy, target, probe: always(true), log: quiet })).outcome, 'none');
  await legacyFolder(legacy);
  new Store(target).close();
  await assert.rejects(migrateDataRoot({ legacy, target, probe: always(true), log: quiet }), DataRootError);
  assert.ok(existsSync(path.join(legacy, 'sessions.sqlite')));
});

test('phase A refuses on a credential mismatch, a live legacy server or a busy port, leaving no target', async t => {
  const { legacy, target } = await sandbox(t);
  await legacyFolder(legacy);
  await assert.rejects(migrateDataRoot({ legacy, target, probe: always(false), log: quiet }), /자격 증명/);
  assert.equal(existsSync(target), false);

  await writeFile(path.join(legacy, 'server.lock'), String(process.ppid));
  await assert.rejects(migrateDataRoot({ legacy, target, probe: always(true), log: quiet }), /pid/);
  await rm(path.join(legacy, 'server.lock'));

  const server = createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  await assert.rejects(migrateDataRoot({ legacy, target, port, probe: always(true), log: quiet }), /포트/);
  assert.equal(existsSync(target), false);
});

test('phase A finishes an interrupted move and sets aside desktop leftovers in the target', async t => {
  const { legacy, target } = await sandbox(t);
  await legacyFolder(legacy);
  await mkdir(path.join(target, 'desktop'), { recursive: true });
  await writeFile(path.join(target, 'desktop', 'state.json'), '{}');
  const report = await migrateDataRoot({ legacy, target, probe: always(true), log: quiet });
  assert.ok(report.preMigration && existsSync(path.join(report.preMigration, 'desktop', 'state.json')));

  // Simulate a crash after the rename but before archiving: the legacy folder is back.
  await mkdir(legacy, { recursive: true });
  new Store(legacy).close();
  const finished = await migrateDataRoot({ legacy, target, probe: always(true), log: quiet, now: new Date('2026-11-10T00:00:00Z') });
  assert.equal(finished.outcome, 'finished');
  assert.equal(existsSync(legacy), false);
});

test('phase C moves every workspace, keeps orphans, is idempotent and refuses two copies', async t => {
  const { base } = await sandbox(t);
  const root = path.join(base, 'data');
  for (const id of ['bot-a', 'orphan-b']) {
    await mkdir(path.join(root, 'sessions', id, 'workspace', 'forms'), { recursive: true });
    await writeFile(path.join(root, 'sessions', id, 'workspace', 'forms', 'a.hwp'), id);
  }
  const report = await moveWorkspaces(root, new Set(['bot-a']));
  assert.deepEqual(report.moved.sort(), ['bot-a', 'orphan-b']);
  assert.deepEqual(report.orphans, ['orphan-b']);
  assert.equal(await readFile(path.join(root, 'workspaces', 'bot-a', 'forms', 'a.hwp'), 'utf8'), 'bot-a');
  assert.equal(existsSync(path.join(root, 'sessions', 'bot-a', 'workspace')), false);
  assert.deepEqual((await moveWorkspaces(root, new Set())).moved, []);

  await mkdir(path.join(root, 'sessions', 'bot-a', 'workspace'), { recursive: true });
  await writeFile(path.join(root, 'sessions', 'bot-a', 'workspace', 'late.txt'), 'x');
  await assert.rejects(moveWorkspaces(root, new Set()), DataRootError);
});

test('new bots get their workspace under workspaces/ and deleting removes both owned folders only', async t => {
  const { base, own } = await sandbox(t);
  const store = own(new Store(path.join(base, 'data'), { cabinetRoot: path.join(base, 'cabinet') }));
  const { session } = store.create('codex');
  assert.equal(store.workspace(session.id), path.join(base, 'data', 'workspaces', session.id));
  assert.ok(existsSync(store.workspace(session.id)));
  assert.deepEqual(store.ownedDirectories(session.id).map(([, folder]) => path.relative(store.root, folder)), [path.join('sessions', session.id), path.join('workspaces', session.id)]);
  assert.equal(store.cabinetRoot, path.join(base, 'cabinet'));
});

test('the darwin probe maps security exit 0 to a match, 44 to a mismatch and anything else to an error that aborts the migration', async t => {
  const runner = (code: number | null) => async () => ({ code, value: '' });
  assert.equal(await platformProbe('darwin', undefined, runner(0))('svc'), true);
  assert.equal(await platformProbe('darwin', undefined, runner(44))('svc'), false);
  await assert.rejects(platformProbe('darwin', undefined, runner(36))('svc'), /exit 36/);
  await assert.rejects(platformProbe('darwin', undefined, runner(null))('svc'), /exit null/);

  const { legacy, target } = await sandbox(t);
  await legacyFolder(legacy);
  await assert.rejects(migrateDataRoot({ legacy, target, probe: platformProbe('darwin', undefined, runner(44)), log: quiet }), /자격 증명.*저장소에 항목이 없습니다/);
  assert.equal(existsSync(target), false);
  await assert.rejects(migrateDataRoot({ legacy, target, probe: platformProbe('darwin', undefined, runner(36)), log: quiet }), /조회 실패 \(exit 36\)/);
  assert.equal(existsSync(target), false);
  assert.ok(existsSync(path.join(legacy, 'sessions.sqlite')));
});

test('the Windows probe matches when the credential list holds items under the service and none otherwise', async () => {
  const listed: string[] = [];
  const credentials = (items: string[]) => () => ({
    read: () => undefined, write: () => {}, remove: () => false,
    list: (prefix: string) => { listed.push(prefix); return items; },
  });
  assert.equal(await platformProbe('win32', credentials(['svc/a']))('svc'), true);
  assert.equal(await platformProbe('win32', credentials([]))('svc'), false);
  assert.deepEqual(listed, ['svc/', 'svc/']);
});
