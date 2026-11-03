import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listFiles, resolveWorkspaceFile, uploadFile, FileAccessError } from './files.js';

test('downloads cannot traverse into sibling state or follow symlinks', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'agent-desk-files-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'workspace');
  const state = path.join(base, 'state');
  await mkdir(workspace); await mkdir(state);
  await writeFile(path.join(state, 'private'), 'not-a-real-secret');
  await symlink(path.join(state, 'private'), path.join(workspace, 'linked-file'));
  await symlink(state, path.join(workspace, 'linked-dir'));
  for (const relative of ['../state/private', 'linked-file', 'linked-dir/private', '/etc/passwd', 'nested/../../state/private', 'a\\b']) {
    await assert.rejects(resolveWorkspaceFile(workspace, relative), FileAccessError);
  }
  assert.deepEqual(await listFiles(workspace), []);
});

test('uploads do not overwrite output or write through a symlink', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-desk-upload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await uploadFile(root, 'report.txt', Buffer.from('first report'));
  await assert.rejects(uploadFile(root, 'report.txt', Buffer.from('replacement')), { code: 'EEXIST' });
  await symlink(path.join(root, 'report.txt'), path.join(root, 'alias.txt'));
  await assert.rejects(uploadFile(root, 'alias.txt', Buffer.from('replacement')));
  await assert.rejects(uploadFile(root, '../escape.txt', Buffer.from('escape')), FileAccessError);
  const report = await resolveWorkspaceFile(root, 'report.txt');
  assert.equal(await readFile(report, 'utf8'), 'first report');
  assert.deepEqual((await listFiles(root)).map(file => ({ path: file.path, size: file.size })), [{ path: 'report.txt', size: 12 }]);
});
