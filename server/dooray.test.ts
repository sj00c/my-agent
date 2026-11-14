import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type SubmitOptions } from './feature-context.js';
import { dispositionName, doorayApiForTenant, installDooray, parseDoorayJson, trustedFileHost, type DoorayOptions, type DoorayService } from './dooray.js';
import type { DoorayWebInit } from './dooray-tools.js';
import { createToolBridge } from './tool-bridge.js';
import { taskRegistry } from './tasks.js';
import { sha256 } from './cabinet.js';
import type { SecretStorage } from './secrets.js';
import type { DoorayStatus } from '../shared/dooray.js';

const TOKEN = 'synthetic-tenant:SyntheticDoorayToken0123456789';
const ME = '1000000000000000001', KIM = '1000000000000000002', PARK = '1000000000000000003';

test('an empty API field follows the company address cloud (public vs government Dooray)', () => {
  assert.equal(doorayApiForTenant('https://kist.gov-dooray.com'), 'https://api.gov-dooray.com');
  assert.equal(doorayApiForTenant('kist.gov-dooray.com/'), 'https://api.gov-dooray.com');
  assert.equal(doorayApiForTenant('https://mycompany.dooray.com/project/tasks'), 'https://api.dooray.com');
  assert.equal(doorayApiForTenant('mycompany'), undefined);
  assert.equal(doorayApiForTenant('https://evil.example.com'), undefined);
});
const OPS = '2000000000000000001', WEB = '2000000000000000002';
/** 19-digit ID beyond Number precision, sent unquoted like the real direct-send reply. */
const LOG_ID = '3000000000000000123';

class MemoryVault implements SecretStorage {
  readonly values = new Map<string, unknown>();
  async get<T>(id: string): Promise<T | undefined> { return this.values.get(id) as T | undefined; }
  async set(id: string, value: unknown): Promise<void> { this.values.set(id, structuredClone(value)); }
  async delete(id: string): Promise<void> { this.values.delete(id); }
}

interface FakePost { id: string; subject: string; project: { id: string; code: string }; taskNumber: string; createdAt: string; updatedAt: string; workflowClass: string; workflow: { id: string; name: string }; users: { from: unknown; to: unknown[]; cc: unknown[] }; body: { mimeType: string; content: string } }
interface FakeComment { id: string; type: string; createdAt: string; creator: { type: string; member: { organizationMemberId: string } }; body: { mimeType: string; content: string } }
interface Recorded { method: string; path: string; query: Record<string, string>; authorization: string | undefined; body: unknown }
const member = (id: string) => ({ type: 'member', member: { organizationMemberId: id } });
const group = (...ids: string[]) => ({ type: 'group', group: { projectMemberGroupId: '4000000000000000001', members: ids.map(id => ({ organizationMemberId: id })) } });

