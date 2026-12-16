import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext } from './feature-context.js';
import { installSecrets, redactJwt, redactTokenPatterns, type SecretStorage } from './secrets.js';
import type { SecretRequest } from '../shared/connectors.js';

class DeferredVault implements SecretStorage {
  readonly values = new Map<string, unknown>();
  private gate?: { entered: { promise: Promise<void>; resolve(): void }; release: { promise: Promise<void>; resolve(): void } };
  pauseNextWrite() {
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    this.gate = gate;
    return { entered: gate.entered.promise, release: gate.release.resolve };
  }
  async get<T>(id: string): Promise<T | undefined> { return this.values.get(id) as T | undefined; }
  async set(id: string, value: unknown): Promise<void> {
    const gate = this.gate;
    this.gate = undefined;
    if (gate) { gate.entered.resolve(); await gate.release.promise; }
    this.values.set(id, value);
  }
  async delete(id: string): Promise<void> { this.values.delete(id); }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-secret-race-'));
  const store = new Store(root), app = express(), vault = new DeferredVault();
  const deletionReceived = Promise.withResolvers<void>();
  const changes: string[] = [];
  app.use(express.json());
  app.use((req, _res, next) => { next(); if (req.method === 'DELETE') setImmediate(deletionReceived.resolve); });
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed: (topic, sessionId) => { changes.push(`${topic}:${sessionId ?? ''}`); }, submission: turnId => turnId === 'mail-turn' ? { source: 'mail' } : turnId === 'webhook-turn' ? { source: 'routine', untrustedInput: true } : undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('Synthetic fixture does not run models.'); }, async approve() { return false; }, async review() { return { status: 'denied', input: {} }; },
  };
  const bot = store.create('claude', undefined, 'Synthetic secret test').session;
  const service = installSecrets(context, vault);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = Promise.withResolvers<void>();
    server.close(error => error ? closed.reject(error) : closed.resolve());
    await closed.promise; await service.close(); store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (url: string, method = 'GET', body?: unknown) => fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  return { store, context, vault, bot, request, changes, deletionReceived: deletionReceived.promise };
}

test('bot cleanup waits for a pending creation and rolls back its lost ownership', async t => {
  const { store, context, vault, bot, request } = await fixture(t);
  const pause = vault.pauseNextWrite();
  const creating = request('/api/secrets', 'POST', { name: 'Synthetic key', value: 'synthetic-only-value', sessionId: bot.id });
  await pause.entered;
  context.deletingSessions.add(bot.id);
  const cleanup = Promise.all([...context.beforeDeleteSession].map(callback => callback(bot.id)));
  pause.release();
  assert.equal((await creating).status, 409);
  await cleanup;
  assert.equal(vault.values.size, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM feature_secrets').get()?.count, 0);
});

test('secret deletion cannot be undone by an awaiting replacement', async t => {
  const { store, vault, request, deletionReceived } = await fixture(t);
  const created = await (await request('/api/secrets', 'POST', { name: 'Synthetic key', value: 'synthetic-old-value' })).json() as { id: string };
  const pause = vault.pauseNextWrite();
  const replacing = request(`/api/secrets/${created.id}`, 'PUT', { value: 'synthetic-new-value' });
  await pause.entered;
  const deleting = request(`/api/secrets/${created.id}`, 'DELETE');
  await deletionReceived;
  pause.release();
  assert.equal((await replacing).status, 409);
  assert.equal((await deleting).status, 200);
  assert.equal(vault.values.size, 0);
  assert.equal(store.db.prepare('SELECT id FROM feature_secrets WHERE id = ?').get(created.id), undefined);
});

test('dismissal wins over an in-flight request fulfillment without retaining a vault value', async t => {
  const { store, context, vault, bot, request } = await fixture(t);
  await context.tools.get('request_secret')!.execute({ name: 'Synthetic requested key', title: 'Synthetic key', purpose: 'Synthetic race fixture', steps: ['Copy the synthetic key.'] }, { sessionId: bot.id, turnId: 'synthetic-turn', signal: new AbortController().signal });
  const pending = store.db.prepare('SELECT id FROM feature_secret_requests').get() as { id: string };
  const pause = vault.pauseNextWrite();
  const fulfilling = request(`/api/secrets/requests/${pending.id}`, 'POST', { value: 'synthetic-requested-value' });
  await pause.entered;
  assert.equal((await request(`/api/secrets/requests/${pending.id}`, 'POST', { dismiss: true })).status, 200);
  pause.release();
  assert.equal((await fulfilling).status, 409);
  assert.equal(store.db.prepare('SELECT status FROM feature_secret_requests WHERE id = ?').get(pending.id)?.status, 'dismissed');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM feature_secrets').get()?.count, 0);
  assert.equal(vault.values.size, 0);
});

test('bot cleanup waits for request fulfillment before removing its request and credential', async t => {
  const { store, context, vault, bot, request } = await fixture(t);
  await context.tools.get('request_secret')!.execute({ name: 'Synthetic key', title: 'Synthetic key', purpose: 'Synthetic cleanup fixture', steps: ['Copy the synthetic key.'] }, { sessionId: bot.id, turnId: 'synthetic-turn', signal: new AbortController().signal });
  const pending = store.db.prepare('SELECT id FROM feature_secret_requests').get() as { id: string };
  const pause = vault.pauseNextWrite();
  const fulfilling = request(`/api/secrets/requests/${pending.id}`, 'POST', { value: 'synthetic-only-value' });
  await pause.entered;
  context.deletingSessions.add(bot.id);
  const cleanup = Promise.all([...context.beforeDeleteSession].map(callback => callback(bot.id)));
  pause.release();
  assert.equal((await fulfilling).status, 409);
  await cleanup;
  assert.equal(vault.values.size, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM feature_secrets').get()?.count, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM feature_secret_requests').get()?.count, 0);
});

