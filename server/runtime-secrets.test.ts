import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startContainer } from './runtime.js';
import type { Session } from '../shared/types.js';

test('the Claude OAuth token reaches the runner on stdin, never in docker arguments or environment', { skip: process.platform === 'win32' && 'the fake docker is a /bin/sh script, which Windows cannot run as a program' }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'runtime-secret-'));
  const savedPath = process.env.PATH;
  try {
    await writeFile(path.join(root, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${root}/args"\nenv > "${root}/env"\nhead -n 1 > "${root}/stdin"\necho '{"type":"done"}'\n`);
    await chmod(path.join(root, 'docker'), 0o755);
    process.env.PATH = `${root}:${savedPath}`;
    const token = 'sk-ant-oat01-SECRETSECRETSECRET';
    const now = new Date().toISOString();
    const session: Session = { id: 's1', title: 't', provider: 'claude', status: 'running', createdAt: now, updatedAt: now };
    const running = startContainer(session, 't1', root, root, { provider: 'claude', prompt: 'hi', reviewOnly: true },
      { provider: 'claude', token, secrets: [token], dispose: async () => {} }, () => {}, {});
    assert.equal((await running.completion).success, true);
    const args = await readFile(path.join(root, 'args'), 'utf8');
    assert.ok(!args.includes(token) && !args.includes('CLAUDE_CODE_OAUTH_TOKEN'), 'docker arguments carry no token and no --env for it');
    assert.ok(!(await readFile(path.join(root, 'env'), 'utf8')).includes(token), 'the docker CLI environment carries no token');
    assert.equal(JSON.parse(await readFile(path.join(root, 'stdin'), 'utf8')).oauthToken, token);
  } finally {
    process.env.PATH = savedPath;
    await rm(root, { recursive: true, force: true });
  }
});
