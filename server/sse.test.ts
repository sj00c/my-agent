import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import type { Response } from 'express';
import { sseOpen, sseWrite } from './sse.js';

test('a subscriber ended for backpressure is skipped instead of crashing the server with write after end', async t => {
  let held: Response | undefined;
  const server = http.createServer((_req, res) => {
    held = res as unknown as Response;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.flushHeaders();
    sseOpen(held);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const request = http.get(`http://127.0.0.1:${port}/`);
  const response = await once(request, 'response');
  t.after(() => request.destroy());
  // Never read: the socket fills, write() reports backpressure and sseWrite ends the response.
  (response[0] as http.IncomingMessage).pause();
  const frame = `data: ${'x'.repeat(64 * 1024)}\n\n`;
  for (let i = 0; i < 200 && !held!.writableEnded; i++) sseWrite(held!, frame);
  assert.equal(held!.writableEnded, true, 'backpressure ends the slow client');
  const errors: unknown[] = [];
  held!.on('error', error => errors.push(error));
  // The ended response is still in its listener set until the client closes; later broadcasts must skip it.
  sseWrite(held!, 'data: later\n\n');
  sseWrite(held!, ': heartbeat\n\n');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(errors, []);
});

test('writing after end on an unguarded response is what crashed the server', async t => {
  const server = http.createServer((_req, res) => {
    res.end();
    res.once('error', error => { (server as unknown as { seen: unknown }).seen = error; });
    res.write('data: late\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  await new Promise<void>(resolve => http.get(`http://127.0.0.1:${port}/`, res => { res.resume(); res.on('end', () => resolve()); }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(((server as unknown as { seen?: { code?: string } }).seen)?.code, 'ERR_STREAM_WRITE_AFTER_END');
});
