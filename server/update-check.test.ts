import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { checkChannel } from './update-check.js';

test('a blocked update process cannot stall HTTP or prevent the next check', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mybot-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = createServer((_req, res) => res.end('ready'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const script = path.join(root, 'stalled.cjs');
  await writeFile(script, `
    require('node:fs').writeFileSync(__dirname + '/pid', String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
  `);
  const deadline = AbortSignal.timeout(4000);
  const timedOut = assert.rejects(checkChannel(root, true, deadline, pathToFileURL(script)), { name: 'TimeoutError' });
  let pid: number | undefined;
  while (!pid && !deadline.aborted) {
    await delay(25);
    pid = Number(await readFile(path.join(root, 'pid'), 'utf8').catch(() => ''));
  }
  assert.ok(pid);
  const response = await fetch(`http://127.0.0.1:${address.port}`, { signal: deadline });
  assert.equal(await response.text(), 'ready');
  await timedOut;
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { break; }
    await delay(20);
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(await checkChannel(root, false, AbortSignal.timeout(15000)), null);
});

test('a checker that exits without a result is not treated as a non-git checkout', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mybot-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = path.join(root, 'exit.cjs');
  await writeFile(script, 'process.exit(7)');
  await assert.rejects(checkChannel(root, true, AbortSignal.timeout(10000), pathToFileURL(script)), /응답 없이 종료됨 \(7\)/);
});