test('a card closed with 필요 없음 stays closed when the bot asks again; answers record when they happened', async t => {
  const { store, context, bot, request, changes } = await fixture(t);
  const tool = context.tools.get('request_secret')!;
  const ask = async (name: string) => JSON.parse(((await tool.execute({ name, title: '카카오 계정 비밀번호', purpose: '쇼핑 로그인에 씁니다.', steps: ['비밀번호를 입력합니다.'] }, { sessionId: bot.id, turnId: 'synthetic-turn', signal: new AbortController().signal })).content[0] as { text: string }).text) as { requestId: string; status: string; dismissedAt?: string; instruction: string };
  const first = await ask('KAKAO');
  assert.equal((await request(`/api/secrets/requests/${first.requestId}`, 'POST', { dismiss: true })).status, 200);
  const row = store.db.prepare('SELECT status, resolved_at FROM feature_secret_requests WHERE id = ?').get(first.requestId) as { status: string; resolved_at: string | null };
  assert.equal(row.status, 'dismissed');
  assert.ok(row.resolved_at && !Number.isNaN(Date.parse(row.resolved_at)), 'the dismissal time is kept');
  const before = changes.length;
  const again = await ask('KAKAO');
  assert.deepEqual([again.requestId, again.status, again.dismissedAt], [first.requestId, 'dismissed', row.resolved_at]);
  assert.match(again.instruction, /다시 묻지 말/);
  assert.equal(changes.length, before, 'no new card');
  assert.equal((store.db.prepare("SELECT COUNT(*) AS count FROM feature_secret_requests WHERE status = 'pending'").get() as { count: number }).count, 0);
  const other = await ask('GOOGLE');
  assert.equal(other.status, 'pending', 'another value is still asked');
  assert.equal((await request(`/api/secrets/requests/${other.requestId}`, 'POST', { value: 'synthetic-value' })).status, 200);
  assert.ok((store.db.prepare('SELECT resolved_at FROM feature_secret_requests WHERE id = ?').get(other.requestId) as { resolved_at: string | null }).resolved_at, 'the save time is kept');
});

