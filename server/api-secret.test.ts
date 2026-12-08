import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import express from 'express';
import { API_COOKIE, apiSessionRoutes, LOGIN_PATH, loadApiSecret, PROOF_PATH, proofFor, requireApiSecret } from './api-secret.js';

describe('api secret', () => {
  let directory: string;
  let secret: string;
  let server: Server;
  let base: string;
  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'api-secret-'));
    secret = await loadApiSecret(directory);
    const app = express();
    const routes = apiSessionRoutes(secret);
    app.use(requireApiSecret(secret));
    app.get(LOGIN_PATH, routes.login);
    app.get(PROOF_PATH, routes.proof);
    app.get('/api/approvals/global', (_req, res) => { res.json({ ok: true }); });
    app.put('/api/approvals/global', (_req, res) => { res.json({ ok: true }); });
    app.get('/api/connectors/oauth/callback', (_req, res) => { res.json({ callback: true }); });
    app.get('/api/google/oauth/callback', (_req, res) => { res.json({ callback: true }); });
    app.post('/api/routines/abc/webhook', (_req, res) => { res.json({ webhook: true }); });
    app.get('/index.html', (_req, res) => { res.send('page'); });
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  test('stores a 0600 secret and reuses it', async () => {
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(await loadApiSecret(directory), secret);
    if (process.platform !== 'win32') assert.equal((await stat(path.join(directory, 'api-secret'))).mode & 0o777, 0o600);
    const other = await mkdtemp(path.join(tmpdir(), 'api-secret-bad-'));
    try {
      await writeFile(path.join(other, 'api-secret'), 'short\n');
      assert.match(await loadApiSecret(other), /^[0-9a-f]{64}$/);
    } finally { await rm(other, { recursive: true, force: true }); }
  });

  test('refuses /api requests without or with a wrong secret', async () => {
    assert.equal((await fetch(`${base}/api/approvals/global`)).status, 401);
    assert.equal((await fetch(`${base}/api/approvals/global`, { method: 'PUT' })).status, 401);
    assert.equal((await fetch(`${base}/api/approvals/global`, { headers: { Cookie: `${API_COOKIE}=${'0'.repeat(64)}` } })).status, 401);
    assert.equal((await fetch(`${base}/api/approvals/global`, { headers: { Cookie: `${API_COOKIE}=` } })).status, 401);
    assert.equal((await fetch(`${base}/api/approvals/global`, { headers: { Authorization: `Bearer ${secret}` } })).status, 401);
  });

  test('accepts the secret cookie among other cookies', async () => {
    const response = await fetch(`${base}/api/approvals/global`, { method: 'PUT', headers: { Cookie: `a=b; ${API_COOKIE}=${secret}; c=d` } });
    assert.equal(response.status, 200);
  });

  test('leaves OAuth callbacks, the routine webhook and non-API pages reachable', async () => {
    assert.equal((await fetch(`${base}/api/connectors/oauth/callback`)).status, 200);
    assert.equal((await fetch(`${base}/api/google/oauth/callback`)).status, 200);
    assert.equal((await fetch(`${base}/api/routines/abc/webhook`, { method: 'POST' })).status, 200);
    assert.equal((await fetch(`${base}/index.html`)).status, 200);
    // The exemption is per method: a POST to a callback path is not exempt.
    assert.equal((await fetch(`${base}/api/connectors/oauth/callback`, { method: 'POST' })).status, 401);
  });

  test('login sets an HttpOnly SameSite=Strict cookie only for the right key', async () => {
    assert.equal((await fetch(`${base}${LOGIN_PATH}?key=${'1'.repeat(64)}`, { redirect: 'manual' })).status, 401);
    assert.equal((await fetch(`${base}${LOGIN_PATH}`, { redirect: 'manual' })).status, 401);
    const response = await fetch(`${base}${LOGIN_PATH}?key=${secret}`, { redirect: 'manual' });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('set-cookie'), `${API_COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Strict`);
  });

  test('proof answers an HMAC of the nonce without revealing the secret', async () => {
    const nonce = 'ab'.repeat(16);
    const response = await fetch(`${base}${PROOF_PATH}?nonce=${nonce}`);
    assert.equal(response.status, 200);
    const body = await response.json() as { proof: string };
    assert.equal(body.proof, proofFor(secret, nonce));
    assert.notEqual(body.proof, proofFor('0'.repeat(64), nonce));
    assert.equal((await fetch(`${base}${PROOF_PATH}?nonce=zz`)).status, 400);
  });
});