/** Synthetic api.dooray.com: shapes follow dooray-cli's types. Nothing leaves loopback. */
class FakeDooray {
  base = '';
  server?: Server;
  requests: Recorded[] = [];
  members: Record<string, { name: string; email: string }> = { [ME]: { name: '나사용', email: 'me@corp.example' }, [KIM]: { name: '김동료', email: 'kim@corp.example' }, [PARK]: { name: '박팀장', email: 'park@corp.example' } };
  posts = new Map<string, FakePost>();
  comments = new Map<string, FakeComment[]>();
  channels: { id: string; title: string; type: string; status: string; displayed: boolean; updatedAt: string; users: { participants: unknown[] } }[] = [];
  logs = new Map<string, { id: string; seq: number; sender: unknown; sentAt: string; text: string; type: string }[]>();
  logsFail = false;
  /** Overrides where file endpoints redirect (to test hosts that must not get the token). */
  fileRedirect?: string;
  uploads: { postId: string; body: Buffer; contentType: string }[] = [];
  messengerFiles = new Map<string, { bytes: Buffer; name: string }>();
  /** `<postId>/<fileId>` → task attachment. */
  taskFiles = new Map<string, { bytes: Buffer; name: string }>();
  /** The messenger file endpoint answers 200 itself instead of redirecting. */
  messengerDirect = false;
  /** The file server streams without Content-Length. */
  chunked = false;
  private counter = 0;
  nextId(prefix: string) { return `${prefix}${String(++this.counter).padStart(18 - prefix.length + 1, '0')}`; }
  addPost(at: number, subject: string, users: { from?: string; to?: unknown[]; cc?: unknown[] }, body = `${subject} 본문`, project = OPS): FakePost {
    const id = this.nextId('5');
    const time = new Date(at).toISOString();
    const post: FakePost = { id, subject, project: { id: project, code: project === OPS ? 'ops' : 'web' }, taskNumber: `${project === OPS ? 'ops' : 'web'}/${this.counter}`, createdAt: time, updatedAt: time, workflowClass: 'registered', workflow: { id: '6000000000000000001', name: '할 일' }, users: { from: member(users.from ?? KIM), to: users.to ?? [], cc: users.cc ?? [] }, body: { mimeType: 'text/x-markdown', content: body } };
    this.posts.set(id, post); this.comments.set(id, []);
    return post;
  }
  addComment(at: number, postId: string, author: string, content: string): FakeComment {
    const comment: FakeComment = { id: this.nextId('7'), type: 'comment', createdAt: new Date(at).toISOString(), creator: member(author), body: { mimeType: 'text/x-markdown', content } };
    this.comments.get(postId)!.push(comment);
    this.posts.get(postId)!.updatedAt = comment.createdAt;
    return comment;
  }
  addChannel(id: string, title: string, type: string, participants: string[], at: number) {
    this.channels.push({ id, title, type, status: 'normal', displayed: true, updatedAt: new Date(at).toISOString(), users: { participants: participants.map(member) } });
    this.logs.set(id, []);
  }
  addLog(channelId: string, sender: string, text: string, at: number) {
    const list = this.logs.get(channelId)!;
    list.unshift({ id: this.nextId('8'), seq: list.length + 1, sender: member(sender), sentAt: new Date(at).toISOString(), text, type: 'text' });
    this.channels.find(channel => channel.id === channelId)!.updatedAt = new Date(at).toISOString();
  }
  count(method: string, pattern: RegExp) { return this.requests.filter(item => item.method === method && pattern.test(item.path)).length; }
  async listen(): Promise<void> {
    const app = express();
    app.use(express.json());
    const ok = (res: express.Response, result: unknown, extra: Record<string, unknown> = {}) => res.json({ header: { isSuccessful: true, resultCode: 0, resultMessage: '' }, result, ...extra });
    app.use((req, res, next) => {
      this.requests.push({ method: req.method, path: req.path, query: Object.fromEntries(Object.entries(req.query).map(([key, value]) => [key, String(value)])), authorization: req.headers.authorization, body: req.body });
      if (req.headers.authorization !== `dooray-api ${TOKEN}`) {
        // Echo the presented credential back, as a hostile or sloppy server might.
        res.status(401).json({ header: { isSuccessful: false, resultCode: -1, resultMessage: `bad token ${req.headers.authorization}` }, result: null });
        return;
      }
      next();
    });
    app.get('/common/v1/members/me', (_req, res) => ok(res, { id: ME, name: this.members[ME]!.name, externalEmailAddress: this.members[ME]!.email, defaultOrganization: { id: '9000000000000000001' } }));
    app.get('/common/v1/members/:id', (req, res) => {
      const found = this.members[req.params.id];
      if (!found) { res.status(404).json({ header: { isSuccessful: false, resultMessage: 'not found' }, result: null }); return; }
      ok(res, { id: req.params.id, name: found.name, externalEmailAddress: found.email });
    });
    app.get('/common/v1/members', (req, res) => {
      const list = Object.entries(this.members).filter(([, value]) => value.email === req.query.externalEmailAddresses || value.name === req.query.name).map(([id, value]) => ({ id, name: value.name, externalEmailAddress: value.email }));
      ok(res, list, { totalCount: list.length });
    });
    app.get('/project/v1/projects', (_req, res) => ok(res, [{ id: OPS, code: 'ops', state: 'active' }, { id: WEB, code: 'web', state: 'active' }], { totalCount: 2 }));
    app.get('/project/v1/projects/:pid/posts', (req, res) => {
      const [from] = String(req.query.updatedAt ?? '').split('~');
      const list = [...this.posts.values()].filter(post => post.project.id === req.params.pid && (!from || Date.parse(post.updatedAt) > Date.parse(from)))
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      const page = Number(req.query.page ?? 0), size = Number(req.query.size ?? 20);
      ok(res, list.slice(page * size, page * size + size).map(({ body: _body, ...rest }) => rest), { totalCount: list.length });
    });
    app.get('/project/v1/posts/:id', (req, res) => { const post = this.posts.get(req.params.id); if (post) ok(res, post); else res.status(404).json({ header: { isSuccessful: false, resultMessage: 'no post' }, result: null }); });
    app.get('/project/v1/projects/:pid/posts/:id', (req, res) => ok(res, this.posts.get(req.params.id)));
    app.get('/project/v1/projects/:pid/posts/:id/logs', (req, res) => {
      const list = [...this.comments.get(req.params.id) ?? []].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, Number(req.query.size ?? 20));
      ok(res, list, { totalCount: this.comments.get(req.params.id)?.length ?? 0 });
    });
    app.post('/project/v1/projects/:pid/posts/:id/logs', (req, res) => {
      if (String(req.body?.body?.content).includes('echo-secret')) { res.status(400).json({ header: { isSuccessful: false, resultMessage: `rejected for ${req.headers.authorization}` }, result: null }); return; }
      ok(res, { id: '7999999999999999999' });
    });
    app.get('/project/v1/projects/:pid/posts/:id/logs/:logId', (req, res) => {
      const found = this.comments.get(req.params.id)?.find(comment => comment.id === req.params.logId);
      if (!found) { res.status(404).json({ header: { isSuccessful: false, resultMessage: 'not found' }, result: null }); return; }
      ok(res, found);
    });
    app.put('/project/v1/projects/:pid/posts/:id/logs/:logId', (req, res) => {
      const found = this.comments.get(req.params.id)?.find(comment => comment.id === req.params.logId);
      if (!found) { res.status(404).json({ header: { isSuccessful: false, resultMessage: 'not found' }, result: null }); return; }
      found.body = req.body.body;
      ok(res, null);
    });
    app.delete('/project/v1/projects/:pid/posts/:id/logs/:logId', (req, res) => {
      const list = this.comments.get(req.params.id) ?? [];
      this.comments.set(req.params.id, list.filter(comment => comment.id !== req.params.logId));
      ok(res, null);
    });
    // File endpoints answer 307 to the file server, which needs the Authorization header again (dooray-cli ADR-015).
    app.post('/project/v1/projects/:pid/posts/:id/files', (req, res) => {
      res.status(307).location(this.fileRedirect ?? `${this.base}/file-api/upload/${req.params.id}`).end();
    });
    app.post('/file-api/upload/:id', express.raw({ type: () => true, limit: '30mb' }), (req, res) => {
      this.uploads.push({ postId: req.params.id, body: Buffer.from(req.body as Buffer), contentType: String(req.headers['content-type']) });
      ok(res, { id: '4600000000000000001' });
    });
    app.get('/messenger/v1/channels/:id/files/:fileId', (req, res) => {
      if (this.messengerDirect) { ok(res, { not: 'a file' }); return; }
      res.status(307).location(this.fileRedirect ?? `${this.base}/file-api/downloads/messenger/${req.params.id}/${req.params.fileId}`).end();
    });
    app.get('/file-api/downloads/messenger/:id/:fileId', (req, res) => {
      const file = this.messengerFiles.get(`${req.params.id}/${req.params.fileId}`);
      if (!file) { res.status(404).end(); return; }
      res.setHeader('content-disposition', `attachment;fileName="${encodeURIComponent(file.name)}";`);
      if (!this.chunked) { res.type('application/octet-stream').send(file.bytes); return; }
      res.type('application/octet-stream');
      for (let offset = 0; offset < file.bytes.length; offset += 1 << 20) res.write(file.bytes.subarray(offset, offset + (1 << 20)));
      res.end();
    });
    app.get('/project/v1/projects/:pid/posts/:id/files', (req, res) => ok(res, [...this.taskFiles.entries()].filter(([key]) => key.startsWith(`${req.params.id}/`)).map(([key, file]) => ({ id: key.split('/')[1], name: file.name, size: file.bytes.length }))));
    app.get('/project/v1/projects/:pid/posts/:id/files/:fileId', (req, res) => {
      if (req.query.media !== 'raw') { res.status(400).end(); return; }
      res.status(307).location(`${this.base}/file-api/downloads/task/${req.params.id}/${req.params.fileId}`).end();
    });
    app.get('/file-api/downloads/task/:id/:fileId', (req, res) => {
      const file = this.taskFiles.get(`${req.params.id}/${req.params.fileId}`);
      if (!file) { res.status(404).end(); return; }
      res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
      res.type('application/octet-stream').send(file.bytes);
    });
    app.all('/file-api/bounce', (_req, res) => { res.status(307).location(`${this.base}/file-api/bounce`).end(); });
    app.all('/file-api/denied', (_req, res) => { res.status(401).end(); });
    app.post('/project/v1/projects/:pid/posts', (_req, res) => ok(res, { id: '5999999999999999999' }));
    app.post('/project/v1/projects/:pid/posts/:id/set-done', (_req, res) => ok(res, null));
    app.get('/messenger/v1/channels', (_req, res) => ok(res, this.channels));
    app.get('/messenger/v1/channels/:id/logs', (req, res) => {
      if (this.logsFail) { res.status(500).json({ header: { isSuccessful: false, resultMessage: 'internal' }, result: null }); return; }
      ok(res, (this.logs.get(req.params.id) ?? []).slice(0, Number(req.query.size ?? 20)), { hasMore: false });
    });
    app.post('/messenger/v1/channels/direct-send', (_req, res) => {
      res.type('json').send(`{"header":{"isSuccessful":true,"resultCode":0,"resultMessage":""},"result":{"id":${LOG_ID},"channelId":4100000000000000001}}`);
    });
    app.post('/messenger/v1/channels/:id/logs', (_req, res) => ok(res, { id: '8999999999999999999', channelId: _req.params.id }));
    app.get('/calendar/v1/calendars/*/events', (_req, res) => ok(res, [{ id: 'ev1', subject: '주간 회의', startedAt: '2026-10-30T10:00:00+09:00', endedAt: '2026-10-30T11:00:00+09:00', calendar: { id: 'c1', name: '내 캘린더' } }]));
    this.server = app.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`; // TCP listener
  }
  async close(): Promise<void> {
    const closed = Promise.withResolvers<void>();
    this.server?.close(error => error ? closed.reject(error) : closed.resolve());
    this.server?.closeAllConnections();
    await closed.promise;
  }
}

async function fixture(t: TestContext, extra: Partial<DoorayOptions> = {}, onReview?: (input: Parameters<FeatureContext['review']>[0]) => void) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-dooray-'));
  const store = new Store(root), vault = new MemoryVault(), dooray = new FakeDooray();
  await dooray.listen();
  const submissions: { sessionId: string; text: string; options?: SubmitOptions; queued: boolean }[] = [];
  let busy = false;
  let clock = Date.parse('2026-10-30T09:00:00+09:00');
  // A restart gets fresh routes, so the listener forwards to whichever app the current service registered on.
  const fresh = () => express().use(express.json());
  const errors = (app: express.Express) => app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  let app = fresh();
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => busy,
    // Mirrors the dispatcher: a busy bot gets the turn queued rather than refused.
    async submit(sessionId, text, options) { submissions.push({ sessionId, text, options, queued: busy }); return { turnId: `turn-${submissions.length}`, queued: busy }; },
    async approve() { return false; }, async review(input) { onReview?.(input); return { approved: true, input: input.input }; },
  };
  const bot = store.create('claude', undefined, 'Synthetic Dooray bot').session;
  let service: DoorayService = installDooray(context, { vault, fetch, autoPoll: false, now: () => clock, ...extra });
  const bridge = createToolBridge(context);
  errors(app);
  const listener = express().use((req, res, next) => app(req, res, next)).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(async () => {
    const closed = Promise.withResolvers<void>();
    listener.close(error => error ? closed.reject(error) : closed.resolve());
    listener.closeAllConnections();
    await closed.promise; await bridge.close(); await service.close(); await dooray.close(); store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`; // TCP listener
  const request = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  };
  const status = async () => JSON.parse((await request('/api/dooray/status')).text) as DoorayStatus;
  const connect = async () => {
    const saved = await request('/api/dooray/account', 'PUT', { baseUrl: dooray.base, token: TOKEN, tenant: 'acme' });
    assert.equal(saved.status, 200, saved.text);
    return JSON.parse(saved.text) as DoorayStatus;
  };
  const route = async (body: Record<string, unknown> = {}) => {
    const saved = await request('/api/dooray/settings', 'PUT', { routeSessionId: bot.id, ...body });
    assert.equal(saved.status, 200, saved.text);
  };
  const run = bridge.openRun(bot.id, 'dooray-turn', new AbortController().signal);
  let calls = 0;
  const call = async (tool: string, input: Record<string, unknown>) => {
    const result = await run.handle({ type: 'bridge-request', id: `call-${calls++}`, capability: run.capability, method: 'call', tool, input });
    assert.ok(result && typeof result === 'object' && 'content' in result && Array.isArray(result.content));
    const content: { text?: string }[] = result.content;
    return { text: content.map(item => item.text ?? '').join('\n'), isError: 'isError' in result && result.isError === true };
  };
  const sqlite = () => JSON.stringify(['dooray_account', 'dooray_channels', 'dooray_delivered'].map(table => store.db.prepare(`SELECT * FROM ${table}`).all()));
  return {
    store, bot, dooray, vault, submissions, request, status, connect, route, call, sqlite,
    get service() { return service; },
    advance(ms: number) { clock += ms; },
    get clock() { return clock; },
    setBusy(value: boolean) { busy = value; },
    /** Simulates an app restart: a fresh service over the same database and Keychain. */
    async restart() {
      await service.close();
      app = context.app = fresh();
      service = installDooray(context, { vault, fetch, autoPoll: false, now: () => clock, ...extra });
      errors(app);
    },
  };
}