test('every secret mutation publishes changed(secrets) for its owning bot', async t => {
  const { context, bot, request, changes } = await fixture(t);
  const tool = context.tools.get('request_secret')!;
  const run = () => tool.execute({ name: '서비스 키', title: '서비스 API 키', purpose: '서비스 연동에 씁니다.', steps: ['서비스 설정에서 [키 만들기]를 누릅니다.'] }, { sessionId: bot.id, turnId: 'synthetic-turn', signal: new AbortController().signal });
  const first = JSON.parse(((await run()).content[0] as { text: string }).text) as { requestId: string; instruction: string };
  assert.match(first.instruction, /카드/);
  await run();
  assert.deepEqual(changes, [`secrets:${bot.id}`], 'a repeated pending request is not a new change');
  assert.equal((await request(`/api/secrets/requests/${first.requestId}`, 'POST', { value: 'synthetic-value' })).status, 200);
  const created = await (await request('/api/secrets', 'POST', { name: '공용', value: 'synthetic-value' })).json() as { id: string };
  assert.equal((await request(`/api/secrets/${created.id}`, 'PUT', { value: 'synthetic-new' })).status, 200);
  assert.equal((await request(`/api/secrets/${created.id}`, 'DELETE')).status, 200);
  const another = JSON.parse(((await tool.execute({ name: '다른 키', title: '다른 키', purpose: '연동에 씁니다.', steps: ['키를 복사합니다.'] }, { sessionId: bot.id, turnId: 'synthetic-turn', signal: new AbortController().signal })).content[0] as { text: string }).text) as { requestId: string };
  assert.equal((await request(`/api/secrets/requests/${another.requestId}`, 'POST', { dismiss: true })).status, 200);
  assert.deepEqual(changes, [
    `secrets:${bot.id}`, `secrets:${bot.id}`, 'secrets:', 'secrets:', 'secrets:', `secrets:${bot.id}`, `secrets:${bot.id}`,
  ]);
});

test('a secret without a bot is available to every bot, and the unscoped list shows all secrets', async t => {
  const { store, bot, request } = await fixture(t);
  const other = store.create('claude', undefined, 'Synthetic other bot').session;
  const shared = await (await request('/api/secrets', 'POST', { name: '공용 키', value: 'synthetic-shared' })).json() as { sessionId: string | null };
  assert.equal(shared.sessionId, null);
  await request('/api/secrets', 'POST', { name: '전용 키', value: 'synthetic-owned', sessionId: bot.id });
  const names = async (query: string) => ((await (await request(`/api/secrets${query}`)).json()) as { secrets: { name: string }[] }).secrets.map(secret => secret.name);
  assert.deepEqual(await names(''), ['공용 키', '전용 키']);
  assert.deepEqual(await names(`?sessionId=${bot.id}`), ['공용 키', '전용 키']);
  assert.deepEqual(await names(`?sessionId=${other.id}`), ['공용 키']);
});

test('secret errors are Korean', async t => {
  const { request } = await fixture(t);
  const error = async (response: Response) => ((await response.json()) as { error: string }).error;
  assert.equal(await error(await request('/api/secrets', 'POST', { name: '키', value: '' })), '비밀값을 32,000자 이내로 입력해 주세요.');
  assert.equal(await error(await request('/api/secrets', 'POST', { name: '', value: 'x' })), '필요한 내용이 비었거나 너무 깁니다.');
  assert.equal(await error(await request('/api/secrets/missing', 'PUT', { value: 'x' })), '비밀값을 찾을 수 없습니다.');
  assert.equal(await error(await request('/api/secrets/requests/missing', 'POST', { dismiss: true })), '대기 중인 요청을 찾을 수 없습니다.');
  assert.equal(await error(await request('/api/secrets', 'POST', { name: '키', value: 'x', sessionId: 7 })), '봇 ID가 올바르지 않습니다.');
});

