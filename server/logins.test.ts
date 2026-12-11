import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import puppeteer, { type Browser } from 'puppeteer-core';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type ReviewResult } from './feature-context.js';
import { fillLoginPage, hasSavedLogin, installWebLogins, type LoginFillRequest } from './logins.js';
import { secretsInPage } from './computer-fill.js';
import { createToolBridge, type BridgeRun } from './tool-bridge.js';
import type { SecretStorage } from './secrets.js';

const USERNAME = 'synthetic-kist-user';
const PASSWORD = 'Synthetic-Pa55word!';
const ORIGIN = 'https://nsso.kist.re.kr';

class MemoryVault implements SecretStorage {
  readonly values = new Map<string, unknown>();
  reads = 0;
  async get<T>(id: string): Promise<T | undefined> { this.reads++; return structuredClone(this.values.get(id)) as T | undefined; }
  async set(id: string, value: unknown): Promise<void> { this.values.set(id, structuredClone(value)); }
  async delete(id: string): Promise<void> { this.values.delete(id); }
}

async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { const closed = Promise.withResolvers<void>(); server.close(error => error ? closed.reject(error) : closed.resolve()); server.closeAllConnections(); return closed.promise; } };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-logins-'));
  const store = new Store(root), app = express(), vault = new MemoryVault();
  const fills: LoginFillRequest[] = [];
  const reviews: string[] = [];
  let decision: (input: Record<string, unknown>) => ReviewResult = () => ({ status: 'denied', input: {} });
  app.use(express.json());
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('Synthetic fixture does not run models.'); }, async approve() { return false; },
    async review(input) { reviews.push(JSON.stringify(input)); return decision(input.input); },
  };
  const bot = store.create('claude', undefined, 'Synthetic login bot').session;
  const other = store.create('claude', undefined, 'Other bot').session;
  const service = installWebLogins(context, {
    vault,
    async fill(_context, _sessionId, _signal, request) {
      fills.push(request);
      return { filled: ['username', 'password'], submitted: request.submit };
    },
  });
  const bridge = createToolBridge(context);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = await listen(app);
  t.after(async () => { await server.close(); await bridge.close(); await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const request = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(server.base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  };
  let calls = 0;
  const runs = new Map<string, BridgeRun>();
  const runFor = (sessionId: string) => {
    let run = runs.get(sessionId);
    if (!run) { run = bridge.openRun(sessionId, `turn-${sessionId}`, new AbortController().signal); runs.set(sessionId, run); }
    return run;
  };
  const call = async (tool: string, input: Record<string, unknown>, sessionId = bot.id) => {
    const run = runFor(sessionId);
    return JSON.stringify(await run.handle({ type: 'bridge-request', id: `call-${calls++}`, capability: run.capability, method: 'call', tool, input }));
  };
  const listed = async (sessionId: string) => {
    const run = runFor(sessionId);
    return (await run.handle({ type: 'bridge-request', id: `list-${calls++}`, capability: run.capability, method: 'list' }) as { tools: { name: string }[] }).tools.map(tool => tool.name);
  };
  const dump = () => JSON.stringify((store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
    .map(({ name }) => store.db.prepare(`SELECT * FROM "${name}"`).all()));
  return { store, context, bot, other, vault, fills, reviews, request, call, listed, dump, review(next: typeof decision) { decision = next; } };
}

test('login values stay in secure storage: never in API, tool results, approval previews, SQLite or logs', async t => {
  const logged: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) t.mock.method(console, level, (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  const f = await fixture(t);
  const created = await f.request('/api/web-logins', 'POST', { label: 'KIST 통합로그인', origins: ['https://nsso.kist.re.kr/login.do'], username: USERNAME, password: PASSWORD });
  assert.equal(created.status, 201, created.text);
  const login = JSON.parse(created.text).login;
  assert.deepEqual(login.origins, [ORIGIN], 'a pasted URL keeps only its https origin');
  assert.deepEqual(login.botIds, []);
  assert.equal(login.usernameHint, 'sy•••••');
  assert.deepEqual(f.vault.values.get(`login-${login.id}`), { username: USERNAME, password: PASSWORD });
  const listed = await f.request('/api/web-logins');
  f.review(input => ({ status: 'allowed', input }));
  const tool = await f.call('list_saved_logins', {});
  const filled = await f.call('login_fill', { loginId: login.id, login: 'KIST 통합로그인', targetOrigin: ORIGIN, submit: true });
  assert.deepEqual(JSON.parse(JSON.parse(filled).content[0].text), { filled: ['username', 'password'], submitted: true });
  assert.equal(f.fills.length, 1);
  assert.deepEqual(f.fills[0], { origin: ORIGIN, username: USERNAME, password: PASSWORD, submit: true });
  assert.ok(f.reviews.some(review => review.includes('login_fill') && review.includes('KIST 통합로그인') && review.includes(ORIGIN)), 'approval names the login and site');
  const updated = await f.request(`/api/web-logins/${login.id}`, 'PUT', { password: 'Another-Synthetic-Pass1' });
  assert.equal(updated.status, 200, updated.text);
  assert.deepEqual(f.vault.values.get(`login-${login.id}`), { username: USERNAME, password: 'Another-Synthetic-Pass1' });
  for (const output of [created.text, listed.text, tool, filled, updated.text, ...f.reviews, f.dump(), ...logged]) {
    assert.ok(!output.includes(USERNAME) && !output.includes(PASSWORD) && !output.includes('Another-Synthetic-Pass1'), `login value leaked: ${output.slice(0, 200)}`);
  }
  assert.match(tool, /KIST 통합로그인/);
  for (const bad of [{ origins: ['http://nsso.kist.re.kr'] }, { origins: [] }, { password: '' }, { username: 'a\nb' }]) {
    const response = await f.request('/api/web-logins', 'POST', { label: 'X', origins: [ORIGIN], username: 'u', password: 'p', ...bad });
    assert.equal(response.status, 400, JSON.stringify(bad));
  }
  assert.equal((await f.request(`/api/web-logins/${login.id}`, 'DELETE')).status, 200);
  assert.equal(f.vault.values.size, 0);
});

test('login fill needs approval, the exact label and an exact saved https origin', async t => {
  const f = await fixture(t);
  const login = JSON.parse((await f.request('/api/web-logins', 'POST', { label: 'KIST', origins: [ORIGIN, 'https://portal.kist.re.kr'], username: USERNAME, password: PASSWORD })).text).login;
  const input = { loginId: login.id, login: 'KIST', targetOrigin: ORIGIN };
  const before = f.vault.reads;
  assert.match(await f.call('login_fill', input), /Permission denied/);
  assert.equal(f.vault.reads, before, 'secure storage read before approval');
  f.review(value => ({ status: 'allowed', input: value }));
  assert.match(await f.call('login_fill', { ...input, login: 'Other' }), /로그인 이름/);
  assert.match(await f.call('login_fill', { ...input, targetOrigin: 'https://evil.example' }), /저장되지 않았습니다/);
  assert.match(await f.call('login_fill', { ...input, targetOrigin: 'https://sso.kist.re.kr' }), /저장되지 않았습니다/);
  assert.match(await f.call('login_fill', { ...input, targetOrigin: 'http://nsso.kist.re.kr' }), /targetOrigin/);
  assert.match(await f.call('login_fill', { ...input, targetOrigin: `${ORIGIN}/login.do` }), /targetOrigin/);
  assert.equal(f.fills.length, 0);
  const result = await f.call('login_fill', { ...input, targetOrigin: 'https://portal.kist.re.kr' });
  assert.equal(f.fills.length, 1);
  assert.equal(f.fills[0]!.submit, false);
  assert.match(result, /submitted/);
});

test('saved login limited to one bot is invisible and unusable for other bots', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/web-logins', 'POST', { label: 'Bad', origins: [ORIGIN], username: 'u', password: 'p', botIds: ['missing-bot'] })).status, 404);
  const login = JSON.parse((await f.request('/api/web-logins', 'POST', { label: 'KIST', origins: [ORIGIN], username: USERNAME, password: PASSWORD, botIds: [f.bot.id] })).text).login;
  assert.deepEqual(login.botIds, [f.bot.id]);
  f.review(value => ({ status: 'allowed', input: value }));
  assert.ok((await f.listed(f.bot.id)).includes('login_fill'));
  assert.equal((await f.listed(f.other.id)).includes('login_fill'), false, 'login_fill offered without visible logins');
  assert.ok((await f.listed(f.other.id)).includes('list_saved_logins'), 'list stays available so the bot can guide the user');
  assert.match(await f.call('list_saved_logins', {}, f.other.id), /logins\\":\[\].*웹 로그인/);
  assert.match(await f.call('list_saved_logins', {}, f.bot.id), /KIST/);
  await assert.rejects(f.call('login_fill', { loginId: login.id, login: 'KIST', targetOrigin: ORIGIN }, f.other.id), /Tool not found/);
  assert.equal(f.fills.length, 0);
  // Opening it to all bots, then deleting the only allowed bot of a restricted login never widens access.
  await f.request(`/api/web-logins/${login.id}`, 'PUT', { botIds: [] });
  assert.match(await f.call('list_saved_logins', {}, f.other.id), /KIST/);
  await f.request(`/api/web-logins/${login.id}`, 'PUT', { botIds: [f.bot.id] });
  f.store.db.prepare('DELETE FROM sessions WHERE id = ?').run(f.bot.id);
  assert.doesNotMatch(await f.call('list_saved_logins', {}, f.other.id), /KIST/);
});

const CHROME = process.env.CHROME_PATH ?? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(candidate => existsSync(candidate));
const trace = `<script>window.events = []; for (const type of ['input', 'change']) document.addEventListener(type, event => events.push(type + ':' + (event.target.name || event.target.id)), true);</script>`;
test('hasSavedLogin tells whether a login for an origin is visible to a bot, without reading the Keychain', async t => {
  const f = await fixture(t);
  const reads = t.mock.method(f.vault, 'get');
  assert.equal(hasSavedLogin(f.context, f.bot.id, ORIGIN), false, 'nothing saved');
  const all = JSON.parse((await f.request('/api/web-logins', 'POST', { label: 'KIST', origins: [ORIGIN], username: USERNAME, password: PASSWORD })).text).login;
  assert.equal(hasSavedLogin(f.context, f.bot.id, ORIGIN), true);
  assert.equal(hasSavedLogin(f.context, null, ORIGIN), true, 'a login every bot may use is visible without a bot');
  assert.equal(hasSavedLogin(f.context, f.bot.id, 'https://other.kist.re.kr'), false, 'exact origins only');
  assert.equal((await f.request(`/api/web-logins/${all.id}`, 'PUT', { botIds: [f.other.id] })).status, 200);
  assert.equal(hasSavedLogin(f.context, f.bot.id, ORIGIN), false, 'limited to another bot');
  assert.equal(hasSavedLogin(f.context, f.other.id, ORIGIN), true);
  assert.equal(hasSavedLogin(f.context, null, ORIGIN), false);
  assert.equal(reads.mock.callCount(), 0, 'the check never reads the Keychain');
});

const pages: Record<string, string> = {
  form: `<form method="post" action="/submitted"><input name="q" placeholder="search"><label>아이디 <input name="userId"></label><label>비밀번호 <input type="password" name="userPw"></label><button type="button">비밀번호 보기</button><button type="submit">로그인</button></form>${trace}`,
  noform: `<div><input id="search" type="text"></div><div class="login"><input type="text" id="j_username"><input type="password" id="j_password"><a href="#" id="btnLogin" onclick="document.title = 'clicked:' + document.getElementById('j_username').value.length; return false;"><img alt="로그인" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="40" height="20"></a></div>${trace}`,
  frame: `<p>SSO</p><iframe src="/page/form" width="600" height="300"></iframe>`,
  step: `<form onsubmit="document.title = 'next'; return false;"><input type="text" name="username" autocomplete="username"><input type="submit" value="다음"></form>`,
  none: `<p>로그인 입력란이 없는 페이지</p>`,
};

test('in-page login fill detects SSO fields, fires input events, tags the password and submits (local Chrome)', { skip: CHROME ? false : 'Chrome/Chromium not installed', timeout: 120_000 }, async t => {
  const app = express();
  const posted: Record<string, string>[] = [];
  app.get('/page/:name', (req, res) => { res.type('html').send(`<!doctype html><meta charset="utf-8"><body>${pages[req.params.name] ?? ''}</body>`); });
  app.post('/submitted', express.urlencoded({ extended: false }), (req, res) => { posted.push({ ...req.body }); res.type('html').send('<p>done</p>'); });
  const server = await listen(app);
  const profile = await mkdtemp(path.join(tmpdir(), 'my-bot-login-chrome-'));
  let browser: Browser | undefined;
  // One cleanup, registered before launch, browser first: a hung Chrome keeps connections to the test server open, and a
  // server waiting on them (or a close that never returns) would keep the runner from exiting until the CI job times out.
  t.after(async () => {
    if (browser) {
      const chrome = browser.process();
      await Promise.race([browser.close().catch(() => undefined), new Promise(resolve => setTimeout(resolve, 5_000))]);
      chrome?.kill('SIGKILL');
    }
    await server.close();
    await rm(profile, { recursive: true, force: true });
  });
  // Linux CI runners (Ubuntu 24 AppArmor) refuse Chrome's user-namespace sandbox; this only loads loopback test pages.
  const sandbox = process.platform === 'linux' ? ['--no-sandbox'] : [];
  browser = await puppeteer.launch({ executablePath: CHROME!, headless: true, userDataDir: profile, protocolTimeout: 30_000, args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions', ...sandbox] });
  const page = await browser.newPage();
  const origin = server.base;
  const values = (frame = page.mainFrame()) => frame.evaluate(new Function("return [...document.querySelectorAll('input')].map(el => [el.name || el.id, el.value]);") as () => [string, string][]);
  const guarded = (frame = page.mainFrame()) => frame.evaluate(secretsInPage);

  await page.goto(`${origin}/page/form`);
  assert.deepEqual(await fillLoginPage(page, { origin, username: USERNAME, password: PASSWORD, submit: false }), { filled: ['username', 'password'], submitted: false });
  assert.deepEqual(await values(), [['q', ''], ['userId', USERNAME], ['userPw', PASSWORD]]);
  assert.deepEqual(await page.evaluate(new Function('return window.events;') as () => string[]), ['input:userId', 'change:userId', 'input:userPw', 'change:userPw']);
  assert.equal(await guarded(), true, 'screenshot guard must block while the password holds a value');

  await page.goto(`${origin}/page/form`);
  const navigation = page.waitForNavigation();
  assert.deepEqual(await fillLoginPage(page, { origin, username: USERNAME, password: PASSWORD, submit: true }), { filled: ['username', 'password'], submitted: true });
  await navigation;
  assert.deepEqual(posted, [{ q: '', userId: USERNAME, userPw: PASSWORD }]);

  await page.goto(`${origin}/page/noform`);
  assert.deepEqual(await fillLoginPage(page, { origin, username: USERNAME, password: PASSWORD, submit: true }), { filled: ['username', 'password'], submitted: true });
  assert.deepEqual(await values(), [['search', ''], ['j_username', USERNAME], ['j_password', PASSWORD]]);
  assert.equal(await page.title(), `clicked:${USERNAME.length}`);
  assert.equal(await page.evaluate(new Function("return document.querySelectorAll('[data-mybot-login-field],[data-mybot-login-submit]').length;") as () => number), 0, 'temporary markers removed');

  await page.goto(`${origin}/page/frame`);
  await page.waitForFrame(frame => frame.url().endsWith('/page/form'));
  assert.deepEqual(await fillLoginPage(page, { origin, username: USERNAME, password: PASSWORD, submit: false }), { filled: ['username', 'password'], submitted: false });
  const child = page.frames().find(frame => frame.url().endsWith('/page/form'))!;
  assert.deepEqual(await values(child), [['q', ''], ['userId', USERNAME], ['userPw', PASSWORD]]);
  assert.equal(await guarded(child), true);

  await page.goto(`${origin}/page/step`);
  assert.deepEqual(await fillLoginPage(page, { origin, username: USERNAME, password: PASSWORD, submit: true }), { filled: ['username'], submitted: true });
  assert.equal(await page.title(), 'next');

  await page.goto(`${origin}/page/none`);
  await assert.rejects(fillLoginPage(page, { origin, username: USERNAME, password: PASSWORD, submit: false }), (error: FeatureError) => error.status === 404);

  await page.goto(`${origin}/page/form`);
  const lookalike = origin.replace('127.0.0.1', 'localhost');
  await assert.rejects(fillLoginPage(page, { origin: lookalike, username: USERNAME, password: PASSWORD, submit: false }), (error: FeatureError) => error.status === 409);
  assert.deepEqual(await values(), [['q', ''], ['userId', ''], ['userPw', '']], 'nothing filled on an origin mismatch');
});