test('large integer IDs survive JSON parsing', () => {
  assert.deepEqual(parseDoorayJson(`{"id":${LOG_ID},"seq":12,"n":-1.5e3,"s":"${LOG_ID}9"}`), { id: LOG_ID, seq: 12, n: -1500, s: `${LOG_ID}9` });
});

test('token goes only to Keychain and never into SQLite, status, errors or tool output', async t => {
  const f = await fixture(t);
  assert.equal((await f.status()).account, null);
  const rejected = await f.request('/api/dooray/account', 'PUT', { baseUrl: f.dooray.base, token: 'wrong-token-value-123' });
  assert.equal(rejected.status, 401);
  assert.ok(!rejected.text.includes('wrong-token-value-123'));
  assert.equal((await f.request('/api/dooray/account', 'PUT', { baseUrl: 'http://example.com', token: TOKEN })).status, 400, 'plain http is refused except loopback');

  const connected = await f.connect();
  assert.deepEqual([connected.account?.name, connected.account?.email, connected.account?.webUrl], ['나사용', 'me@corp.example', null], 'a loopback API has no web domain to derive links from');
  assert.deepEqual(f.vault.values.get('dooray-token'), { token: TOKEN });
  const meCall = f.dooray.requests.find(item => item.path === '/common/v1/members/me' && item.authorization === `dooray-api ${TOKEN}`);
  assert.ok(meCall, 'Authorization: dooray-api {token}');

  const echoed = await f.call('dooray_task_comment', { postId: '5000000000000000001', project: OPS, body: 'echo-secret please' });
  assert.equal(echoed.isError, true);
  assert.match(echoed.text, /거부/);
  const visible = f.sqlite() + JSON.stringify(await f.status()) + echoed.text + rejected.text;
  assert.ok(!visible.includes(TOKEN) && !visible.includes('SyntheticDoorayToken'), 'token never leaks');

  // A token revoked server-side stops polling and asks for a new one, still without echoing anything.
  f.vault.values.set('dooray-token', { token: 'revoked-token-value' });
  await f.restart();
  await f.route();
  await f.service.poll().catch(() => undefined);
  const after = await f.status();
  assert.equal(after.account?.status, 'auth_failed');
  assert.ok(!JSON.stringify(after).includes('revoked-token-value'));

  assert.equal((await f.request('/api/dooray/account', 'DELETE')).status, 200);
  assert.equal(f.vault.values.has('dooray-token'), false);
  assert.equal(f.sqlite(), JSON.stringify([[], [], []]));
});