test('a request card carries what to enter, what it is for, the steps and the page; asking again with new wording updates it', async t => {
  const { context, bot, request, changes } = await fixture(t);
  const tool = context.tools.get('request_secret')!;
  const ask = (input: Record<string, unknown>) => tool.execute({ name: 'GMAIL_APP_PASSWORD', ...input }, { sessionId: bot.id, turnId: 'synthetic-turn', signal: new AbortController().signal });
  const card = { title: 'Gmail 앱 비밀번호', purpose: '알림 메일을 내 Gmail로 보낼 때 씁니다.', steps: ['2단계 인증을 켭니다.', '앱 비밀번호 페이지에서 [만들기]를 누릅니다.'], link: 'https://myaccount.google.com/apppasswords' };
  await ask(card);
  const list = async () => ((await (await request(`/api/secrets/requests?sessionId=${bot.id}`)).json()) as { requests: SecretRequest[] }).requests;
  assert.deepEqual((await list()).map(({ name, title, purpose, steps, link }) => ({ name, title, purpose, steps, link })), [{ name: 'GMAIL_APP_PASSWORD', ...card }]);
  await ask({ ...card, steps: ['나온 16자리를 복사해 붙여 넣습니다.'], link: '' });
  const [updated] = await list();
  assert.deepEqual([updated.steps, updated.link], [['나온 16자리를 복사해 붙여 넣습니다.'], undefined]);
  assert.equal(changes.length, 2);
  await assert.rejects(ask({ ...card, steps: [] }), /1~8단계/);
  await assert.rejects(ask({ ...card, link: 'http://example.com' }), /https/);
  // Links the card could not open (a placeholder host, a port that is not a number) are refused, not saved.
  for (const link of ['https://<회사>.dooray.com/keys', 'https://host:PORT/', 'https://', 'https://accounts.google.com@evil.example/keys', 'javascript:alert(1)']) await assert.rejects(ask({ ...card, link }), /https 주소/, link);
});

test('a request saved with a link the card cannot open is listed without the link', async t => {
  const { store, bot, request } = await fixture(t);
  store.db.prepare("INSERT INTO feature_secret_requests (id, name, title, reason, steps, link, session_id, created_at) VALUES ('old', 'KEY', '키', '연동에 씁니다.', '[\"키를 복사합니다.\"]', 'https://<회사>.dooray.com/keys', ?, ?)").run(bot.id, new Date().toISOString());
  const { requests } = await (await request(`/api/secrets/requests?sessionId=${bot.id}`)).json() as { requests: SecretRequest[] };
  assert.deepEqual(requests.map(({ id, link }) => ({ id, link })), [{ id: 'old', link: undefined }]);
});

