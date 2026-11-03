// Exercises the path-checked workspace backend that Windows uses (no openat) on this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, readSync } from 'node:fs';
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// files.ts selects its backend at load time, so the env must be set before a (necessarily dynamic) import.
process.env.MYBOT_WORKSPACE_FS = 'path';
const { copyWorkspaceFileAtomic, editWorkspaceText, FileAccessError, isUnsafeWindowsName, listFiles, openWorkspaceFileSync, readWorkspaceFile, resolveWorkspaceFile, uploadFile } = await import('./files.js');

test('Windows-unsafe names are recognised', () => {
  for (const name of ['CON', 'nul.txt', 'Com1.log', 'LPT9', 'aux .txt', 'a:stream', 'report.txt:secret', 'what?', 'trailing.', 'trailing ', 'pipe|name']) assert.equal(isUnsafeWindowsName(name), true, name);
  for (const name of ['report.txt', '.env', 'console.log', 'contest', '보고서.hwpx', 'com10', 'a.b.c']) assert.equal(isUnsafeWindowsName(name), false, name);
});

test('path backend rejects traversal, symlinked ancestors, links and Windows aliases', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'agent-desk-paths-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'workspace');
  const state = path.join(base, 'state');
  await mkdir(path.join(workspace, 'nested'), { recursive: true }); await mkdir(state);
  await writeFile(path.join(state, 'private'), 'not-a-real-secret');
  await writeFile(path.join(workspace, 'nested', 'ok.txt'), 'hello');
  await symlink(path.join(state, 'private'), path.join(workspace, 'linked-file'));
  await symlink(state, path.join(workspace, 'linked-dir'));
  await link(path.join(state, 'private'), path.join(workspace, 'hardlink'));
  for (const relative of ['../state/private', 'linked-file', 'linked-dir/private', '/etc/passwd', 'nested/../../state/private', 'a\\b', 'hardlink', 'nested/ok.txt:stream', 'NUL', 'nested/ok.txt.']) {
    await assert.rejects(resolveWorkspaceFile(workspace, relative), FileAccessError, relative);
  }
  assert.throws(() => readWorkspaceFile(workspace, 'nested/ok.txt', 4), FileAccessError);
  assert.equal(readWorkspaceFile(workspace, 'nested/ok.txt').bytes.toString(), 'hello');
  const fd = openWorkspaceFileSync(workspace, 'nested/ok.txt');
  try { const bytes = Buffer.alloc(5); assert.equal(readSync(fd, bytes, 0, 5, 0), 5); assert.equal(bytes.toString(), 'hello'); }
  finally { closeSync(fd); }
  assert.deepEqual((await listFiles(workspace)).map(file => file.path), ['nested/ok.txt']);
  // A linked workspace root is refused outright.
  await symlink(workspace, path.join(base, 'alias-root'));
  await assert.rejects(listFiles(path.join(base, 'alias-root')), FileAccessError);
  assert.throws(() => readWorkspaceFile(path.join(base, 'alias-root'), 'nested/ok.txt'), FileAccessError);
});

test('path backend uploads exclusively, edits by version and copies atomically', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-paths-io-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await uploadFile(root, 'report.txt', Buffer.from('first report'));
  await assert.rejects(uploadFile(root, 'report.txt', Buffer.from('replacement')), { code: 'EEXIST' });
  await symlink(path.join(root, 'report.txt'), path.join(root, 'alias.txt'));
  await assert.rejects(uploadFile(root, 'alias.txt', Buffer.from('replacement')));
  await assert.rejects(uploadFile(root, 'CON.txt', Buffer.from('device')), FileAccessError);
  assert.equal(await readFile(path.join(root, 'report.txt'), 'utf8'), 'first report');

  const first = readWorkspaceFile(root, 'report.txt');
  const edited = editWorkspaceText(root, 'report.txt', 'second report', first.version, () => {});
  assert.throws(() => editWorkspaceText(root, 'report.txt', 'stale', first.version, () => {}), { status: 412 });
  assert.equal(readWorkspaceFile(root, 'report.txt').version, edited.version);

  await mkdir(path.join(root, 'out', 'folder'), { recursive: true });
  await writeFile(path.join(root, 'out', 'kept.txt'), 'original contents');
  const copy = (target: string, overwrite: boolean) => copyWorkspaceFileAtomic(root, 'report.txt', root, `out/${target}`, { overwrite, maxBytes: 1024 });
  assert.throws(() => copy('kept.txt', false), { code: 'EEXIST' });
  assert.throws(() => copy('folder', true), FileAccessError);
  assert.throws(() => copyWorkspaceFileAtomic(root, 'report.txt', root, 'out/small.txt', { overwrite: false, maxBytes: 4 }), FileAccessError);
  assert.deepEqual((await readdir(path.join(root, 'out'))).sort(), ['folder', 'kept.txt']);
  assert.equal(copy('kept.txt', true), 13);
  assert.equal(copy('fresh.txt', false), 13);
  assert.equal(await readFile(path.join(root, 'out', 'kept.txt'), 'utf8'), 'second report');
  assert.deepEqual((await readdir(path.join(root, 'out'))).sort(), ['folder', 'fresh.txt', 'kept.txt']);
  assert.deepEqual((await listFiles(root)).map(file => file.path), ['out/fresh.txt', 'out/kept.txt', 'report.txt']);
});