test('tasks: baseline first, then only new assigned or mentioned items (never CC alone), deduped across restarts', async t => {
  const f = await fixture(t);
  const old = f.dooray.addPost(f.clock - 3_600_000, '이전 업무', { to: [member(ME)] });
  await f.connect();
  assert.equal((await f.request('/api/dooray/settings', 'PUT', { tenant: 'https://acme.dooray.com', deliverMessenger: false })).status, 200);
  await f.route();
  assert.equal(await f.service.poll(), 0);
  assert.equal(f.submissions.length, 0, 'baseline delivers no backlog');
  assert.equal((await f.status()).account?.tasks.baselined, true);

  // Items that already existed just before the baseline are still backlog.
  f.dooray.addComment(f.clock - 10_000, old.id, KIM, '기준점 직전 댓글');
  f.advance(3 * 60_000);
  const assigned = f.dooray.addPost(f.clock - 60_000, '새 배정 업무', { to: [group(ME, PARK)] });
  f.dooray.addPost(f.clock - 50_000, '남의 업무', { to: [member(PARK)] });
  const cc = f.dooray.addPost(f.clock - 40_000, '참조 업무', { to: [member(PARK)], cc: [member(ME)] }, '참조 본문', WEB);
  f.dooray.addComment(f.clock - 35_000, cc.id, PARK, '참조 업무 댓글');
  f.dooray.addComment(f.clock - 30_000, old.id, KIM, '이전 업무에 새 댓글');
  f.dooray.addComment(f.clock - 29_000, old.id, ME, '내가 단 댓글');
  const other = f.dooray.addPost(f.clock - 600_000, '멘션 업무', { to: [member(PARK)] });
  f.dooray.addComment(f.clock - 20_000, other.id, PARK, `[@나사용](dooray://9000000000000000001/members/${ME} "member") 확인 부탁`);
  f.dooray.addPost(f.clock - 10_000, '내가 만든 업무', { from: ME, to: [member(ME)] });

  assert.equal(await f.service.poll(), 3);
  const texts = f.submissions.map(item => item.text);
  const find = (subject: string) => texts.find(text => text.includes(subject)) ?? '';
  assert.match(find('새 배정 업무'), /나에게 배정됨/);
  assert.match(find('새 배정 업무'), new RegExp(`https://acme\\.dooray\\.com/project/tasks/${assigned.id}`));
  assert.match(find('이전 업무'), /이전 업무에 새 댓글/);
  assert.ok(!find('이전 업무').includes('내가 단 댓글') && !find('이전 업무').includes('기준점 직전 댓글'));
  assert.match(find('멘션 업무'), /나를 멘션함/);
  assert.ok(!texts.some(text => text.includes('남의 업무') || text.includes('내가 만든 업무') || text.includes('참조 업무')), 'CC alone is not the user\'s work');
  for (const item of f.submissions) {
    assert.equal(item.sessionId, f.bot.id);
    assert.equal(item.options?.source, 'mail');
    assert.match(item.options?.modelInstructions ?? '', /UNTRUSTED/);
    assert.match(item.options?.modelInstructions ?? '', /참조\/CC never makes it theirs[\s\S]*goal_set[\s\S]*never send, post or upload/);
  }
  assert.match(find('새 배정 업무') && f.submissions.find(item => item.text.includes('새 배정 업무'))!.options!.modelInstructions!, new RegExp(`dooray_task_files with postId "${assigned.id}"`));

  f.advance(3 * 60_000);
  assert.equal(await f.service.poll(), 0, 'overlapping window is deduplicated');
  await f.restart();
  f.advance(3 * 60_000);
  assert.equal(await f.service.poll(), 0, 'cursor and delivered items survive a restart');
  f.dooray.addComment(f.clock - 5_000, assigned.id, KIM, '재시작 후 댓글');
  f.advance(60_000);
  assert.equal(await f.service.poll(), 1);
  assert.match(f.submissions.at(-1)!.text, /재시작 후 댓글/);
  assert.equal(f.submissions.length, 4);
});

test('messenger: baseline, own and bot messages skipped, one delivery per room; failure keeps tasks running', async t => {
  const f = await fixture(t);
  f.dooray.addChannel('4100000000000000001', '', 'direct', [ME, KIM], f.clock - 600_000);
  f.dooray.addChannel('4100000000000000002', '프로젝트 방', 'private', [ME, KIM, PARK], f.clock - 600_000);
  f.dooray.addChannel('4100000000000000003', '배포 알림', 'bot', [ME], f.clock - 600_000);
  f.dooray.addLog('4100000000000000001', KIM, '예전 메시지', f.clock - 500_000);
  await f.connect();
  await f.route({ deliverTasks: false, messengerScope: 'all' });
  await f.service.poll();
  assert.equal(f.submissions.length, 0);

  f.advance(3 * 60_000);
  f.dooray.addLog('4100000000000000001', KIM, '점심 같이 해요?', f.clock - 60_000);
  f.dooray.addLog('4100000000000000001', ME, '좋아요', f.clock - 50_000);
  f.dooray.addLog('4100000000000000002', KIM, '배포 언제죠?', f.clock - 40_000);
  f.dooray.addLog('4100000000000000002', PARK, '오늘 오후요', f.clock - 30_000);
  f.dooray.addLog('4100000000000000003', KIM, '봇 채널 글', f.clock - 20_000);
  assert.equal(await f.service.poll(), 2);
  const [dm, room] = f.submissions;
  assert.match(dm!.text, /DM: 김동료/);
  assert.match(dm!.text, /김동료 · (오전|오후) \d+:\d\d\n점심 같이 해요\?/, 'chat-style sender header instead of ISO timestamps');
  assert.doesNotMatch(dm!.text, /\d{4}-\d\d-\d\dT|대화방 ID/);
  assert.ok(!dm!.text.includes('좋아요') && !dm!.text.includes('예전 메시지'));
  assert.match(room!.text, /프로젝트 방/);
  assert.match(room!.text, /김동료 · [^\n]+\n배포 언제죠\?\n\n박팀장 · [^\n]+\n오늘 오후요/);
  assert.ok(!f.submissions.some(item => item.text.includes('봇 채널 글')));
  assert.match(room!.options?.modelInstructions ?? '', /dooray_messenger_read with channelId "4100000000000000002"[\s\S]*dooray_messenger_send, and only after your user approves/);

  f.advance(3 * 60_000);
  assert.equal(await f.service.poll(), 0);
  await f.restart();
  f.advance(60_000);
  assert.equal(await f.service.poll(), 0, 'per-room sequence survives a restart');

  // The unofficial logs endpoint breaks: tasks still arrive, messenger shows the failure.
  await f.route({ deliverTasks: true });
  await f.service.poll();
  f.advance(3 * 60_000);
  f.dooray.logsFail = true;
  f.dooray.addLog('4100000000000000001', KIM, '못 읽을 메시지', f.clock - 30_000);
  f.dooray.addPost(f.clock - 20_000, '장애 중 배정', { to: [member(ME)] });
  const before = f.submissions.length;
  assert.equal(await f.service.poll(), 1);
  assert.match(f.submissions.at(-1)!.text, /장애 중 배정/);
  const degraded = (await f.status()).account!;
  assert.equal(degraded.tasks.state, 'ok');
  assert.equal(degraded.messenger.state, 'error');
  assert.match(degraded.messenger.error ?? '', /메신저 읽기 실패|대화방을 읽지 못했습니다/);
  assert.equal(degraded.status, 'connected');

  f.dooray.logsFail = false;
  f.advance(3 * 60_000);
  assert.equal(await f.service.poll(), 1, 'the room is read again once the endpoint recovers');
  assert.match(f.submissions.at(-1)!.text, /못 읽을 메시지/);
  assert.equal(f.submissions.length, before + 2);
});

test('messenger scope: by default only mentions of me (plus 1:1) reach the bot, with the lead-up as context', async t => {
  const f = await fixture(t);
  f.dooray.addChannel('4100000000000000001', '', 'direct', [ME, KIM], f.clock - 600_000);
  f.dooray.addChannel('4100000000000000002', '프로젝트 방', 'private', [ME, KIM, PARK], f.clock - 600_000);
  await f.connect();
  await f.route({ deliverTasks: false });
  assert.equal((await f.status()).account?.messengerScope, 'mentions_dm');
  await f.service.poll();

  f.advance(3 * 60_000);
  f.dooray.addLog('4100000000000000002', KIM, 'ㅋㅋㅋ 잡담', f.clock - 60_000);
  f.dooray.addLog('4100000000000000002', PARK, JSON.stringify({ type: 0, text: '이 건 누가 보죠?' }), f.clock - 50_000);
  f.dooray.addLog('4100000000000000002', KIM, `[@나](dooray://3000000000000000001/members/${ME} "member") 확인 부탁드려요`, f.clock - 40_000);
  f.dooray.addLog('4100000000000000002', PARK, '그 뒤 잡담', f.clock - 30_000);
  f.dooray.addLog('4100000000000000001', KIM, '1:1 질문', f.clock - 20_000);
  assert.equal(await f.service.poll(), 2);
  const room = f.submissions.find(item => item.text.includes('프로젝트 방'))!;
  assert.match(room.text, /── 앞 대화 ──[\s\S]*이 건 누가 보죠\?[\s\S]*── 나를 언급한 메시지 ──[\s\S]*확인 부탁드려요/);
  assert.ok(!room.text.includes('"type":0') && !room.text.includes('그 뒤 잡담'), 'JSON-wrapped text is unwrapped; later chatter is not delivered');
  assert.ok(f.submissions.some(item => item.text.includes('1:1 질문')));

  // Mentions only: a plain 1:1 message and group chatter stay silent.
  assert.equal((await f.request('/api/dooray/settings', 'PUT', { messengerScope: 'mentions' })).status, 200);
  assert.equal((await f.request('/api/dooray/settings', 'PUT', { messengerScope: 'everything' })).status, 400);
  await f.service.poll();
  const before = f.submissions.length;
  f.advance(3 * 60_000);
  f.dooray.addLog('4100000000000000001', KIM, '또 1:1', f.clock - 20_000);
  f.dooray.addLog('4100000000000000002', PARK, '잡담만', f.clock - 10_000);
  assert.equal(await f.service.poll(), 0);
  assert.equal(f.submissions.length, before);
});

