import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext } from './feature-context.js';
import { installSkillFiles } from './skill-files.js';
import type { Skill } from '../shared/automation.js';

async function fixture(t: { after(callback: () => Promise<void> | void): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-skill-files-'));
  const store = new Store(root), app = express();
  app.use(express.json());
  const skills: Skill[] = [{
    id: 'local-id', name: 'local', instructions: 'Read notices.', requirements: '', approvalBoundaries: '',
    enabled: true, sessionIds: null, steps: [], createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), owner: null,
  }];
  const context = { app, store, changed() {} } as unknown as FeatureContext;
  installSkillFiles(context, { list: () => skills, isBuiltin: () => false, save: () => { throw new Error('unexpected skill import'); } });
  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown) => {
    const response = await fetch(base + url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { root, call };
}

test('export refuses to replace an untracked file or a symlink target', async t => {
  const f = await fixture(t);
  const directory = path.join(f.root, 'personal'), folder = path.join(directory, 'local');
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, 'SKILL.md');
  const original = 'user-owned file';
  await writeFile(file, original);
  assert.equal((await f.call('PUT', '/api/skill-files', { directory })).status, 200);
  assert.equal((await f.call('POST', '/api/skill-files/export', {})).status, 409);
  assert.equal(await readFile(file, 'utf8'), original);

  const outside = path.join(f.root, 'outside.txt');
  await writeFile(outside, 'password=hunter2');
  await rm(file);
  await symlink(outside, file, 'file');
  const response = await f.call('POST', '/api/skill-files/export', {});
  assert.equal(response.status, 400);
  assert.equal(await readFile(outside, 'utf8'), 'password=hunter2');
  assert.doesNotMatch(JSON.stringify(response.body), /hunter2/);
});

test('scan rejects symlinked skill files and directories without exposing their contents', async t => {
  const f = await fixture(t);
  const source = path.join(f.root, 'external'), outside = path.join(f.root, 'secret.txt');
  await mkdir(source);
  await writeFile(outside, 'password=hunter2');
  await mkdir(path.join(source, 'linked-file'));
  await symlink(outside, path.join(source, 'linked-file', 'SKILL.md'), 'file');
  const safeFolder = path.join(f.root, 'safe-folder');
  await mkdir(safeFolder);
  await symlink(safeFolder, path.join(source, 'linked-directory'), process.platform === 'win32' ? 'junction' : 'dir');
  const directoryAlias = path.join(f.root, 'directory-alias');
  await symlink(source, directoryAlias, process.platform === 'win32' ? 'junction' : 'dir');

  const scan = await f.call('POST', '/api/skill-files/scan', { directory: source });
  assert.equal(scan.status, 200);
  assert.deepEqual(scan.body.items, []);
  assert.equal((scan.body.errors as string[]).length, 2);
  assert.doesNotMatch(JSON.stringify(scan.body), /hunter2/);
  assert.equal((await f.call('PUT', '/api/skill-files', { directory: directoryAlias })).status, 400);
});
