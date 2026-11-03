import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fetchPublicImage, isPublicAddress } from './chat-images.js';

test('the image proxy refuses loopback, private and link-local targets, including by hostname', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.10', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) assert.equal(isPublicAddress(address), false, address);
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address);

  // A real local image server must stay unreachable whether addressed by IP or by a name resolving to loopback.
  let hits = 0;
  const server = createServer((_req, res) => { hits++; res.writeHead(200, { 'Content-Type': 'image/png' }); res.end('png'); });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const { port } = server.address() as { port: number };
  try {
    await assert.rejects(fetchPublicImage(`http://127.0.0.1:${port}/a.png`), /not public/);
    await assert.rejects(fetchPublicImage(`http://localhost:${port}/a.png`));
    await assert.rejects(fetchPublicImage('file:///etc/passwd'), /http/);
    assert.equal(hits, 0);
  } finally { server.close(); }
});