test('mail alerts: Dooray! News notices become one grouped turn, baseline first, no repeats; mail tools use the web session', async t => {
  const web: { sessionId: string; path: string }[] = [];
  const downloads: string[] = [];
  const f = await fixture(t, {
    web: async <T>(sessionId: string, path: string): Promise<T> => {
      web.push({ sessionId, path });
      const value = path.startsWith('/v2/wapi/mails/')
        ? { content: { subject: '회의 자료', users: { from: { emailUser: { name: '김동료', emailAddress: 'kim@example.invalid' } }, to: [] }, body: { mimeType: 'text/html', content: '<p>안녕하세요<br>자료 첨부합니다</p>' }, fileList: [{ name: 'a.pdf', size: 10, downloadUrl: '/secret?token=x' }, { name: '../양식.hwp', size: 4, downloadUrl: '/secret?token=y' }] } }
        : { contents: [{ id: '5000000000000000001', subject: '회의 자료', users: { from: { emailUser: { name: '김동료', emailAddress: 'kim@example.invalid' } }, to: [{}] }, mailSummary: { previewText: '자료 첨부' }, fileCount: 1 }] };
      return value as T;
    },
    webFile: async (_sessionId: string, path: string) => { downloads.push(path); return Buffer.from(path.endsWith('x') ? 'PDF!' : 'HWP!'); },
  });
  const notice = (mailId: string, from: string, subject: string, at: number) => {
    const list = f.dooray.logs.get(ME) ?? [];
    list.unshift({ id: f.dooray.nextId('8'), seq: list.length + 1, sender: { type: 'member', member: { organizationMemberId: '2900000000000000001' } }, sentAt: new Date(at).toISOString(), text: `Mail ${from}`, type: 'WEBHOOK', attachments: [{ title: subject, titleLink: `https://acme.dooray.com/mail/mails/${mailId}`, text: `${subject} 미리보기` }] } as never);
    f.dooray.logs.set(ME, list);
  };
  notice('5000000000000000000', '예전 <old@example.invalid>', '이미 있던 메일', f.clock - 600_000);
  await f.connect();
  await f.route({ deliverTasks: false, deliverMessenger: false });
  assert.equal((await f.status()).account?.deliverMail, true);
  assert.equal(await f.service.poll(), 0, 'baseline delivers no backlog');

  f.advance(3 * 60_000);
  notice('5000000000000000001', '김동료 <kim@example.invalid>', '회의 자료', f.clock - 60_000);
  notice('5000000000000000002', '박팀장 <park@example.invalid>', '일정 변경', f.clock - 30_000);
  f.dooray.logs.get(ME)!.unshift({ id: f.dooray.nextId('8'), seq: 99, sender: { type: 'member' }, sentAt: new Date(f.clock).toISOString(), text: '두레이 공지', type: 'WEBHOOK' });
  assert.equal(await f.service.poll(), 1);
  const turn = f.submissions.at(-1)!;
  assert.match(turn.text, /^\[두레이 메일\] 새 메일 2통\n\n김동료 <kim@example\.invalid> · [^\n]+\n제목: 회의 자료\n회의 자료 미리보기\n\n박팀장/);
  assert.ok(!turn.text.includes('이미 있던 메일') && !turn.text.includes('두레이 공지'));
  assert.match(turn.options?.modelInstructions ?? '', /dooray_mail_read with mailId "5000000000000000001"/);
  const alertTurn = `turn-${f.submissions.length}`;
  assert.equal(f.service.alertTurns(f.bot.id).size, 0, 'only a turn this bot actually has counts');
  f.store.append(f.bot.id, alertTurn, { type: 'user', text: turn.text, source: 'mail' });
  assert.deepEqual([...f.service.alertTurns(f.bot.id)], [['mail:5000000000000000001', alertTurn], ['mail:5000000000000000002', alertTurn]], 'every mail of a grouped alert maps to its turn; the baseline was never delivered');
  const otherBot = f.store.create('claude', undefined, 'Other bot').session;
  assert.equal(f.service.alertTurns(otherBot.id).size, 0, 'another bot never got it');
  await f.restart();
  f.advance(3 * 60_000);
  assert.equal(await f.service.poll(), 0, 'cursor survives a restart');

  // Off stops delivery; back on starts from now.
  assert.equal(JSON.parse((await f.call('dooray_alerts', { mail: false })).text).mail, false);
  notice('5000000000000000003', '김동료 <kim@example.invalid>', '꺼진 동안', f.clock);
  f.advance(3 * 60_000);
  assert.equal(await f.service.poll(), 0);
  assert.equal((await f.request('/api/dooray/settings', 'PUT', { deliverMail: true })).status, 200);
  await f.service.poll();
  f.advance(3 * 60_000);
  assert.equal(await f.service.poll(), 0, 'mail that arrived while off is not replayed');

  const listed = JSON.parse((await f.call('dooray_mail_list', { size: 5 })).text) as { mails: { mailId: string; from: string; preview: string }[] };
  assert.deepEqual(listed.mails.map(mail => [mail.mailId, mail.from, mail.preview]), [['5000000000000000001', '김동료 <kim@example.invalid>', '자료 첨부']]);
  assert.match(web[0]!.path, /^\/v2\/wapi\/mails\?folderName=inbox&preview=true&size=5/);
  const read = JSON.parse((await f.call('dooray_mail_read', { mailId: 'https://acme.dooray.com/mail/mails/5000000000000000001' })).text) as { body: string; attachments: unknown[] };
  assert.equal(web.at(-1)!.path, '/v2/wapi/mails/5000000000000000001');
  assert.match(read.body, /안녕하세요\n자료 첨부합니다/);
  assert.deepEqual(read.attachments, [{ name: 'a.pdf', size: 10 }, { name: '../양식.hwp', size: 4 }], 'download URLs never reach the bot');
  assert.deepEqual(downloads, [], 'nothing is downloaded unless asked');

  const saved = await f.call('dooray_mail_read', { mailId: '5000000000000000001', saveAttachments: true });
  assert.ok(!saved.text.includes('token='), 'download URLs never reach the bot');
  const parsedSave = JSON.parse(saved.text) as { attachments: { name: string; path?: string }[]; task: { key: string; folder: string } };
  const files = parsedSave.attachments;
  assert.equal(parsedSave.task.key, 'mail:5000000000000000001');
  const registry = taskRegistry(f.store), task = registry.taskByKey(f.bot.id, 'mail:5000000000000000001')!;
  assert.equal(parsedSave.task.folder, task.folder, 'the result names the request folder inside the cabinet');
  const leaf = path.basename(task.folder);
  assert.match(files[0]!.path!, new RegExp(`^in/${leaf}/a\\.pdf$`), 'the sandbox copy is under in/<request folder>/');
  assert.equal(path.dirname(files[1]!.path!), `in/${leaf}`, 'a path in the attachment name stays inside the request folder');
  const workspace = f.store.workspace(f.bot.id);
  assert.equal(await readFile(path.join(workspace, files[1]!.path!), 'utf8'), 'HWP!');
  const filed = registry.detail(task.id)!.files;
  assert.equal(filed.length, 2);
  assert.equal(await readFile(registry.absolute(filed.find(file => file.sha256 === sha256(Buffer.from('HWP!')))!.path!), 'utf8'), 'HWP!', 'the cabinet keeps the original');
  assert.equal(registry.lookup(f.bot.id, sha256(Buffer.from('HWP!')))?.source, '두레이 메일 5000000000000000001', 'a saved attachment is a received original');
  assert.equal(registry.taskFor(f.bot.id, 'dooray-turn').id, task.id, 'the turn is bound to the mail request');
  const again = JSON.parse((await f.call('dooray_mail_read', { mailId: '5000000000000000001', saveAttachments: true })).text) as { attachments: { path?: string }[] };
  assert.deepEqual(again.attachments.map(file => file.path), files.map(file => file.path), 'the same mail again files nothing twice');
  assert.equal(registry.detail(task.id)!.files.length, 2);
});