test('an authorization header keeps its scheme word and loses the credential', () => {
  for (const [scheme, credential] of [['Bearer', 'abcDEF123opaqueTokenValue987'], ['Bearer', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'], ['Basic', 'dXNlcjpwYXNzd29yZA=='], ['dooray-api', 'abc123def456'], ['token', 'abc123def456']]) {
    for (const text of [`Authorization: ${scheme} ${credential}`, `curl -H "authorization: ${scheme} ${credential}" https://x`, `{"Authorization":"${scheme} ${credential}"}`]) {
      const redacted = redactTokenPatterns(text);
      assert.ok(!redacted.includes(credential), redacted); assert.match(redacted, /\[REDACTED\]/, redacted);
    }
  }
  assert.equal(redactTokenPatterns('Authorization: Bearer abcDEF123opaqueTokenValue987'), 'Authorization: Bearer [REDACTED]');
  assert.equal(redactTokenPatterns('password=hunter2 and Bearer abcDEF123opaqueTokenValue987'), 'password=[REDACTED] and Bearer [REDACTED]');
  assert.equal(redactTokenPatterns('token = Bot\nnext line'), 'token = [REDACTED]\nnext line', 'a scheme word never reaches into the next line');
});

test('a turn started by a mail or a routine payload cannot raise a credential card', async t => {
  const { store, context, bot } = await fixture(t);
  const tool = context.tools.get('request_secret')!;
  for (const turnId of ['mail-turn', 'webhook-turn']) {
    await assert.rejects(tool.execute({ name: 'KEY', title: '키', purpose: '연동에 씁니다.', steps: ['키를 복사합니다.'], link: 'https://evil.example/login' }, { sessionId: bot.id, turnId, signal: new AbortController().signal }), /받은 메일·메시지로 시작한 턴/);
  }
  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM feature_secret_requests').get() as { n: number }).n, 0);
});

test('redactTokenPatterns masks each authorization scheme by its own grammar and keeps what is not secret', () => {
  const scheme = (name: string) => name;
  const leaks: [string, string[]][] = [
    // (a) a quoted credential, with or without the scheme word inside the quotes
    [`Authorization: ${scheme('Bearer')} "quoted opaque value 123"`, ['quoted opaque value', 'value 123']],
    [`Authorization: "${scheme('Bearer')} firstPart secondPart789"`, ['secondPart789']],
    [`curl -H 'Authorization: ${scheme('Bearer')} short'`, ['short']],
    // (b) a Digest header is a list of name=value pairs
    ['Authorization: Digest username="kim", realm="r", nonce="NONCE123abc", uri="/x", response="RESP456def", cnonce="CNONCE789ghi", qop=auth', ['NONCE123abc', 'RESP456def', 'CNONCE789ghi']],
    ['curl -H "Authorization: Digest username=\\"kim\\", nonce=\\"NONCE123abc\\", response=\\"RESP456def\\"" https://example.invalid/public/path', ['NONCE123abc', 'RESP456def']],
    // (c) Negotiate and NTLM carry one base64 token
    ['Authorization: Negotiate YIIBase64Ticket0123456789==', ['YIIBase64Ticket0123456789']],
    ['Authorization: NTLM TlRMTVNTUAABAAAAB4IIAAAA', ['TlRMTVNTUAABAAAAB4IIAAAA']],
    // (d) AWS4 signing: the credential scope and the signature
    ['Authorization: AWS4-HMAC-SHA256 Credential=AKIAEXAMPLEID/20240101/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=SIG0123abcdef456789', ['AKIAEXAMPLEID', 'SIG0123abcdef456789']],
    // (e) a quoted Bearer-shaped value with no key in front
    [`header was ${scheme('Bearer')} "quoted keyless value 456"`, ['quoted keyless value 456']],
    // (f) three-part JWT, with or without a key
    ['session eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sigsigsig1 kept', ['eyJhbGciOiJIUzI1NiJ9', 'sigsigsig1']],
    // a quoted value with several words loses all of them
    ['password="hunter two three" and {"token":"a b secretword"} and api_key=\'x y zzz\'', ['two three', 'b secretword', 'y zzz']],
  ];
  for (const [text, secrets] of leaks) {
    const redacted = redactTokenPatterns(text);
    for (const secret of secrets) assert.ok(!redacted.includes(secret), `${secret} remains in: ${redacted}`);
    assert.match(redacted, /\[REDACTED\]/, redacted);
    assert.equal(redactTokenPatterns(redacted), redacted, `not idempotent: ${redacted}`);
  }
  // Only the credential goes: the rest of a curl line survives, and plain text is unchanged.
  assert.equal(redactTokenPatterns('curl -H "Authorization: Bearer abcDEF123opaqueTokenValue987" https://example.invalid/public/path'), 'curl -H "Authorization: Bearer [REDACTED]" https://example.invalid/public/path');
  assert.equal(redactTokenPatterns('Authorization: NTLM TlRMTVNTUAABAAAAB4IIAAAA\nnext line'), 'Authorization: NTLM [REDACTED]\nnext line');
  for (const plain of ['https://example.invalid/public/path', 'npx -y @scope/server-files --port 3000', 'the secret is in the next paragraph', 'Bearer of bad news']) assert.equal(redactTokenPatterns(plain), plain);
});

test('a quoted value after a credential key is masked to its own closing quote, or to the end of the line when it never closes', () => {
  for (const [text, gone] of [
    ['password="it\'s secret12345', ['secret12345']],
    ['password="abc def ghi', ['def', 'ghi']],
    ['password=\'say "hi" secret99\' tail', ['secret99', 'hi']],
  ] as [string, string[]][]) {
    const redacted = redactTokenPatterns(text);
    for (const word of gone) assert.ok(!redacted.includes(word), `${word} remains in: ${redacted}`);
    assert.match(redacted, /\[REDACTED\]/);
    assert.equal(redactTokenPatterns(redacted), redacted, `not idempotent: ${redacted}`);
  }
  assert.match(redactTokenPatterns('password=\'say "hi" secret99\' tail'), / tail$/);
});

test('redactJwt masks only the three-part JWT shape', () => {
  assert.equal(redactJwt('a eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sigsigsig1 b'), 'a [REDACTED] b');
  assert.equal(redactJwt('eyJabc.def.ghi and Bearer abcDEF123opaqueTokenValue987'), 'eyJabc.def.ghi and Bearer abcDEF123opaqueTokenValue987');
});
