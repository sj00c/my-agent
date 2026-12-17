import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { zipSync } from 'fflate';
import { FeatureError } from './feature-context.js';
import { Store } from './store.js';
import { fileLegacy, takeMigrationNote } from './storage-migration.js';
import { taskRegistry } from './tasks.js';

const HWP = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(504)]);

async function fixture(t: TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), 'mybot-phase-b-'));
  const store = new Store(path.join(base, 'data'), { cabinetRoot: path.join(base, 'cabinet') });
  // One hook closes the store before the folder goes (hooks run in registration order; Windows cannot delete an open database).
  t.after(async () => { store.close(); await rm(base, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, '두레이').session;
  const ws = store.workspace(bot.id);
  await mkdir(path.join(ws, 'forms', 'sub'), { recursive: true });
  await mkdir(path.join(ws, 'reports'), { recursive: true });
  await writeFile(path.join(ws, 'forms', 'RFP_완성본.hwp'), HWP);
  await writeFile(path.join(ws, 'forms', 'sub', 'note.txt'), 'n');
  await writeFile(path.join(ws, 'reports', 'r.hwpx'), 'PK-ish');
  await writeFile(path.join(ws, 'mail-4458-RFP 서식.hwp'), Buffer.concat([HWP, Buffer.from('mail')]));
  await writeFile(path.join(ws, 'keep.md'), 'k');
  // An orphan workspace (bot deleted from the DB).
  await mkdir(path.join(store.root, 'workspaces', 'deadbeef-0000', 'reports'), { recursive: true });
  await writeFile(path.join(store.root, 'workspaces', 'deadbeef-0000', 'reports', 'old.txt'), 'o');
  return { base, store, bot, ws };
}

test('phase B files forms/reports as legacy and mail attachments as received, non-destructively', async t => {
  const { store, bot, ws } = await fixture(t);
  const report = await fileLegacy(store);
  assert.deepEqual(report.failed, []);
  assert.equal(report.filed.length, 5);
  const registry = taskRegistry(store);
  const legacy = registry.taskByKey(bot.id, `legacy:${bot.id}`)!;
  assert.equal(legacy.folder, path.join('이전 작업', '두레이'));
  const cab = (relative: string) => path.join(store.cabinetRoot, legacy.folder, relative);
  assert.deepEqual(await readFile(cab(path.join('forms', 'RFP_완성본.hwp'))), HWP);
  assert.ok(existsSync(cab(path.join('forms', 'sub', 'note.txt'))));
  assert.ok(existsSync(cab(path.join('받은 파일', 'mail-4458-RFP 서식.hwp'))));
  assert.equal(existsSync(path.join(ws, 'forms')), false, 'emptied deliverable folders are removed');
  assert.equal(existsSync(path.join(ws, 'mail-4458-RFP 서식.hwp')), false);
  assert.ok(existsSync(path.join(ws, 'in', '이전', 'mail-4458-RFP 서식.hwp')));
  assert.equal(await readFile(path.join(ws, 'keep.md'), 'utf8'), 'k');
  assert.ok(existsSync(path.join(store.cabinetRoot, '이전 작업', '삭제된 봇 deadbeef', 'reports', 'old.txt')));
  assert.ok(existsSync(path.join(store.cabinetRoot, '이전 작업', '이동 기록.md')));

  // Legacy Korean documents are filed but neither sendable nor a fill source until 수정본 등록 (CR2-01).
  const forbidden = (error: unknown) => error instanceof FeatureError && error.status === 403;
  assert.throws(() => registry.assertSendable(bot.id, 'RFP_완성본.hwp', HWP), forbidden);
  assert.throws(() => registry.assertKoreanSource(bot.id, 'RFP_완성본.hwp', HWP), forbidden);
  const row = registry.detail(legacy.id)!.files.find(file => file.name === 'RFP_완성본.hwp')!;
  assert.equal(row.role, 'legacy');
  await assert.rejects(registry.resolveOutgoing(bot.id, `deliverable:${row.id}`, 1e6), (error: unknown) => error instanceof FeatureError && error.status === 404);
  const confirmed = await registry.reregister(row.id);
  assert.match(confirmed.path!, /^output[\\/]\d{4}-\d{2}-\d{2}[\\/]RFP_완성본\.hwp$/, 'a confirmed legacy file becomes a result in output/<day>/');
  assert.equal(registry.file(row.id)!.role, 'legacy', 'the legacy row stays');
  assert.match(registry.assertSendable(bot.id, 'x.hwp', HWP), /등록된 결과물/);
  // The received mail attachment is sendable from its new workspace path.
  assert.match(registry.assertSendable(bot.id, 'in/이전/mail-4458-RFP 서식.hwp', Buffer.concat([HWP, Buffer.from('mail')])), /받은 원본/);

  assert.match(takeMigrationNote(store, bot.id)!, /in\/이전\/mail-4458/);
  assert.equal(takeMigrationNote(store, bot.id), undefined, 'the note is delivered once');
  assert.equal((await fileLegacy(store)).skipped, true, 'gated by user_version 3');
});

test('phase B dry run writes only the report; a failed file keeps its source and the gate', { skip: process.platform === 'win32' && 'POSIX file permissions' }, async t => {
  const { store, ws } = await fixture(t);
  const dry = await fileLegacy(store, { dryRun: true });
  assert.equal(dry.filed.length, 5);
  assert.ok(existsSync(path.join(ws, 'forms', 'RFP_완성본.hwp')));
  assert.equal(existsSync(path.join(store.cabinetRoot, '이전 작업')), false);

  await chmod(path.join(ws, 'reports', 'r.hwpx'), 0o000);
  t.after(() => chmod(path.join(ws, 'reports', 'r.hwpx'), 0o644).catch(() => undefined));
  const partial = await fileLegacy(store);
  assert.equal(partial.failed.length, 1);
  assert.ok(existsSync(path.join(ws, 'reports', 'r.hwpx')), 'the failed source is kept');
  await chmod(path.join(ws, 'reports', 'r.hwpx'), 0o644);
  const retry = await fileLegacy(store);
  assert.deepEqual(retry.failed, []);
  assert.equal(retry.filed.length, 1, 'only the failed file is retried');
});

const mailName = 'mail-4458-RFP 서식.hwp';
const gate = (store: Store) => Number((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
const received = (store: Store) => Number((store.db.prepare("SELECT count(*) AS n FROM cabinet_files WHERE role = 'received'").get() as { n: number }).n);

test('a mail attachment that cannot be filed stays at the top level, holds the gate and is filed on retry', { skip: process.platform === 'win32' && 'POSIX file permissions' }, async t => {
  const { store, bot, ws } = await fixture(t);
  await rm(path.join(ws, 'forms'), { recursive: true });
  await rm(path.join(ws, 'reports'), { recursive: true });
  await rm(path.join(store.root, 'workspaces', 'deadbeef-0000'), { recursive: true });
  const locked = path.join(store.cabinetRoot, '이전 작업');
  await mkdir(locked, { recursive: true });
  await chmod(locked, 0o500);
  t.after(() => chmod(locked, 0o755).catch(() => undefined));
  const failed = await fileLegacy(store);
  assert.equal(failed.failed.length, 1);
  assert.equal(failed.filed.length, 0);
  assert.ok(existsSync(path.join(ws, mailName)), 'the source stays at the top level');
  assert.equal(existsSync(path.join(ws, 'in', '이전', mailName)), false);
  assert.equal(received(store), 0, 'no registry row is left behind');
  assert.ok(gate(store) < 3, 'the gate is held');

  await chmod(locked, 0o755);
  const retry = await fileLegacy(store);
  assert.deepEqual(retry.failed, []);
  assert.equal(retry.filed.length, 1);
  assert.equal(existsSync(path.join(ws, mailName)), false);
  assert.ok(existsSync(path.join(ws, 'in', '이전', mailName)));
  assert.equal(received(store), 1);
  assert.equal(gate(store), 3);
  assert.ok(taskRegistry(store).taskByKey(bot.id, `legacy:${bot.id}`));
});

test('a rename that fails after the cabinet copy rolls the registry row and the copy back', { skip: process.platform === 'win32' && 'POSIX file permissions' }, async t => {
  const { store, ws } = await fixture(t);
  await rm(path.join(ws, 'forms'), { recursive: true });
  await rm(path.join(ws, 'reports'), { recursive: true });
  await rm(path.join(store.root, 'workspaces', 'deadbeef-0000'), { recursive: true });
  // A read-only `in/이전` makes the rename fail after the cabinet copy was filed.
  await mkdir(path.join(ws, 'in', '이전'), { recursive: true });
  await chmod(path.join(ws, 'in', '이전'), 0o500);
  t.after(() => chmod(path.join(ws, 'in', '이전'), 0o755).catch(() => undefined));
  const failed = await fileLegacy(store);
  assert.equal(failed.failed.length, 1);
  assert.ok(existsSync(path.join(ws, mailName)));
  assert.equal(received(store), 0);
  assert.ok(gate(store) < 3);
  const copies = await readdir(path.join(store.cabinetRoot, '이전 작업', '두레이', '받은 파일')).catch(() => []);
  assert.deepEqual(copies, [], 'the cabinet copy is removed');
});

test('a mailed archive whose rename fails leaves no extracted entry behind (rows, cabinet copies, in/ copies)', { skip: process.platform === 'win32' && 'POSIX file permissions' }, async t => {
  const { store, ws, bot } = await fixture(t);
  await rm(path.join(ws, 'forms'), { recursive: true });
  await rm(path.join(ws, 'reports'), { recursive: true });
  await rm(path.join(ws, mailName));
  await rm(path.join(store.root, 'workspaces', 'deadbeef-0000'), { recursive: true });
  const zipName = 'mail-4459-자료.zip';
  await writeFile(path.join(ws, zipName), Buffer.from(zipSync({ 'sub/a.txt': Buffer.from('A'), 'b.txt': Buffer.from('B') })));
  await mkdir(path.join(ws, 'in', '이전'), { recursive: true });
  await chmod(path.join(ws, 'in', '이전'), 0o500);
  t.after(() => chmod(path.join(ws, 'in', '이전'), 0o755).catch(() => undefined));
  const failed = await fileLegacy(store);
  assert.equal(failed.failed.length, 1);
  assert.ok(existsSync(path.join(ws, zipName)));
  assert.equal(received(store), 0, 'no archive or entry row survives');
  const filedRoot = path.join(store.cabinetRoot, '이전 작업', '두레이', '받은 파일');
  assert.deepEqual(await readdir(filedRoot).catch(() => []), [], 'no cabinet copy or entry folder survives');
  const legacy = taskRegistry(store).taskByKey(bot.id, `legacy:${bot.id}`)!;
  assert.equal(existsSync(path.join(ws, 'in', path.basename(legacy.folder))), false, 'no in/ entry copy survives');

  await chmod(path.join(ws, 'in', '이전'), 0o755);
  const retried = await fileLegacy(store);
  assert.deepEqual(retried.failed, []);
  assert.equal(received(store), 3, 'the retry files the archive and both entries once');
});

test('a symlinked in/ folder is refused and the source stays', async t => {
  const { store, ws, base } = await fixture(t);
  const outside = path.join(base, 'outside');
  await mkdir(outside);
  await symlink(outside, path.join(ws, 'in'));
  const report = await fileLegacy(store);
  assert.ok(report.failed.some(item => item.from === mailName && /실제 폴더가 아닙니다/.test(item.error)));
  assert.ok(existsSync(path.join(ws, mailName)));
  assert.deepEqual(await readdir(outside), [], 'nothing was moved through the link');
  assert.ok(gate(store) < 3);
});

test('an unreadable deliverable folder is reported as failed and holds the gate instead of reading as empty', { skip: process.platform === 'win32' && 'POSIX file permissions' }, async t => {
  const { store, ws } = await fixture(t);
  const forms = path.join(ws, 'forms');
  await chmod(forms, 0o000);
  // Restored before the fixture's cleanup runs (hooks run in registration order), so the temp tree can be removed.
  try {
    const report = await fileLegacy(store);
    assert.ok(report.failed.length > 0);
    assert.ok(report.failed.some(item => item.from === ws));
    assert.ok(gate(store) < 3);
  } finally { await chmod(forms, 0o755); }
});

test('progress is reported once per candidate with the overall total', async t => {
  const { store } = await fixture(t);
  const seen: [number, number][] = [];
  await fileLegacy(store, { dryRun: true, onProgress: (done, total) => seen.push([done, total]) });
  assert.deepEqual(seen, [1, 2, 3, 4, 5].map(done => [done, 5]));
});