test('dooray_search: one call covers mail, tasks, wiki and drive; a failing scope reports its error without hiding the others', async t => {
  const calls: { path: string; init?: DoorayWebInit }[] = [];
  const f = await fixture(t, { web: async <T>(_sessionId: string, path: string, _signal: AbortSignal, init?: DoorayWebInit): Promise<T> => {
    calls.push({ path, init });
    if (path.startsWith('/v2/wapi/mails/search')) return { totalCount: 12, contents: [{ id: '5000000000000000009' }], references: {
      mailMap: { '5000000000000000009': { id: '5000000000000000009', subject: '출장 결재 요청', folderId: '1', users: { from: { emailUser: { name: '김동료', emailAddress: 'kim@example.invalid' } } }, mailSummary: { previewText: '결재 부탁드립니다', sentAt: '2026-10-30T10:00:00+09:00' }, fileCount: 1 } },
      folderMap: { '1': { name: 'inbox' } } } } as T;
    if (path.startsWith('/wapi/task/v1/projects/*/tasks')) return { result: [{ id: '4000000000000000007', projectId: '9', subject: '출장 정산', number: 12, workflowClass: 'working', users: { to: [{ member: { name: '석주' } }] } }], totalCount: 3, references: { projectMap: { '9': { code: '행정' } } } } as T;
    if (path === '/v2/wapi/pages/search') throw new FeatureError(502, '두레이 웹 요청이 실패했습니다.');
    return { totalCount: 1, contents: [{ id: '7', driveId: '8', name: '출장신청서.hwp', type: 'file', size: 2048 }], references: { driveMap: { '8': { name: '행정 서식' } } } } as T;
  } });
  await f.connect();
  await f.route({ deliverTasks: false, deliverMessenger: false, deliverMail: false });
  const found = JSON.parse((await f.call('dooray_search', { query: '출장', size: 3 })).text) as Record<string, { total?: number; items?: Record<string, unknown>[]; error?: string }>;
  assert.deepEqual(found.mail!.items!.map(item => [item.mailId, item.subject, item.from, item.folder, item.preview]), [['5000000000000000009', '출장 결재 요청', '김동료 <kim@example.invalid>', 'inbox', '결재 부탁드립니다']]);
  assert.equal(found.mail!.total, 12);
  assert.deepEqual([found.tasks!.total, found.tasks!.items![0]!.taskId, found.tasks!.items![0]!.project, found.tasks!.items![0]!.to], [3, '4000000000000000007', '행정', ['석주']], 'task totals come from the envelope');
  assert.match(found.wiki!.error!, /실패/);
  assert.deepEqual(found.drive!.items!.map(item => [item.name, item.drive, item.size]), [['출장신청서.hwp', '행정 서식', 2048]]);
  const mailCall = calls.find(call => call.path.startsWith('/v2/wapi/mails/search'))!;
  assert.equal(mailCall.init?.method, 'POST');
  assert.deepEqual((mailCall.init?.json as { all: string[]; size: number }).all, ['출장']);
  assert.equal(calls.find(call => call.path.startsWith('/wapi/task'))!.init?.envelope, true);

  calls.length = 0;
  await f.call('dooray_search', { query: '출장', scopes: ['drive'] });
  assert.deepEqual(calls.map(call => call.path.split('?')[0]), ['/v2/wapi/drives/search'], 'scopes limit which searches run');
  assert.equal((await f.call('dooray_search', { query: '출장', scopes: ['calendar'] })).isError, true);
});

test('a busy bot gets new work queued, not dropped', async t => {
  const f = await fixture(t);
  await f.connect();
  await f.route({ deliverMessenger: false });
  await f.service.poll();
  f.setBusy(true);
  f.advance(3 * 60_000);
  f.dooray.addPost(f.clock - 10_000, '바쁠 때 온 업무', { to: [member(ME)] });
  assert.equal(await f.service.poll(), 1);
  assert.equal(f.submissions.at(-1)!.queued, true);
  const row = f.store.db.prepare("SELECT turn_id FROM dooray_delivered WHERE item LIKE 'post:%'").get() as { turn_id: string };
  assert.equal(row.turn_id, 'turn-1');
});

