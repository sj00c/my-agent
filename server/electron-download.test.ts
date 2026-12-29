import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { zipSync } from 'fflate';

const require = createRequire(import.meta.url);

test('Windows packager bounds stalled transfers, rejects bad ZIPs and reuses a verified ZIP offline', { timeout: 30_000 }, async t => {
  const { packageWithElectron } = await import(new URL('../desktop/electron-download.mjs', import.meta.url).href);
  const dir = await mkdtemp(path.join(tmpdir(), 'mybot-electron-'));
  const oldCache = process.env.electron_config_cache;
  process.env.electron_config_cache = path.join(dir, 'cache');
  const version = require('electron/package.json').version;
  const file = `electron-v${version}-win32-x64.zip`;
  const hashes = require('electron/checksums.json');
  const original = hashes[file];
  const zip = Buffer.from(zipSync({ 'test.txt': Buffer.from('fixture') }));
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    if (requests === 1) { res.write('partial'); return; }
    if (requests === 2) return; // No headers.
    if (requests === 4 || requests === 5) {
      let offset = 0;
      const timer = setInterval(() => {
        res.write(zip.subarray(offset, offset + 12));
        offset += 12;
        if (offset >= zip.length) res.end();
      }, 150);
      res.once('close', () => clearInterval(timer));
      return;
    }
    res.end(zip);
  });
  t.after(async () => {
    server.close(); server.closeAllConnections();
    hashes[file] = original;
    if (oldCache === undefined) delete process.env.electron_config_cache;
    else process.env.electron_config_cache = oldCache;
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    assert.equal(path.basename(url), file);
    return fetch(`http://127.0.0.1:${address.port}/`, init);
  });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  const options = { dir, platform: 'win32', arch: 'x64', electronVersion: version, quiet: true, tmpdir: dir, out: path.join(dir, 'out'),
    afterExtract: [async () => { throw new Error('fixture extracted'); }] };
  await assert.rejects(packageWithElectron(options, 1000), /Electron download stalled/);
  await assert.rejects(packageWithElectron(options, 5000, 1000), /Electron download exceeded/);
  await assert.rejects(packageWithElectron(options), /checksum|SHA256/i);
  hashes[file] = createHash('sha256').update(zip).digest('hex');
  await assert.rejects(packageWithElectron(options, 900, 1100), /Electron download exceeded/);
  await assert.rejects(packageWithElectron(options, 900, 5000), /fixture extracted/);
  await assert.rejects(packageWithElectron(options), /fixture extracted/);
  assert.equal(requests, 5);
  const cached = (await readdir(process.env.electron_config_cache, { recursive: true })).find(entry => path.basename(entry) === file);
  assert.ok(cached);
  await writeFile(path.join(process.env.electron_config_cache, cached), 'corrupted');
  await assert.rejects(packageWithElectron(options), /fixture extracted/);
  assert.equal(requests, 6);
});
