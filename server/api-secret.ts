import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Request, RequestHandler } from 'express';

export const API_COOKIE = 'mybot_api';
/** `GET` with `?key=<secret>` sets the cookie for a browser the launcher knows the secret of (dev, `npm start`). */
export const LOGIN_PATH = '/api/session/login';
/** `GET ?nonce=<hex>` answers HMAC-SHA256(secret, nonce): proof, before the secret is ever sent, that this server holds it. */
export const PROOF_PATH = '/api/session/proof';

const secretFile = (root: string) => path.join(root, 'api-secret');
const SECRET = /^[0-9a-f]{64}$/;

/**
 * The credential every /api request carries. It lives in the data folder (mode 0600), so only processes of the folder's
 * owner can read it; the desktop reads the same file. An existing file is reused so a restarted server keeps the cookies
 * of open windows and the desktop can adopt a running server.
 */
export async function loadApiSecret(root: string): Promise<string> {
  const existing = (await readFile(secretFile(root), 'utf8').catch(() => '')).trim();
  if (SECRET.test(existing)) { await chmod(secretFile(root), 0o600).catch(() => undefined); return existing; }
  const created = randomBytes(32).toString('hex');
  await writeFile(secretFile(root), `${created}\n`, { mode: 0o600 });
  return created;
}

export function proofFor(secret: string, nonce: string): string {
  return createHmac('sha256', secret).update(nonce).digest('hex');
}

export function equalSecret(expected: string, given: unknown): boolean {
  if (typeof given !== 'string') return false;
  const a = createHmac('sha256', 'mybot-compare').update(expected).digest();
  const b = createHmac('sha256', 'mybot-compare').update(given).digest();
  return timingSafeEqual(a, b);
}

function cookieValue(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

/**
 * Routes an outside party calls without the cookie: the two OAuth redirects (the provider sends the user's browser back,
 * which holds no cookie when sign-in ran in the system browser; each validates its own one-time `state`), the routine
 * webhook (its own bearer token), and the login/proof routes that establish the credential.
 */
const exempt: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: 'GET', path: /^\/api\/connectors\/oauth\/callback$/ },
  { method: 'GET', path: /^\/api\/google\/oauth\/callback$/ },
  { method: 'POST', path: /^\/api\/routines\/[a-zA-Z0-9_-]+\/webhook$/ },
  { method: 'GET', path: new RegExp(`^${LOGIN_PATH}$`) },
  { method: 'GET', path: new RegExp(`^${PROOF_PATH}$`) },
];

/** Rejects every /api request that lacks the secret cookie, except the exemptions above. */
export function requireApiSecret(secret: string): RequestHandler {
  return (req, res, next) => {
    if (!req.path.startsWith('/api/') || exempt.some(rule => rule.method === req.method && rule.path.test(req.path))) { next(); return; }
    if (!equalSecret(secret, cookieValue(req, API_COOKIE))) { res.status(401).json({ error: '인증이 필요합니다. 서버를 시작한 터미널에 출력된 로그인 주소로 다시 여세요.' }); return; }
    next();
  };
}

/** The login (sets the cookie) and proof handlers; both are exempt from requireApiSecret. */
export function apiSessionRoutes(secret: string): { login: RequestHandler; proof: RequestHandler } {
  return {
    login: (req, res) => {
      if (!equalSecret(secret, req.query.key)) { res.status(401).json({ error: '로그인 키가 올바르지 않습니다.' }); return; }
      res.setHeader('Set-Cookie', `${API_COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Strict`);
      res.redirect(303, '/');
    },
    proof: (req, res) => {
      const nonce = req.query.nonce;
      if (typeof nonce !== 'string' || !/^[0-9a-f]{16,128}$/.test(nonce)) { res.status(400).json({ error: 'nonce가 필요합니다.' }); return; }
      res.json({ proof: proofFor(secret, nonce) });
    },
  };
}
