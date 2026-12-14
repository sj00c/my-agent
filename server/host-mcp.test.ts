import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loginShellPath } from './host-mcp.js';

test('a failed login-shell PATH read is not cached, a successful one is', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-login-shell-'));
  const counter = path.join(root, 'runs'), shell = path.join(root, 'shell.sh'), saved = process.env.SHELL, warn = console.warn;
  console.warn = () => {};
  t.after(async () => { console.warn = warn; if (saved === undefined) delete process.env.SHELL; else process.env.SHELL = saved; await rm(root, { recursive: true, force: true }); });
  const runs = async () => (await readFile(counter, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  process.env.SHELL = shell;
  await writeFile(shell, `#!/bin/sh\necho run >> '${counter}'\nexit 1\n`);
  await chmod(shell, 0o755);
  const fallback = await loginShellPath();
  assert.ok(fallback.split(':').includes('/usr/bin'));
  assert.equal(await runs(), 1);
  assert.equal(await loginShellPath(), fallback);
  assert.equal(await runs(), 2, 'the failure was not remembered');
  await writeFile(shell, `#!/bin/sh\necho run >> '${counter}'\nprintf '__MY_BOT_LOGIN_PATH__%s__MY_BOT_LOGIN_PATH__' '/synthetic/login/bin:relative:/usr/bin'\n`);
  const found = await loginShellPath();
  assert.equal(found.split(':')[0], '/synthetic/login/bin');
  assert.ok(!found.split(':').includes('relative'));
  assert.equal(await runs(), 3);
  assert.equal(await loginShellPath(), found);
  assert.equal(await runs(), 3, 'a successful read is kept');
});