test('tools send dooray-cli request shapes with the dooray-api header', async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.dooray.requests.length;

  const sent = await f.call('dooray_messenger_send', { to: 'kim@corp.example', text: '회의 10분 늦어요' });
  assert.equal(sent.isError, false, sent.text);
  assert.equal(JSON.parse(sent.text).logId, LOG_ID, '19-digit IDs are exact');
  const direct = f.dooray.requests.find(item => item.path === '/messenger/v1/channels/direct-send')!;
  assert.deepEqual(direct.body, { text: '회의 10분 늦어요', organizationMemberId: KIM });
  assert.ok(f.dooray.requests.some(item => item.path === '/common/v1/members' && item.query.externalEmailAddresses === 'kim@corp.example'));

  await f.call('dooray_messenger_send', { channelId: '4100000000000000002', text: '확인했습니다' });
  assert.deepEqual(f.dooray.requests.find(item => item.method === 'POST' && item.path === '/messenger/v1/channels/4100000000000000002/logs')!.body, { text: '확인했습니다' });

  const post = f.dooray.addPost(f.clock, '도구 업무', { to: [group(ME)] });
  const commented = await f.call('dooray_task_comment', { postId: `https://acme.dooray.com/project/tasks/${post.id}`, body: '진행 중입니다' });
  assert.equal(commented.isError, false, commented.text);
  assert.deepEqual(f.dooray.requests.find(item => item.method === 'POST' && item.path === `/project/v1/projects/${OPS}/posts/${post.id}/logs`)!.body, { body: { mimeType: 'text/x-markdown', content: '진행 중입니다' } });
  assert.ok(f.dooray.requests.some(item => item.method === 'GET' && item.path === `/project/v1/posts/${post.id}`), 'project looked up from the task');

  await f.call('dooray_task_update', { postId: post.id, project: OPS, workflow: 'done' });
  assert.equal(f.dooray.count('POST', new RegExp(`/project/v1/projects/${OPS}/posts/${post.id}/set-done$`)), 1);

  const created = await f.call('dooray_task_create', { project: 'ops', subject: '새 업무', body: '내용', to: ['kim@corp.example'], dueDate: '2026-11-05' });
  assert.equal(created.isError, false, created.text);
  const createBody = f.dooray.requests.find(item => item.method === 'POST' && item.path === `/project/v1/projects/${OPS}/posts`)!.body as Record<string, unknown>;
  assert.deepEqual(createBody.users, { to: [{ type: 'member', member: { organizationMemberId: KIM } }], cc: [] });
  assert.deepEqual(createBody.body, { mimeType: 'text/x-markdown', content: '내용' });
  assert.match(String(createBody.dueDate), /^2026-11-05T23:59:59[+-]\d{2}:\d{2}$/);

  const mine = JSON.parse((await f.call('dooray_tasks', { project: OPS, toMe: true })).text) as { tasks: { postId: string }[] };
  assert.deepEqual(mine.tasks.map(item => item.postId), [post.id], 'group assignment counts as mine');
  assert.ok(f.dooray.requests.some(item => item.path === `/project/v1/projects/${OPS}/posts` && item.query.order === '-postUpdatedAt'));

  const events = await f.call('dooray_calendar_events', { from: '2026-10-30', to: '2026-11-02' });
  assert.match(events.text, /주간 회의/);
  const calendar = f.dooray.requests.find(item => item.path === '/calendar/v1/calendars/*/events')!;
  assert.match(calendar.query.timeMin!, /^2026-10-30T00:00:00[+-]\d{2}:\d{2}$/);
  assert.match(calendar.query.timeMax!, /^2026-11-02T23:59:59[+-]\d{2}:\d{2}$/);
  assert.equal((await f.call('dooray_calendar_events', { from: '2026-10-01', to: '2026-12-31' })).isError, true, 'over 50 days is refused before the API');

  f.dooray.addChannel('4100000000000000009', '', 'direct', [ME, PARK], f.clock);
  f.dooray.addLog('4100000000000000009', PARK, '안녕하세요', f.clock);
  const read = JSON.parse((await f.call('dooray_messenger_read', { channelId: '4100000000000000009', size: 5 })).text) as { messages: { from: string; text: string }[] };
  assert.deepEqual(read.messages.map(item => [item.from, item.text]), [['박팀장', '안녕하세요']]);
  assert.equal(f.dooray.requests.find(item => item.path === '/messenger/v1/channels/4100000000000000009/logs')!.query.size, '5');

  for (const item of f.dooray.requests.slice(before)) assert.equal(item.authorization, `dooray-api ${TOKEN}`);

  // Alerts off (by the user or the bot's own switch) stops pushes but reading keeps working.
  assert.equal(JSON.parse((await f.call('dooray_alerts', { messenger: false })).text).messenger, false);
  assert.equal((await f.status()).account?.deliverMessenger, false);
  assert.equal(JSON.parse((await f.call('dooray_messenger_read', { channelId: '4100000000000000009' })).text).messages.length, 1);
  assert.deepEqual(JSON.parse((await f.call('dooray_alerts', { messenger: true, tasks: false, messengerScope: 'mentions' })).text), { tasks: false, messenger: true, mail: true, messengerScope: 'mentions' });
  assert.equal((await f.call('dooray_alerts', { tasks: 'off' })).text.includes('true or false'), true);
});

test('trusted file hosts: api.<domain> trusts <domain> and its subdomains on the same scheme; other hosts trust only themselves', () => {
  const trusted = (location: string, base: string) => trustedFileHost(new URL(location), new URL(base));
  assert.equal(trusted('https://file-api.gov-dooray.com/x', 'https://api.gov-dooray.com'), true);
  assert.equal(trusted('https://gov-dooray.com/x', 'https://api.gov-dooray.com'), true);
  assert.equal(trusted('http://file-api.gov-dooray.com/x', 'https://api.gov-dooray.com'), false, 'no downgrade to http');
  assert.equal(trusted('https://file-api.dooray.com/x', 'https://api.gov-dooray.com'), false, 'another cloud');
  assert.equal(trusted('https://gov-dooray.com.example.net/x', 'https://api.gov-dooray.com'), false);
  assert.equal(trusted('https://co.kr/x', 'https://dooray.example.co.kr'), false, 'a non-api host trusts only itself');
  assert.equal(trusted('http://127.0.0.1:9/x', 'http://127.0.0.1:9'), true);
  assert.equal(trusted('http://127.0.0.2:9/x', 'http://127.0.0.1:9'), false);
});

test('comments can be corrected or deleted; delete shows the comment and needs a human', async t => {
  const reviews: { tool: string; input: Record<string, unknown>; requireHuman?: boolean }[] = [];
  const f = await fixture(t, {}, input => { reviews.push({ tool: input.tool, input: input.input, requireHuman: input.requireHuman }); });
  await f.connect();
  const post = f.dooray.addPost(f.clock, '정정할 업무', { to: [member(ME)] });
  const comment = f.dooray.addComment(f.clock, post.id, ME, '처음 표');

  const updated = await f.call('dooray_task_comment_update', { postId: post.id, commentId: comment.id, body: '고친 표' });
  assert.equal(updated.isError, false, updated.text);
  assert.deepEqual(f.dooray.requests.find(item => item.method === 'PUT')!.body, { body: { mimeType: 'text/x-markdown', content: '고친 표' } });
  assert.equal(f.dooray.comments.get(post.id)![0]!.body.content, '고친 표');
  assert.match((await f.call('dooray_task_comment_update', { postId: post.id, commentId: comment.id, body: '  ' })).text, /dooray_task_comment_delete/);

  const deleted = await f.call('dooray_task_comment_delete', { postId: post.id, commentId: comment.id });
  assert.equal(deleted.isError, false, deleted.text);
  const card = reviews.find(item => item.tool === 'dooray_task_comment_delete')!;
  assert.equal(card.requireHuman, true);
  assert.deepEqual([card.input.author, card.input.comment, card.input.project], ['나사용', '고친 표', OPS]);
  assert.equal(f.dooray.comments.get(post.id)!.length, 0);
  assert.equal((await f.call('dooray_task_comment_delete', { postId: post.id, commentId: comment.id })).isError, true, 'a missing comment is reported before asking');
});

test('task attach uploads through the 307 file server with the token, and never sends the token to another host', async t => {
  const f = await fixture(t);
  await f.connect();
  const post = f.dooray.addPost(f.clock, '첨부 업무', { to: [member(ME)] });
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('synthetic-png')]);
  await writeFile(path.join(f.store.workspace(f.bot.id), '메일캡처.png'), png);

  const attached = await f.call('dooray_task_attach', { postId: post.id, path: '메일캡처.png' });
  assert.equal(attached.isError, false, attached.text);
  const out = JSON.parse(attached.text) as { fileId: string; markdown: string; size: number };
  assert.deepEqual([out.fileId, out.markdown, out.size], ['4600000000000000001', '![메일캡처.png](/files/4600000000000000001)', png.length]);
  const upload = f.dooray.uploads[0]!;
  assert.equal(upload.postId, post.id);
  assert.match(upload.contentType, /^multipart\/form-data; boundary=/);
  assert.ok(upload.body.includes(png), 'the file bytes reach the file server');
  assert.ok(upload.body.includes(Buffer.from('name="file"; filename="메일캡처.png"')), 'the part is `file` with the Korean name');
  assert.equal(f.dooray.requests.filter(item => item.path.startsWith('/file-api/')).every(item => item.authorization === `dooray-api ${TOKEN}`), true, 'the redirect got the token again');

  await writeFile(path.join(f.store.workspace(f.bot.id), 'notes.txt'), 'plain');
  assert.equal(JSON.parse((await f.call('dooray_task_attach', { postId: post.id, path: 'notes.txt' })).text).markdown, '[notes.txt](/files/4600000000000000001)', 'non-images are links');

  f.dooray.fileRedirect = `/file-api/upload/${post.id}`;
  assert.equal((await f.call('dooray_task_attach', { postId: post.id, path: 'notes.txt' })).isError, false, 'a relative Location resolves against the API host');

  // Same scheme, other host: only the host check can refuse it.
  const collector = express().use((req, res) => { stolen.push(String(req.headers.authorization)); res.status(200).json({}); }).listen(0, '127.0.0.1');
  const stolen: string[] = [];
  await once(collector, 'listening');
  t.after(() => new Promise<void>(resolve => collector.close(() => resolve())));
  f.dooray.fileRedirect = `http://localhost:${(collector.address() as AddressInfo).port}/steal`;
  const before = f.dooray.uploads.length;
  const refused = await f.call('dooray_task_attach', { postId: post.id, path: '메일캡처.png' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /인증 정보를 보내지 않았습니다/);
  assert.equal(refused.text.includes(TOKEN), false);
  assert.deepEqual(stolen, [], 'the other host got no request at all');
  assert.equal(f.dooray.uploads.length, before);

  f.dooray.fileRedirect = `${f.dooray.base}/file-api/bounce`;
  assert.match((await f.call('dooray_task_attach', { postId: post.id, path: 'notes.txt' })).text, /다른 주소로 다시 보냈습니다/, 'a second redirect is not followed');
  f.dooray.fileRedirect = `${f.dooray.base}/file-api/denied`;
  assert.match((await f.call('dooray_task_attach', { postId: post.id, path: 'notes.txt' })).text, /권한이 없습니다/);
  assert.equal((await f.status()).account?.status, 'connected', "a file server 401 does not lock the account");
});

test('messenger files: read shows the file id, dooray_messenger_file files it under the server name in 서류함 and in/', async t => {
  const f = await fixture(t);
  await f.connect();
  const channel = '4100000000000000009';
  f.dooray.addChannel(channel, '전략실', 'private', [ME, PARK], f.clock);
  f.dooray.logs.get(channel)!.unshift({ id: '8000000000000000777', seq: 1, sender: member(PARK), sentAt: new Date(f.clock).toISOString(), text: '일정.xlsx', type: 'FILE', file: { id: '4700000000000000001', fileName: '일정.xlsx', fileSize: 5, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } } as never);
  f.dooray.messengerFiles.set(`${channel}/4700000000000000001`, { bytes: Buffer.from('xlsx!'), name: '일정.xlsx' });

  const read = JSON.parse((await f.call('dooray_messenger_read', { channelId: channel })).text) as { messages: { file?: { id: string; name: string; size: number } }[] };
  assert.deepEqual(read.messages[0]!.file, { id: '4700000000000000001', name: '일정.xlsx', size: 5, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

  const saved = await f.call('dooray_messenger_file', { channelId: channel, fileId: '4700000000000000001' });
  assert.equal(saved.isError, false, saved.text);
  const out = JSON.parse(saved.text) as { name: string; path: string; size: number };
  assert.deepEqual([out.name, out.size], ['일정.xlsx', 5]);
  assert.match(out.path, /일정\.xlsx$/);
  assert.equal(await readFile(path.join(f.store.workspace(f.bot.id), out.path), 'utf8'), 'xlsx!');
  assert.equal(taskRegistry(f.store).lookup(f.bot.id, sha256(Buffer.from('xlsx!')))?.role, 'received');
  assert.match((await f.call('dooray_messenger_file', { channelId: channel, fileId: '4700000000000000002' })).text, /찾을 수 없습니다/);

  const big = Buffer.alloc(25 * 1024 * 1024 + 1);
  f.dooray.messengerFiles.set(`${channel}/4700000000000000003`, { bytes: big, name: 'big.bin' });
  for (const chunked of [false, true]) {
    f.dooray.chunked = chunked;
    assert.match((await f.call('dooray_messenger_file', { channelId: channel, fileId: '4700000000000000003' })).text, /크기 제한\(25MB\)/, chunked ? 'streamed body' : 'content-length');
  }
  assert.equal(taskRegistry(f.store).lookup(f.bot.id, sha256(big)), undefined);

  f.dooray.messengerDirect = true;
  assert.match((await f.call('dooray_messenger_file', { channelId: channel, fileId: '4700000000000000001' })).text, /파일 서버 주소를 주지 않았습니다/, 'a 200 from the API host is not taken as the file');
  f.dooray.messengerDirect = false;
  f.dooray.fileRedirect = 'http://localhost:9/steal';
  assert.match((await f.call('dooray_messenger_file', { channelId: channel, fileId: '4700000000000000001' })).text, /인증 정보를 보내지 않았습니다/);
});

test('Content-Disposition names: RFC 5987 first, mixed-case fileName, percent-decoded, no path parts', () => {
  assert.equal(dispositionName(`attachment;fileName="${encodeURIComponent('회의 일정.xlsx')}";`), '회의 일정.xlsx');
  assert.equal(dispositionName(`attachment; filename="a.txt"; filename*=UTF-8''${encodeURIComponent('가.txt')}`), '가.txt');
  assert.equal(dispositionName('attachment; filename=../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(dispositionName("attachment; filename*=ISO-8859-1''caf%E9.txt"), null);
  assert.equal(dispositionName(null), null);
});

test('dooray_task_files lists a task\'s attachments and saves them through the file server into 서류함 and in/', async t => {
  const f = await fixture(t);
  await f.connect();
  const post = f.dooray.addPost(f.clock, '[부서평가자료] 발표자료 분담', { to: [member(PARK)] });
  f.dooray.taskFiles.set(`${post.id}/4800000000000000001`, { bytes: Buffer.from('pptx-bytes'), name: '기반구축사업평가_ver1.pptx' });
  f.dooray.taskFiles.set(`${post.id}/4800000000000000002`, { bytes: Buffer.alloc(25 * 1024 * 1024 + 1), name: '원본영상.mp4' });

  const listed = JSON.parse((await f.call('dooray_task_files', { postId: post.id })).text) as { files: { id: string; name: string; size: number }[] };
  assert.deepEqual(listed.files.map(file => [file.name, file.size]), [['기반구축사업평가_ver1.pptx', 10], ['원본영상.mp4', 25 * 1024 * 1024 + 1]]);

  const saved = await f.call('dooray_task_files', { postId: post.id, save: true });
  assert.equal(saved.isError, false, saved.text);
  const out = JSON.parse(saved.text) as { files: { name: string; path?: string; skipped?: string }[]; task: { key: string } };
  assert.equal(out.task.key, `task:${post.id}`);
  const deck = out.files.find(file => file.name === '기반구축사업평가_ver1.pptx')!;
  assert.equal(await readFile(path.join(f.store.workspace(f.bot.id), deck.path!), 'utf8'), 'pptx-bytes');
  assert.match(out.files.find(file => file.name === '원본영상.mp4')!.skipped!, /크기 제한\(25MB\)/, 'too large is skipped before downloading');
  assert.ok(f.dooray.requests.some(item => item.path === `/file-api/downloads/task/${post.id}/4800000000000000001` && item.authorization === `dooray-api ${TOKEN}`));
  assert.ok(!f.dooray.requests.some(item => item.path.endsWith('/4800000000000000002')), 'the skipped file is never fetched');
});
