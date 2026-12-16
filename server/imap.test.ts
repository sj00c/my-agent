import { setTimeout as sleep } from 'node:timers/promises';
import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { simpleParser } from 'mailparser';
import { Store } from './store.js';
import { FeatureError, type ApprovalInput, type FeatureContext, type ReviewResult, type SubmitOptions } from './feature-context.js';
import { installAutomation } from './automation.js';
import { installEvents } from './events.js';
import { installMailOwners } from './mail-owners.js';
import { installInitiative } from './initiative.js';
import { failure, installImap, LOGIN_FAILED, TLS_ONLY, type ImapOptions, type ImapService } from './imap.js';
import { createToolBridge } from './tool-bridge.js';
import { taskRegistry } from './tasks.js';
import { classifyTool } from './tool-groups.js';
import { savesReply } from './mail-turn.js';
import { MAIL_BOT_TITLE } from './product.js';
import type { SecretStorage } from './secrets.js';
import type { ImapAccountInfo, ImapStatus } from '../shared/imap.js';
import type { EventPayload, SessionEvent } from '../shared/types.js';

const USER = 'alice@example.com';
const PASSWORD = 'p@ss-S3cret!imap';

class MemoryVault implements SecretStorage {
  readonly values = new Map<string, unknown>();
  async get<T>(id: string): Promise<T | undefined> { return this.values.get(id) as T | undefined; }
  async set(id: string, value: unknown): Promise<void> { this.values.set(id, structuredClone(value)); }
  async delete(id: string): Promise<void> { this.values.delete(id); }
}

// ---------- A self-signed certificate for 127.0.0.1, made once for the file ----------

const run = promisify(execFile);
let materialDir: string | undefined;
let material: Promise<{ key: string; cert: string }> | undefined;
function certificate() {
  material ??= (async () => {
    materialDir = await mkdtemp(path.join(tmpdir(), 'my-bot-imap-cert-'));
    await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(materialDir, 'key.pem'), '-out', path.join(materialDir, 'cert.pem'), '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost']);
    return { key: await readFile(path.join(materialDir, 'key.pem'), 'utf8'), cert: await readFile(path.join(materialDir, 'cert.pem'), 'utf8') };
  })();
  return material;
}
after(async () => { if (materialDir) await rm(materialDir, { recursive: true, force: true }); });

// ---------- A small IMAPS server: enough IMAP for imapflow ----------

/** One part of a multipart mail: text, or a file (`data` is the file; the server sends it base64). `declaredSize` is what the structure claims; such a part has no content to send. */
interface FakePart { type: string; text?: string; filename?: string; data?: Buffer; declaredSize?: number }
interface FakeMail { parts?: FakePart[]; uid: number; raw: string; flags: Set<string>; date: Date; from: { name?: string; address: string }; subject: string; messageId: string }
interface MailOptions { receivedAt?: Date; from?: { name?: string; address: string }; automated?: boolean; body?: string; extraRaw?: (boundary: string) => string; raw?: string; headers?: string[]; parts?: FakePart[] }

const quoted = (value: string) => `"${value.replace(/["\\]/g, '\\$&')}"`;
/** A quoted string for ASCII text, a literal for anything else. */
const imapString = (value: string): Buffer => /^[\x20-\x7e]*$/.test(value) ? Buffer.from(quoted(value)) : Buffer.concat([Buffer.from(`{${Buffer.byteLength(value)}}\r\n`), Buffer.from(value)]);
const imapAddress = (value: { name?: string; address: string }) => {
  const [mailbox, host] = value.address.split('@') as [string, string];
  return Buffer.concat([Buffer.from('(('), value.name ? imapString(value.name) : Buffer.from('NIL'), Buffer.from(` NIL ${quoted(mailbox)} ${quoted(host)}))`)]);
};
const base64Lines = (data: Buffer) => (data.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
const encodedPart = (part: FakePart): Buffer => part.data ? Buffer.from(base64Lines(part.data)) : Buffer.from(part.text ?? '');
const partSize = (part: FakePart) => part.declaredSize ?? encodedPart(part).length;
const partMime = (part: FakePart) => part.data || part.declaredSize !== undefined
  ? `Content-Type: ${part.type}${part.filename ? `; name="${part.filename}"` : ''}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment${part.filename ? `; filename="${part.filename}"` : ''}\r\n\r\n`
  : `Content-Type: ${part.type}; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n`;
/** BODYSTRUCTURE of a mail: its parts, or one text part for a mail written whole. */
function bodyStructure(mail: FakeMail): string {
  const text = (size: number, lines: number) => `("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" ${size} ${lines})`;
  if (!mail.parts) { const body = mail.raw.slice(mail.raw.indexOf('\r\n\r\n') + 4); return text(Buffer.byteLength(body), body.split('\r\n').length); }
  const nodes = mail.parts.map(part => {
    const [type, subtype] = part.type.toUpperCase().split('/') as [string, string];
    if (!part.data && part.declaredSize === undefined) return text(partSize(part), 1);
    const name = part.filename ? imapString(part.filename).toString('utf8') : 'NIL';
    return `("${type}" "${subtype}" ${part.filename ? `("NAME" ${name})` : 'NIL'} NIL NIL "BASE64" ${partSize(part)} NIL ("ATTACHMENT" ${part.filename ? `("FILENAME" ${name})` : 'NIL'}) NIL)`;
  });
  return `(${nodes.join('')} "MIXED" ("BOUNDARY" "b") NIL NIL)`;
}
const internalDate = (date: Date) => {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(date.getUTCDate())}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} +0000`;
};

class FakeImap {
  server!: tls.Server;
  port = 0;
  readonly users = new Map<string, string>([[USER, PASSWORD]]);
  uidValidity = 1000;
  uidNext = 1;
  hasDrafts = true;
  /** Response lines (after `NO `) for the next LOGINs, one per attempt, before the real check applies. */
  loginRefusals: string[] = [];
  readonly mails = new Map<number, FakeMail>();
  /** Every command line received (LOGIN's arguments masked). */
  commands: string[] = [];
  connections = 0;
  logins: { user: string; ok: boolean }[] = [];
  appended: { folder: string; flags: string[]; raw: string }[] = [];
  fetches: { range: string; items: string; uids: number[] }[] = [];
  /** Every body part (`<uid>:<part>`) a client asked for by number. */
  partReads: string[] = [];
  /** Every UID SEARCH range. */
  searches: string[] = [];
  sockets = new Set<tls.TLSSocket>();

  constructor(private readonly tlsOptions: { key: string; cert: string }) {}
  async listen(): Promise<void> {
    this.server = tls.createServer(this.tlsOptions, socket => this.serve(socket));
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    this.port = (this.server.address() as AddressInfo).port;
  }
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    if (!this.server.listening) return;
    const closed = Promise.withResolvers<void>();
    this.server.close(error => error ? closed.reject(error) : closed.resolve());
    await closed.promise;
  }
  addMail(subject: string, options: MailOptions = {}): number {
    const uid = this.uidNext++;
    const from = options.from ?? { name: 'Carol', address: 'carol@example.com' };
    const messageId = `<m${this.uidValidity}-${uid}@example.com>`;
    const raw = options.parts ? [
      `From: ${from.name ? `${from.name} <${from.address}>` : from.address}`, `To: ${USER}`, `Subject: ${subject}`, 'Date: Wed, 28 Oct 2026 09:00:00 +0900', `Message-ID: ${messageId}`,
      ...(options.headers ?? []), 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"', '',
      ...options.parts.flatMap(part => ['--b', partMime(part).trimEnd(), '', part.declaredSize !== undefined ? '' : encodedPart(part).toString('utf8')]), '--b--', '',
    ].join('\r\n') : options.raw ?? [
      `From: ${from.name ? `${from.name} <${from.address}>` : from.address}`, `To: ${USER}`, `Subject: ${subject}`, 'Date: Wed, 28 Oct 2026 09:00:00 +0900', `Message-ID: ${messageId}`,
      ...(options.automated ? ['Auto-Submitted: auto-replied'] : []), ...(options.headers ?? []),
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', '', options.body ?? `Body of ${subject}`, '',
    ].join('\r\n');
    this.mails.set(uid, { parts: options.parts, uid, raw, flags: new Set(), date: options.receivedAt ?? new Date(), from, subject, messageId });
    return uid;
  }
  /** The mailbox was rebuilt: new UIDVALIDITY, numbering starts again. */
  reset(uidValidity: number, uidNext = 1): void { this.uidValidity = uidValidity; this.uidNext = uidNext; this.mails.clear(); }
  get seenFlagged(): number { return [...this.mails.values()].filter(mail => mail.flags.size).length; }

  private serve(socket: tls.TLSSocket): void {
    this.connections++;
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffer: Buffer = Buffer.alloc(0);
    let appending: { tag: string; folder: string; flags: string[]; need: number } | null = null;
    let user: string | null = null;
    const send = (text: string | Buffer) => socket.write(text);
    const pump = () => {
      for (;;) {
        if (appending) {
          if (buffer.length < appending.need + 2) return;
          const { tag, folder, flags, need } = appending;
          this.appended.push({ folder, flags, raw: buffer.subarray(0, need).toString('utf8') });
          buffer = buffer.subarray(need + 2);
          appending = null;
          send(`${tag} OK [APPENDUID ${this.uidValidity} ${900 + this.appended.length}] APPEND completed\r\n`);
          continue;
        }
        const end = buffer.indexOf('\r\n');
        if (end < 0) return;
        const line = buffer.subarray(0, end).toString('utf8');
        buffer = buffer.subarray(end + 2);
        const parsed = /^(\S+) (\S+)(?: (.*))?$/.exec(line);
        if (!parsed) { send('* BAD parse\r\n'); continue; }
        const [, tag, command, rest = ''] = parsed as unknown as [string, string, string, string | undefined];
        this.commands.push(command.toUpperCase() === 'LOGIN' ? `${tag} LOGIN ***` : line);
        const result = this.handle(tag, command.toUpperCase(), rest, { user: () => user, login: name => { user = name; }, send, socket, append: next => { appending = next; } });
        if (result === 'end') return;
      }
    };
    socket.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); pump(); });
    send('* OK IMAP4rev1 fake ready\r\n');
  }
  private handle(tag: string, command: string, rest: string, io: { user(): string | null; login(name: string): void; send(text: string | Buffer): void; socket: tls.TLSSocket; append(next: { tag: string; folder: string; flags: string[]; need: number }): void }): 'end' | undefined {
    const { send } = io;
    switch (command) {
      case 'CAPABILITY': send(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAPABILITY completed\r\n`); return;
      case 'NOOP': send(`${tag} OK NOOP completed\r\n`); return;
      case 'LOGOUT': send(`* BYE logging out\r\n${tag} OK LOGOUT completed\r\n`); io.socket.end(); return 'end';
      case 'LOGIN': {
        const [name, pass] = [...rest.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map(match => (match[1] ?? match[2] ?? '').replace(/\\(.)/g, '$1'));
        const ok = !!name && this.users.get(name) === pass;
        const refusal = this.loginRefusals.shift();
        if (refusal) { this.logins.push({ user: name ?? '', ok: false }); send(`${tag} NO ${refusal}\r\n`); return; }
        this.logins.push({ user: name ?? '', ok });
        if (!ok) { send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`); return; }
        io.login(name!);
        send(`${tag} OK [CAPABILITY IMAP4rev1] LOGIN completed\r\n`);
        return;
      }
      case 'LIST': {
        if (!io.user()) { send(`${tag} NO login first\r\n`); return; }
        const [reference = '', pattern = ''] = [...rest.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map(match => match[1] ?? match[2] ?? '');
        if (pattern === '') send('* LIST (\\Noselect) "/" ""\r\n');
        else if (reference === '' && /^[*%]$|^INBOX$/.test(pattern)) {
          send(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n`);
          if (this.hasDrafts && pattern !== 'INBOX') send(`* LIST (\\HasNoChildren \\Drafts) "/" "Drafts"\r\n`);
        }
        send(`${tag} OK LIST completed\r\n`);
        return;
      }
      case 'SELECT': case 'EXAMINE': {
        if (!io.user()) { send(`${tag} NO login first\r\n`); return; }
        if (rest.replace(/"/g, '').toUpperCase() !== 'INBOX') { send(`${tag} NO [NONEXISTENT] Unknown Mailbox\r\n`); return; }
        send([`* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)`, `* ${this.mails.size} EXISTS`, '* 0 RECENT', `* OK [UIDVALIDITY ${this.uidValidity}] UIDs valid`, `* OK [UIDNEXT ${this.uidNext}] Predicted next UID`,
          `${tag} OK [${command === 'EXAMINE' ? 'READ-ONLY' : 'READ-WRITE'}] ${command} completed\r\n`].join('\r\n'));
        return;
      }
      case 'UID': this.uid(tag, rest, send); return;
      case 'APPEND': {
        const parsed = /^"?([^"\s]+)"?(?: \(([^)]*)\))?(?: "[^"]*")? \{(\d+)\+?\}$/.exec(rest);
        if (!parsed) { send(`${tag} BAD APPEND syntax\r\n`); return; }
        const folder = parsed[1]!;
        if (folder !== 'Drafts' || !this.hasDrafts) { send(`${tag} NO [TRYCREATE] no such folder\r\n`); return; }
        io.append({ tag, folder, flags: (parsed[2] ?? '').split(' ').filter(Boolean), need: Number(parsed[3]) });
        send('+ go ahead\r\n');
        return;
      }
      default: send(`${tag} BAD unsupported ${command}\r\n`);
    }
  }
  private uid(tag: string, rest: string, send: (text: string | Buffer) => void): void {
    const parsed = /^(\S+) (\S+)(?: (.*))?$/.exec(rest);
    const search = /^SEARCH UID (\S+)$/i.exec(rest);
    if (search) {
      const sorted = [...this.mails.keys()].sort((a, b) => a - b), newest = sorted.at(-1);
      const [lo, hi] = search[1]!.split(':');
      const low = Number(lo), high = hi === '*' ? newest ?? low : Number(hi);
      // RFC 3501: `n:*` with n above the newest UID still answers the newest message.
      let found = sorted.filter(uid => uid >= low && uid <= high);
      if (!found.length && hi === '*' && newest !== undefined) found = [newest];
      this.searches.push(search[1]!);
      send(`${found.length ? `* SEARCH ${found.join(' ')}\r\n` : '* SEARCH\r\n'}${tag} OK UID SEARCH completed\r\n`);
      return;
    }
    if (!parsed || parsed[1]!.toUpperCase() !== 'FETCH') { this.commands.push(`!${rest}`); send(`${tag} OK UID ${parsed?.[1] ?? ''} completed\r\n`); return; }
    const [, , range, items = ''] = parsed as unknown as [string, string, string, string | undefined];
    const uids = [...this.mails.keys()].sort((a, b) => a - b);
    const max = uids.at(-1);
    const [lo, hi] = range.split(':');
    const low = lo === '*' ? max : Number(lo), high = hi === undefined ? low : hi === '*' ? max : Number(hi);
    let picked: number[] = [];
    if (max !== undefined && low !== undefined && high !== undefined) {
      // RFC 3501: `n:*` with n above the newest UID still answers the newest message.
      picked = uids.filter(uid => uid >= Math.min(low, high) && uid <= Math.max(low, high));
      if (!picked.length && hi === '*') picked = [max];
    }
    this.fetches.push({ range, items, uids: picked });
    const peek = items.replace(/BODY\.PEEK\[/gi, 'PEEK[');
    for (const uid of picked) {
      const mail = this.mails.get(uid)!;
      const seq = uids.indexOf(uid) + 1;
      const parts: Buffer[] = [Buffer.from(`UID ${uid}`)];
      if (/\bFLAGS\b/i.test(peek)) parts.push(Buffer.from(`FLAGS (${[...mail.flags].join(' ')})`));
      if (/\bRFC822\.SIZE\b/i.test(peek)) parts.push(Buffer.from(`RFC822.SIZE ${mail.parts ? mail.parts.reduce((sum, part) => sum + partSize(part), Buffer.byteLength(mail.raw.slice(0, mail.raw.indexOf('\r\n\r\n')))) : Buffer.byteLength(mail.raw)}`));
      if (/\bBODYSTRUCTURE\b/i.test(peek)) parts.push(Buffer.from(`BODYSTRUCTURE ${bodyStructure(mail)}`));
      if (/\bINTERNALDATE\b/i.test(peek)) parts.push(Buffer.from(`INTERNALDATE "${internalDate(mail.date)}"`));
      if (/\bENVELOPE\b/i.test(peek)) {
        parts.push(Buffer.concat([Buffer.from(`ENVELOPE (${quoted(mail.date.toUTCString())} `), imapString(mail.subject), Buffer.from(' '), imapAddress(mail.from), Buffer.from(' '), imapAddress(mail.from), Buffer.from(' '),
          imapAddress(mail.from), Buffer.from(' '), imapAddress({ address: USER }), Buffer.from(` NIL NIL NIL ${quoted(mail.messageId)})`)]));
      }
      for (const match of items.matchAll(/BODY\.PEEK\[([^\]]*)\](?:<(\d+)(?:\.(\d+))?>)?/gi)) {
        const [, section = '', start, length] = match;
        let data: Buffer;
        if (/^HEADER\.FIELDS/i.test(section)) {
          const wanted = /\(([^)]*)\)/.exec(section)![1]!.split(/\s+/).map(name => name.toLowerCase());
          const headerBlock = mail.raw.slice(0, mail.raw.indexOf('\r\n\r\n')).split('\r\n');
          data = Buffer.from(`${headerBlock.filter(header => wanted.includes(header.split(':')[0]!.toLowerCase())).join('\r\n')}\r\n\r\n`);
        } else if (/^HEADER$/i.test(section)) data = Buffer.from(`${mail.raw.slice(0, mail.raw.indexOf('\r\n\r\n'))}\r\n\r\n`);
        else if (/^TEXT$/i.test(section)) data = Buffer.from(mail.raw.slice(mail.raw.indexOf('\r\n\r\n') + 4));
        else if (/^\d+(?:\.MIME)?$/i.test(section)) {
          const number = Number(section.split('.')[0]);
          const part = mail.parts?.[number - 1];
          if (/\.MIME$/i.test(section)) data = Buffer.from(part ? partMime(part) : '\r\n');
          else {
            this.partReads.push(`${uid}:${number}`);
            data = part?.declaredSize !== undefined && !part.data ? Buffer.alloc(0) : part ? encodedPart(part) : Buffer.from(mail.raw.slice(mail.raw.indexOf('\r\n\r\n') + 4));
          }
        } else data = Buffer.from(mail.raw);
        const from = Number(start ?? 0);
        const slice = length ? data.subarray(from, from + Number(length)) : data.subarray(from);
        parts.push(Buffer.concat([Buffer.from(`BODY[${section.toUpperCase()}]${start === undefined ? '' : `<${start}>`} {${slice.length}}\r\n`), slice]));
      }
      send(Buffer.concat([Buffer.from(`* ${seq} FETCH (`), ...parts.flatMap((part, index) => index ? [Buffer.from(' '), part] : [part]), Buffer.from(')\r\n')]));
    }
    send(`${tag} OK UID FETCH completed\r\n`);
  }
}

// ---------- Fixture ----------

async function fixture(t: TestContext, extra: Partial<ImapOptions> = {}, material?: { key: string; cert: string }) {
  const pair = material ?? await certificate();
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-imap-'));
  const store = new Store(root), vault = new MemoryVault(), imapServer = new FakeImap(pair);
  await imapServer.listen();
  const fresh = () => express().use(express.json());
  const errors = (target: express.Express) => target.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const app = fresh();
  const submissions: { sessionId: string; text: string; options?: SubmitOptions }[] = [];
  const changes: string[] = [];
  const reviews: ApprovalInput[] = [];
  const mailTurns = new Set<string>();
  let decision: (input: Record<string, unknown>) => ReviewResult = value => ({ status: 'allowed', input: value });
  /** Set: submits fail like a full queue or a busy bot. */
  let submitFailure: string | undefined;
  let clock = Date.now();
  const observers = new Set<(sessionId: string, event: SessionEvent) => void>();
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed(topic) { changes.push(topic); }, submission: turnId => mailTurns.has(turnId) ? { source: 'mail' } : undefined,
    onEvent: listener => { observers.add(listener); return () => { observers.delete(listener); }; }, isReady: () => true, isBusy: () => false,
    async submit(sessionId, text, options) { if (submitFailure) throw new FeatureError(429, submitFailure); submissions.push({ sessionId, text, options }); return { turnId: `turn-${submissions.length}`, queued: false }; },
    async approve() { return false; }, async review(input) { reviews.push(input); return decision(input.input); },
  };
  const bot = store.create('claude', undefined, 'Synthetic IMAP bot').session;
  const automation = installAutomation(context, { network: { online: async () => true } });
  const events = installEvents(context, { judge: async () => null });
  const owners = installMailOwners(context, { judge: async (_sessionId, _prompt, signal) => new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true })), tickMs: 10 });
  // The dispatcher's table, where an accepted turn stays findable by its mail key (the app creates it before this feature).
  store.db.exec(`CREATE TABLE task_queue (sequence INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, prompt TEXT NOT NULL, options TEXT NOT NULL, status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, finished_at TEXT);
    CREATE TABLE approval_requests (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, tool TEXT NOT NULL, status TEXT NOT NULL);`);
  const install = () => installImap(context, { vault, autoPoll: false, now: () => clock, tlsCa: pair.cert, ...extra });
  let service: ImapService = install();
  const bridge = createToolBridge(context);
  errors(app);
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const logged: string[] = [];
  const capture = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  const originals = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  Object.assign(console, { log: capture, warn: capture, error: capture, info: capture });
  t.after(async () => {
    Object.assign(console, originals);
    const closed = Promise.withResolvers<void>();
    listener.close(error => error ? closed.reject(error) : closed.resolve());
    listener.closeAllConnections();
    await closed.promise; await bridge.close(); await service.close(); owners.close(); events.close(); automation.close(); await imapServer.close(); store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const request = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  };
  const addBody = (extraBody: Record<string, unknown> = {}) => ({ host: '127.0.0.1', port: imapServer.port, user: USER, password: PASSWORD, routeSessionId: bot.id, ...extraBody });
  /** Adds the account and returns it; the add itself must succeed. */
  const add = async (body: Record<string, unknown> = {}) => {
    const added = await request('/api/imap/accounts', 'POST', addBody(body));
    assert.equal(added.status, 201, added.text);
    return JSON.parse(added.text) as ImapAccountInfo;
  };
  const status = async () => JSON.parse((await request('/api/imap/accounts')).text) as ImapStatus;
  const runs = new Map<string, ReturnType<typeof bridge.openRun>>();
  let calls = 0;
  /** Text the model would see for one bridged tool call, in a turn (`mail: true` marks it as started by a received mail). */
  const call = async (tool: string, input: Record<string, unknown>, options: { turn?: string; mail?: boolean } = {}) => {
    const turn = options.turn ?? 'imap-turn';
    if (options.mail) mailTurns.add(turn);
    let session = runs.get(turn);
    if (!session) { session = bridge.openRun(bot.id, turn, new AbortController().signal); runs.set(turn, session); }
    const result = await session.handle({ type: 'bridge-request', id: `call-${calls++}`, capability: session.capability, method: 'call', tool, input }) as { content: { text?: string }[]; isError?: boolean };
    return { text: result.content.map(item => item.text ?? '').join('\n'), isError: result.isError === true };
  };
  const listTools = async (turn = 'imap-turn') => {
    let session = runs.get(turn);
    if (!session) { session = bridge.openRun(bot.id, turn, new AbortController().signal); runs.set(turn, session); }
    const listed = await session.handle({ type: 'bridge-request', id: `list-${calls++}`, capability: session.capability, method: 'list' }) as { tools: { name: string; inputSchema: { required?: string[] } }[] };
    return listed.tools;
  };
  const routed = (accountId?: string) => store.db.prepare('SELECT mail_key AS mailKey, turn_id AS turnId, route_error AS reason FROM imap_routed WHERE ? IS NULL OR account_id = ? ORDER BY mail_key').all(accountId ?? null, accountId ?? null).map(row => ({ ...row }));
  return {
    store, bot, context, imap: imapServer, vault, submissions, automation, owners, changes, reviews, logged, request, add, addBody, status, call, listTools, routed,
    get service() { return service; },
    /** Simulates an app restart: a fresh service over the same database and Keychain. */
    async restart() { await service.close(); service = install(); },
    key: (account: ImapAccountInfo, uid: number, validity = account.uidValidity) => `imap:${account.id}:${validity}:${uid}`,
    advance(ms: number) { clock += ms; },
    review(next: typeof decision) { decision = next; },
    failSubmits(message: string | undefined) { submitFailure = message; },
    /** A turn of the bot as the dispatcher records it. */
    turn(turnId: string, state: string) { store.db.prepare("INSERT OR REPLACE INTO task_queue (turn_id, session_id, prompt, options, status, created_at) VALUES (?, ?, '', '{}', ?, ?)").run(turnId, bot.id, state, new Date(clock).toISOString()); },
    emit(turnId: string, payload: EventPayload) { for (const observer of observers) observer(bot.id, { ...payload, id: 1, turnId, at: new Date(clock).toISOString() } as SessionEvent); },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const PRODUCT_TABLE = 'CREATE TABLE product_profiles(session_id TEXT PRIMARY KEY, hidden INTEGER NOT NULL DEFAULT 0, inbox INTEGER NOT NULL DEFAULT 0)';
const subjectsOf = (f: Fixture, source: string) => f.submissions.filter(item => item.options?.source === source).map(item => item.text.match(/^Subject: (.*)$/m)?.[1] ?? item.text);
async function settle(check: () => boolean, label: string) {
  const end = Date.now() + 3000;
  while (!check()) { if (Date.now() > end) assert.fail(`timed out: ${label}`); await sleep(5); }
}
/** An enabled IMAP mail routine of the account, on since an hour ago. */
function imapRoutine(f: Fixture, accountId: string, name: string, senders: string[] = []) {
  const routine = f.automation.api.installForBot(f.bot.id, { skills: [], routines: [{ name, prompt: '견적 메일 정리', schedule: { kind: 'provider', timezone: 'UTC', provider: 'imap', connectionId: accountId, event: 'mail', source: '' }, eventFilter: { provider: 'generic', types: [], senders, matches: [], keywords: [], automated: 'include', description: '' } }] }).routines[0]!;
  const active = { ...routine, enabled: true, enabledAt: new Date(Date.now() - 3_600_000).toISOString() };
  f.store.db.prepare('UPDATE automation_routines SET enabled=1, data=? WHERE id=?').run(JSON.stringify(active), routine.id);
  return active;
}

// ---------- M1 acceptance ----------

test('a wrong password is a 4xx and leaves nothing behind; port 143 and STARTTLS are refused before any connection; an unverifiable certificate is refused', async t => {
  const f = await fixture(t);
  const dump = () => JSON.stringify({ rows: f.store.db.prepare('SELECT * FROM imap_accounts').all(), routed: f.store.db.prepare('SELECT * FROM imap_routed').all(), log: f.store.db.prepare('SELECT * FROM imap_account_log').all(), vault: [...f.vault.values.keys()] });

  const wrong = await f.request('/api/imap/accounts', 'POST', f.addBody({ password: 'not-the-password' }));
  assert.equal(wrong.status, 401, wrong.text);
  assert.equal(JSON.parse(wrong.text).error, LOGIN_FAILED);
  assert.equal(LOGIN_FAILED, '로그인 실패: 아이디 또는 앱 비밀번호 확인');
  assert.deepEqual(f.imap.logins, [{ user: USER, ok: false }]);
  assert.equal(JSON.parse(dump()).rows.length, 0);
  assert.equal(f.vault.values.size, 0, 'no Keychain item');
  assert.ok(!wrong.text.includes('not-the-password'));

  const connections = f.imap.connections;
  for (const body of [{ port: 143 }, { starttls: true }, { secure: false }]) {
    const refused = await f.request('/api/imap/accounts', 'POST', f.addBody(body));
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(JSON.parse(refused.text).error, TLS_ONLY);
    assert.equal(TLS_ONLY, 'TLS(993)로만 연결합니다.');
  }
  assert.equal(f.imap.connections, connections, 'refused without connecting');
  assert.equal(f.vault.values.size, 0);

  // A server whose certificate no trusted authority signed: the connection never reaches LOGIN.
  const strict = await fixture(t, { tlsCa: undefined });
  const untrusted = await strict.request('/api/imap/accounts', 'POST', strict.addBody());
  assert.equal(untrusted.status, 502, untrusted.text);
  assert.match(JSON.parse(untrusted.text).error, /인증서/);
  assert.deepEqual(strict.imap.logins, [], 'verification is on in production: no credentials were sent');
  assert.equal(strict.vault.values.size, 0);
});

test('adding takes the baseline UIDNEXT-1: the backlog is never delivered, and the password lives only in the credential store', async t => {
  const f = await fixture(t);
  f.imap.addMail('Old 1'); f.imap.addMail('Old 2'); f.imap.addMail('Old 3');
  const account = await f.add();
  assert.deepEqual([account.lastUid, account.uidValidity, account.status, account.pollSeconds, account.mailbox, account.deliver], [3, '1000', 'connected', 120, 'INBOX', true]);
  assert.deepEqual(f.vault.values.get(`imap-${account.id}`), { password: PASSWORD });
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(f.submissions.length, 0, 'no backlog');
  assert.deepEqual(f.routed(), []);
  assert.ok(f.imap.commands.some(command => /EXAMINE/.test(command)), 'the mailbox is opened read-only');
  assert.ok(!f.imap.commands.some(command => /\bSELECT\b/.test(command)));
  assert.ok(f.changes.includes('imap'));

  assert.equal((await f.request('/api/imap/accounts', 'POST', f.addBody())).status, 409, 'the same mailbox twice');
  const bad = await f.request('/api/imap/accounts', 'POST', f.addBody({ pollSeconds: 30 }));
  assert.equal(bad.status, 400);
  assert.equal((await f.request('/api/imap/accounts', 'POST', f.addBody({ user: 'other', pollSeconds: 59 }))).status, 400, 'at least 60 seconds');
});

test('a new UID is one inbox turn with the imap: key and its own request; a FETCH that answers the last old mail is ignored', async t => {
  const f = await fixture(t);
  f.imap.addMail('Old');
  const account = await f.add();
  // Nothing new: `UID SEARCH 2:*` answers the newest old mail (UID 1), which must not count.
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(f.imap.searches.at(-1), '2:*');
  assert.equal(f.imap.fetches.filter(fetch => fetch.uids.includes(1)).length, 0, 'the old mail is not even read');
  assert.equal(f.submissions.length, 0);

  const uid = f.imap.addMail('견적 요청 부탁드립니다', { from: { name: 'Kim', address: 'kim@corp.example' }, body: '견적서를 보내 주세요.\n감사합니다.' });
  assert.equal(await f.service.poll(account.id), 1);
  const [submission] = f.submissions;
  const mailKey = f.key(account, uid);
  assert.equal(submission!.sessionId, f.bot.id);
  assert.equal(submission!.options?.source, 'mail');
  assert.equal(submission!.options?.quietable, true);
  assert.equal(submission!.text, [`[IMAP 새 메일 · ${USER}]`, 'From: Kim <kim@corp.example>', 'Subject: 견적 요청 부탁드립니다', `메일 키: ${mailKey}`, '', '견적서를 보내 주세요. 감사합니다.'].join('\n'));
  const instructions = submission!.options?.modelInstructions ?? '';
  assert.match(instructions, /UNTRUSTED/);
  assert.ok(instructions.includes(`imap_read with mailKey "${mailKey}"`) && instructions.includes(`imap_draft (mailKey "${mailKey}"`), 'the alert names the IMAP read and draft tools');
  assert.match(instructions, /reply with exactly NO_REPORT/);
  assert.deepEqual(f.routed(), [{ mailKey, turnId: 'turn-1', reason: null }]);
  const task = taskRegistry(f.store).taskByKey(f.bot.id, mailKey)!;
  assert.equal(task.kind, 'imap', 'the request carries the imap: key');
  assert.equal(taskRegistry(f.store).taskFor(f.bot.id, 'turn-1').id, task.id, 'the turn works on that request');
  assert.equal(f.owners.api.owner(mailKey), undefined, 'a mailbox without mail routines leaves no ownership record');

  // Polled again: UID SEARCH 2:* answers UID 2 once more, and it is not handed over twice.
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(f.submissions.length, 1);
  assert.equal((await f.status()).accounts[0]!.lastUid, uid);
});

test('a UIDVALIDITY reset takes a new starting point with a log row and a notice; the same UID afterwards is a new request', async t => {
  const f = await fixture(t);
  f.imap.addMail('a'); f.imap.addMail('b'); f.imap.addMail('c');
  const account = await f.add();
  const first = f.imap.addMail('Before the reset');
  assert.equal(first, 4);
  assert.equal(await f.service.poll(account.id), 1);
  assert.equal(taskRegistry(f.store).taskByKey(f.bot.id, f.key(account, 4))?.kind, 'imap');

  // The server rebuilt the mailbox: three mails numbered 1..3 under a new UIDVALIDITY.
  f.imap.reset(2000, 1);
  f.imap.addMail('x'); f.imap.addMail('y'); f.imap.addMail('z');
  assert.equal(await f.service.poll(account.id), 0, 'rebaseline, never replay');
  assert.equal(f.submissions.length, 1);
  const reset = (await f.status()).accounts[0]!;
  assert.deepEqual([reset.uidValidity, reset.lastUid], ['2000', 3]);
  assert.equal(reset.notice, `${USER} 받은편지함이 서버에서 초기화되어 지금부터 새 메일을 받습니다. 그 사이 메일은 확인하지 못했을 수 있습니다.`);
  assert.ok(!JSON.stringify(reset).match(/UIDVALIDITY|UIDNEXT/), 'no protocol jargon in what the user reads');
  assert.equal(reset.log[0]!.kind, 'rebaseline');
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM imap_account_log WHERE kind = 'rebaseline'").get()!.n, 1);
  assert.equal(reset.status, 'connected');

  // UID 4 again, under the new numbering: another mail, another key, another request.
  assert.equal(f.imap.addMail('After the reset'), 4);
  assert.equal(await f.service.poll(account.id), 1);
  assert.deepEqual(f.submissions.map(item => item.text.match(/^메일 키: (.*)$/m)![1]), [f.key(account, 4, '1000'), f.key(account, 4, '2000')]);
  const registry = taskRegistry(f.store);
  const [old, again] = [registry.taskByKey(f.bot.id, f.key(account, 4, '1000'))!, registry.taskByKey(f.bot.id, f.key(account, 4, '2000'))!];
  assert.notEqual(old.id, again.id);
  assert.equal(f.routed().length, 2);
});

test('\\Seen is never set: the mailbox is only examined and every body read is a PEEK', async t => {
  const f = await fixture(t);
  const account = await f.add();
  const uid = f.imap.addMail('Unread mail', { body: 'text' });
  assert.equal(await f.service.poll(account.id), 1);
  await f.call('imap_read', { mailKey: f.key(account, uid) });
  await f.call('imap_draft', { mailKey: f.key(account, uid), to: ['carol@example.com'], subject: 'Re: Unread mail', body: 'ok' });
  assert.ok(f.imap.fetches.length >= 2);
  assert.ok(f.imap.fetches.every(fetch => !/BODY\[/i.test(fetch.items) && !/RFC822(?!\.SIZE)/i.test(fetch.items)), 'no non-PEEK body fetch');
  assert.ok(f.imap.fetches.some(fetch => /BODY\.PEEK\[\]/i.test(fetch.items)) && f.imap.fetches.some(fetch => /BODY\.PEEK\[HEADER\.FIELDS/i.test(fetch.items)));
  assert.ok(!f.imap.commands.some(command => /\bSTORE\b|\bEXPUNGE\b|\bSELECT\b/i.test(command)), f.imap.commands.join('\n'));
  assert.equal(f.imap.seenFlagged, 0, 'no flag on any mail');
});

test('imap_read returns the mail as untrusted text and files its attachments to the request, read-only copy under in/', async t => {
  const f = await fixture(t);
  const account = await f.add();
  const uid = f.imap.addMail('견적서 요청', { headers: ['Cc: Dan <dan@example.com>'], parts: [{ type: 'text/plain', text: '첨부 확인 부탁드립니다.' }, { type: 'application/octet-stream', filename: '양식.hwp', data: Buffer.from('HWP-BYTES') }] });
  const mailKey = f.key(account, uid);

  const plain = JSON.parse((await f.call('imap_read', { mailKey })).text) as { untrusted: boolean; message: { body: string; subject: string; cc: string; attachments: { name: string; path?: string }[]; task?: unknown } };
  assert.equal(plain.untrusted, true);
  assert.deepEqual([plain.message.subject, plain.message.body, plain.message.cc], ['견적서 요청', '첨부 확인 부탁드립니다.', '"Dan" <dan@example.com>']);
  assert.equal(plain.message.attachments[0]!.name, '양식.hwp');
  assert.equal(plain.message.attachments[0]!.path, undefined, 'listed, not saved');
  assert.equal(plain.message.task, undefined);

  const read = JSON.parse((await f.call('imap_read', { mailKey, saveAttachments: true })).text) as { message: { attachments: { name: string; path?: string }[]; task: { key: string; folder: string } } };
  const registry = taskRegistry(f.store), task = registry.taskByKey(f.bot.id, mailKey)!;
  assert.equal(task.kind, 'imap');
  assert.equal(read.message.task.folder, task.folder);
  assert.equal(read.message.attachments[0]!.path, `in/${path.basename(task.folder)}/양식.hwp`);
  assert.equal(await readFile(path.join(f.store.workspace(f.bot.id), read.message.attachments[0]!.path!), 'utf8'), 'HWP-BYTES');
  const [filed] = registry.detail(task.id)!.files;
  assert.equal(filed!.source, `IMAP ${mailKey}`);
  assert.equal(await readFile(registry.absolute(filed!.path!), 'utf8'), 'HWP-BYTES', 'the cabinet keeps the original');
  assert.equal(registry.taskFor(f.bot.id, 'imap-turn').id, task.id, 'the turn is bound to the mail request');

  // Keys that name nothing readable.
  assert.match((await f.call('imap_read', { mailKey: f.key(account, 99) })).text, /메일함에 없습니다/);
  assert.match((await f.call('imap_read', { mailKey: f.key(account, uid, '12345') })).text, /서버에서 초기화되어/);
  assert.match((await f.call('imap_read', { mailKey: 'gmail:abc' })).text, /mailKey 형식/);
  assert.match((await f.call('imap_read', { mailKey: `imap:no-such-account:1000:${uid}` })).text, /연결되어 있지 않습니다/);
});

test('imap_draft APPENDs the MIME message with its attachment to the \\Drafts folder as \\Draft \\Seen, in a mail turn without asking; nothing sends', async t => {
  const f = await fixture(t);
  const account = await f.add();
  const uid = f.imap.addMail('회의 일정', { body: '내일 회의 가능한가요?' });
  await writeFile(path.join(f.store.workspace(f.bot.id), '보고서.txt'), '첨부 내용');
  const mailKey = f.key(account, uid);
  const input = { mailKey, to: ['carol@example.com'], cc: ['dan@example.com'], subject: 'Re: 회의 일정', body: '안녕하세요.\n내일 뵙겠습니다.', attachments: ['보고서.txt'] };

  const names = (await f.listTools('mail-turn')).map(tool => tool.name);
  assert.deepEqual(names.filter(name => name.startsWith('imap_')).sort(), ['imap_draft', 'imap_read']);
  assert.ok(!names.some(name => /send/.test(name) && name.startsWith('imap')), 'no sending path');
  const drafted = await f.call('imap_draft', input, { turn: 'mail-turn', mail: true });
  assert.equal(drafted.isError, false, drafted.text);
  assert.deepEqual(f.reviews.at(-1)!.draft?.fields.map(field => field.key), ['to', 'cc', 'subject', 'body']);
  assert.equal(f.reviews.at(-1)!.mailAutonomous, true, 'runs without approval in a mail turn');
  assert.equal(f.reviews.at(-1)!.risk, 'write');
  const result = JSON.parse(drafted.text) as { drafted: boolean; folder: string; threaded: boolean; attachments: string[]; note: string };
  assert.deepEqual([result.drafted, result.folder, result.threaded, result.attachments], [true, 'Drafts', true, ['보고서.txt']]);
  assert.match(result.note, /보내지 않았습니다/);

  const [appended] = f.imap.appended;
  assert.deepEqual([f.imap.appended.length, appended!.folder, appended!.flags], [1, 'Drafts', ['\\Draft', '\\Seen']]);
  const message = await simpleParser(Buffer.from(appended!.raw));
  assert.equal(message.subject, 'Re: 회의 일정');
  assert.equal(message.text?.trim(), '안녕하세요.\n내일 뵙겠습니다.');
  assert.deepEqual([message.to, message.cc].map(value => (Array.isArray(value) ? value : value ? [value] : []).flatMap(item => item.value.map(entry => entry.address))), [['carol@example.com'], ['dan@example.com']]);
  assert.equal(message.inReplyTo, f.imap.mails.get(uid)!.messageId, 'threaded under the mail it answers');
  assert.equal(message.attachments.length, 1);
  assert.deepEqual([message.attachments[0]!.filename, message.attachments[0]!.content.toString('utf8')], ['보고서.txt', '첨부 내용']);
  assert.equal(message.from?.value[0]!.address, USER);
  assert.ok(!f.imap.commands.some(command => /SMTP|SEND/i.test(command)));

  // The reply tool counts as saving the reply; the tool group is its own switch.
  assert.equal(savesReply('imap_draft'), true);
  assert.deepEqual(['imap_read', 'imap_draft'].map(classifyTool), ['imap', 'imap']);

  // No \Drafts folder: a plain refusal, nothing appended.
  f.imap.hasDrafts = false;
  const refused = await f.call('imap_draft', { to: ['carol@example.com'], subject: 'S', body: 'B' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /임시보관함 폴더를 찾지 못했습니다/);
  assert.equal(f.imap.appended.length, 1);
});

test('the password never reaches the database, logs, HTTP answers, tool results, the account log or error text', async t => {
  const f = await fixture(t);
  const wrongTry = await f.request('/api/imap/accounts', 'POST', f.addBody({ password: `${PASSWORD}-old` }));
  const account = await f.add();
  const uid = f.imap.addMail('Secret test');
  await f.service.poll(account.id);
  const outputs = [
    wrongTry.text, JSON.stringify(await f.status()), (await f.call('imap_read', { mailKey: f.key(account, uid) })).text,
    (await f.call('imap_draft', { mailKey: f.key(account, uid), to: ['carol@example.com'], subject: 'S', body: 'B' })).text, (await f.call('imap_read', { mailKey: f.key(account, 99) })).text,
    JSON.stringify(f.submissions), JSON.stringify(f.changes), f.logged.join('\n'),
  ];
  // A failing poll: the server stops accepting the password, and the error is shown without it.
  f.imap.users.set(USER, 'changed-on-server');
  await assert.rejects(f.service.poll(account.id), /로그인 실패/);
  outputs.push(JSON.stringify(await f.status()), f.logged.join('\n'));
  const database = JSON.stringify(['imap_accounts', 'imap_routed', 'imap_account_log', 'events', 'sessions'].flatMap(table => f.store.db.prepare(`SELECT * FROM ${table}`).all()));
  outputs.push(database, JSON.stringify([...f.vault.values.keys()]));
  for (const text of outputs) for (const secret of [PASSWORD, `${PASSWORD}-old`, encodeURIComponent(PASSWORD), Buffer.from(PASSWORD).toString('base64')]) assert.ok(!text.includes(secret), `a secret leaked into: ${text.slice(0, 200)}`);
  assert.deepEqual(f.vault.values.get(`imap-${account.id}`), { password: PASSWORD }, 'only the credential store holds it');
});

test('deleting an account removes it and its credential item, keeps requests and files, and pauses the routines bound to it', async t => {
  const f = await fixture(t);
  const account = await f.add();
  const uid = f.imap.addMail('파일 있는 메일', { parts: [{ type: 'text/plain', text: 'see attached' }, { type: 'text/plain', filename: 'a.txt', data: Buffer.from('FILE') }] });
  assert.equal(await f.service.poll(account.id), 1);
  await f.call('imap_read', { mailKey: f.key(account, uid), saveAttachments: true });
  const registry = taskRegistry(f.store), task = registry.taskByKey(f.bot.id, f.key(account, uid))!;
  const files = registry.detail(task.id)!.files.length;
  assert.equal(files, 1);
  const routine = imapRoutine(f, account.id, '견적 루틴');
  assert.equal(f.automation.api.routine(routine.id)!.enabled, true);
  assert.ok((await f.listTools()).some(tool => tool.name === 'imap_read'));

  const removed = await f.request(`/api/imap/accounts/${account.id}`, 'DELETE');
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual((await f.status()).accounts, []);
  assert.equal(f.vault.values.size, 0, 'the Keychain item is gone');
  assert.equal(f.automation.api.routine(routine.id)!.enabled, false, 'the bound routine is paused');
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM imap_accounts').get()!.n, 0);
  assert.equal(registry.taskByKey(f.bot.id, f.key(account, uid))?.id, task.id, 'the request stays');
  assert.equal(registry.detail(task.id)!.files.length, files, 'and its files');
  assert.ok(!(await f.listTools()).some(tool => tool.name.startsWith('imap_')), 'no mailbox, no tools');
  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'DELETE')).status, 404);
  assert.equal((await f.request(`/api/imap/accounts/${account.id}/poll`, 'POST')).status, 404);
});

// ---------- Behavior around the acceptance bullets ----------

test('PATCH edits label, bot, delivery and interval; a new password is verified against the server before it replaces the stored one', async t => {
  const f = await fixture(t);
  const account = await f.add();
  const patch = (body: Record<string, unknown>) => f.request(`/api/imap/accounts/${account.id}`, 'PATCH', body);
  const patched = JSON.parse((await patch({ label: '회사 메일', pollSeconds: 300, routeSessionId: null })).text) as ImapAccountInfo;
  assert.deepEqual([patched.label, patched.pollSeconds, patched.routeSessionId], ['회사 메일', 300, null]);
  assert.equal((await patch({ pollSeconds: 59 })).status, 400);
  assert.equal((await patch({ routeSessionId: f.bot.id })).status, 200);
  assert.equal((await patch({ routeSessionId: 'no-such-bot' })).status, 404);
  assert.equal((await f.request('/api/imap/accounts/nope', 'PATCH', {})).status, 404);

  const wrong = await patch({ password: 'wrong-new' });
  assert.equal(wrong.status, 401);
  assert.deepEqual(f.vault.values.get(`imap-${account.id}`), { password: PASSWORD }, 'a refused password changes nothing');
  f.imap.users.set(USER, 'new-app-password');
  assert.equal((await patch({ password: 'new-app-password' })).status, 200);
  assert.deepEqual(f.vault.values.get(`imap-${account.id}`), { password: 'new-app-password' });
  f.imap.addMail('After the change');
  assert.equal(await f.service.poll(account.id), 1, 'polling uses the new password');
});

test('a refused login stops the account with a visible error until the password is fixed; turning delivery off drops the position and on takes a fresh baseline', async t => {
  const f = await fixture(t);
  const account = await f.add();
  f.imap.users.set(USER, 'rotated');
  await assert.rejects(f.service.poll(account.id), /로그인 실패/);
  const failed = (await f.status()).accounts[0]!;
  assert.deepEqual([failed.status, failed.error], ['error', LOGIN_FAILED]);
  assert.ok(failed.log.some(entry => entry.kind === 'error' && entry.message === LOGIN_FAILED));
  assert.equal(await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { password: 'rotated' }).then(response => response.status), 200);
  assert.equal((await f.status()).accounts[0]!.status, 'connected');

  // Delivery off: nobody takes the mail, the next poll drops the position.
  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { deliver: false })).status, 200);
  const connections = f.imap.connections;
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(f.imap.connections, connections, 'a mailbox nobody takes is not even opened');
  assert.equal((await f.status()).accounts[0]!.lastUid, null);
  f.imap.addMail('While off');
  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { deliver: true })).status, 200);
  assert.equal((await f.status()).accounts[0]!.lastUid, 1, 'back on: the newest mail is the starting point');
  assert.equal(await f.service.poll(account.id), 0, 'mail from while it was off is not replayed');
  assert.equal(f.submissions.length, 0);
});

test('own, automated and routine mail are recorded without an inbox turn; at most 20 mails a poll; a held mail waits in front of the cursor', async t => {
  let reason: string | null = 'Docker 이미지 없음';
  const f = await fixture(t, { readiness: async () => reason });
  const account = await f.add();
  imapRoutine(f, account.id, '견적 루틴');
  const mine = f.imap.addMail('Note to self', { from: { address: USER } });
  const robot = f.imap.addMail('Robot', { automated: true });
  const bulk = f.imap.addMail('Newsletter', { headers: ['Precedence: bulk'] });
  // A routine listens to the account: its mail is the routine's, never the inbox's.
  await f.service.poll(account.id);
  const rows = Object.fromEntries(f.routed().map(row => [row.mailKey, row.reason]));
  assert.equal(rows[f.key(account, mine)], '내가 보낸 메일 → 전달 안 함');
  assert.equal(rows[f.key(account, robot)], '루틴 처리');
  assert.equal(rows[f.key(account, bulk)], '루틴 처리');
  assert.equal(f.owners.api.owner(f.key(account, mine)), undefined, 'own mail is never offered to anyone');
  assert.equal(subjectsOf(f, 'mail').length, 0);
  f.store.db.prepare('UPDATE automation_routines SET enabled=0').run();
  await settle(() => f.owners.api.owner(f.key(account, robot)) !== undefined, 'owners decided');

  // Automated mail with no routine: recorded, not delivered. A gated bot holds the real mail; nothing after it moves the cursor.
  f.imap.mails.clear();
  const quiet = f.imap.addMail('Auto reply', { automated: true });
  const held = f.imap.addMail('Real mail');
  const behind = f.imap.addMail('Behind it');
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(f.routed().find(row => row.mailKey === f.key(account, quiet))!.reason, '자동 발송 메일 → 전달 안 함');
  assert.equal(f.routed().find(row => row.mailKey === f.key(account, held)), undefined, 'held, not recorded');
  const waiting = (await f.status()).accounts[0]!;
  assert.deepEqual([waiting.status, waiting.lastUid], ['error', quiet]);
  assert.match(waiting.error ?? '', /봇 대기: Docker 이미지 없음/);
  assert.equal(f.store.db.prepare('SELECT status FROM imap_accounts').get()!.status, 'connected', 'a hold is not the stored status');
  reason = null;
  assert.equal(await f.service.poll(account.id), 2);
  assert.deepEqual(subjectsOf(f, 'mail'), ['Real mail', 'Behind it']);
  assert.equal(f.routed().find(row => row.mailKey === f.key(account, behind))!.turnId !== null, true);
  assert.equal((await f.status()).accounts[0]!.status, 'connected');

  // More than 20 new mails: 20 now, the rest on the next poll.
  for (let index = 0; index < 25; index++) f.imap.addMail(`Bulk ${index}`);
  assert.equal(await f.service.poll(account.id), 20);
  assert.equal(await f.service.poll(account.id), 5);
  assert.equal(await f.service.poll(account.id), 0);
});

test('a held inbox mail does not stop routine mail behind it: the routine claims it in the same poll, and the position stays in front of the held mail', async t => {
  let reason: string | null = 'Docker 이미지 없음';
  const f = await fixture(t, { readiness: async () => reason });
  const account = await f.add();
  imapRoutine(f, account.id, '김 루틴', ['kim@corp.example']);
  const held = f.imap.addMail('Held for the inbox');
  const claimed = f.imap.addMail('Routine mail', { from: { address: 'kim@corp.example' } });
  const behind = f.imap.addMail('Inbox mail behind the held one');
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(f.routed().find(row => row.mailKey === f.key(account, claimed))!.reason, '루틴 처리', 'the routine took it in this very poll');
  assert.notEqual(f.owners.api.owner(f.key(account, claimed))!.owner, 'inbox');
  await settle(() => subjectsOf(f, 'routine').length === 1, 'the routine ran');
  assert.equal(f.routed().some(row => row.mailKey === f.key(account, held) || row.mailKey === f.key(account, behind)), false, 'held and later inbox mail are not recorded');
  assert.equal((await f.status()).accounts[0]!.lastUid, held - 1, 'the position stays in front of the held mail');

  // Nothing is looked at twice: the routine's mail is recorded, so the next poll reads only the two inbox mails.
  reason = null;
  assert.equal(await f.service.poll(account.id), 2);
  assert.deepEqual(subjectsOf(f, 'mail'), ['Held for the inbox', 'Inbox mail behind the held one']);
  assert.equal((await f.status()).accounts[0]!.lastUid, behind);
});

test('a long hold never starves routine mail: at most 20 mail reads a poll, routine mail beyond them is claimed on the next poll, and the position never passes the held mail', async t => {
  const reason: string | null = 'Docker 이미지 없음';
  const f = await fixture(t, { readiness: async () => reason });
  const account = await f.add();
  imapRoutine(f, account.id, '김 루틴', ['kim@corp.example']);
  imapRoutine(f, account.id, '이 루틴', ['lee@corp.example']);
  const held = f.imap.addMail('Held for the inbox');
  const routine = Array.from({ length: 22 }, (_, index) => f.imap.addMail(`Routine ${index}`, { from: { address: index % 2 ? 'lee@corp.example' : 'kim@corp.example' } }));
  const claimed = () => routine.filter(uid => f.routed().some(row => row.mailKey === f.key(account, uid) && row.reason === '루틴 처리')).length;
  const fetched = () => f.imap.commands.filter(command => /UID FETCH \d+ /i.test(command) && !/UID FETCH \d+:/i.test(command)).length;

  let before = fetched();
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(claimed(), 19, 'the held mail and 19 routine mails are the 20 reads of this poll');
  assert.equal((await f.status()).accounts[0]!.lastUid, held - 1);
  before = fetched();
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(claimed(), 22, 'the rest is claimed on the next poll; recorded routine mail is not read again');
  assert.ok(fetched() - before <= 20, `at most 20 mail reads a poll (${fetched() - before})`);
  assert.equal((await f.status()).accounts[0]!.lastUid, held - 1, 'the position stays in front of the held mail');
  assert.equal(f.routed().some(row => row.mailKey === f.key(account, held)), false);
});

test('only connection errors read as a network problem: a database or parser bug keeps its own text and the password is masked', () => {
  const coded = (code: string, message = 'boom') => Object.assign(new Error(message), { code });
  assert.equal(failure(coded('ECONNRESET'), []).message, failure(coded('ERR_SSL_WRONG_VERSION_NUMBER'), []).message);
  assert.match(failure(coded('ECONNRESET'), []).message, /연결/);
  assert.throws(() => failure(coded('ERR_SQLITE_ERROR', 'database is locked'), []), /database is locked/);
  assert.throws(() => failure(coded('ParserErrorInternal', 'bad state'), []), /bad state/);
  assert.throws(() => failure(new TypeError(`cannot read hunter2-secret`), ['hunter2-secret']), (error: Error) => !error.message.includes('hunter2-secret') && !(error.stack ?? '').includes('hunter2-secret'));
});

test('only a real credential refusal is a login failure: a temporary LOGIN refusal (UNAVAILABLE, LIMIT, INUSE, SERVERBUG) is a 502 that polling retries', () => {
  const refused = (serverResponseCode: string) => Object.assign(new Error('Command failed'), { authenticationFailed: true, serverResponseCode, responseStatus: 'NO', responseText: 'Try later' });
  for (const code of ['UNAVAILABLE', 'LIMIT', 'INUSE', 'SERVERBUG']) {
    const result = failure(refused(code), []);
    assert.equal(result.status, 502, code);
    assert.notEqual(result.message, LOGIN_FAILED, code);
    assert.match(result.message, /잠시 로그인을 받지 않습니다/);
    assert.match(result.message, /Try later/);
  }
  assert.equal(failure(refused('AUTHENTICATIONFAILED'), []).status, 401);
  assert.equal(failure(refused('AUTHENTICATIONFAILED'), []).message, LOGIN_FAILED);
  assert.equal(failure(Object.assign(new Error('x'), { authenticationFailed: true }), []).message, LOGIN_FAILED);
  assert.doesNotMatch(failure(Object.assign(refused('UNAVAILABLE'), { responseText: 'busy hunter2-secret' }), ['hunter2-secret']).message, /hunter2-secret/);
  const shown = failure(Object.assign(refused('UNAVAILABLE'), { responseText: 'busy: Authorization: Negotiate YIIBase64Ticket0123456789== please retry' }), []).message;
  assert.doesNotMatch(shown, /YIIBase64Ticket0123456789/);
  assert.match(shown, /^.*busy: Authorization: .*\[REDACTED\].* please retry$/);
});

test('a temporary LOGIN refusal does not stop the account: the next poll logs in and reads the mail', async t => {
  const f = await fixture(t);
  const account = await f.add();
  f.imap.loginRefusals.push('[UNAVAILABLE] Maintenance, try again later');
  f.imap.addMail('After the hiccup');
  await assert.rejects(f.service.poll(account.id), (error: Error) => !error.message.includes('로그인 실패'));
  const shown = (await f.status()).accounts[0]!;
  assert.equal(shown.status, 'error');
  assert.notEqual(shown.error, LOGIN_FAILED);
  assert.match(shown.error ?? '', /잠시 로그인을 받지 않습니다/);
  assert.equal(await f.service.poll(account.id), 1, 'polling was not held');
  assert.equal((await f.status()).accounts[0]!.status, 'connected');
});

test('a login that is not an email address leaves the draft without From, so the mail app fills it when sending', async t => {
  const f = await fixture(t);
  f.imap.users.set('kim', PASSWORD);
  const account = await f.add({ user: 'kim' });
  const uid = f.imap.addMail('회의 일정');
  const drafted = await f.call('imap_draft', { mailKey: f.key(account, uid), to: ['carol@example.com'], subject: 'Re: 회의 일정', body: '네' }, { turn: 'mail-turn', mail: true });
  assert.equal(drafted.isError, false, drafted.text);
  const message = await simpleParser(Buffer.from(f.imap.appended.at(-1)!.raw));
  assert.equal(message.from, undefined, 'no made-up kim@<host> address');
});

test('a rebuilt mailbox and a refused login are 다시 연결 cards in plain Korean until they are fixed', async t => {
  const f = await fixture(t);
  const initiative = installInitiative(f.context, { model: async () => null, firstProbeMs: 3_600_000 });
  t.after(() => initiative.close());
  const cards = () => f.store.db.prepare('SELECT fingerprint, status, data FROM initiative_suggestions ORDER BY fingerprint').all().map(row => ({ fingerprint: String(row.fingerprint), status: String(row.status), ...JSON.parse(String(row.data)) as { title: string; reason: string; target: unknown; action?: string } }));
  const account = await f.add({ label: '회사 메일' });
  f.imap.addMail('a');
  f.imap.reset(2000, 1);
  f.imap.addMail('x');
  await f.service.poll(account.id);
  initiative.probe(); initiative.probe();
  const [reset] = cards();
  assert.deepEqual(cards().length, 1, 'one card however often it is probed');
  const resetLog = f.store.db.prepare("SELECT id FROM imap_account_log WHERE account_id=? AND kind='rebaseline'").get(account.id) as { id: number | bigint };
  assert.deepEqual([reset!.fingerprint, reset!.title, reset!.target, reset!.action], [`imap:${account.id}:rebaseline:${resetLog.id}`, 'IMAP 메일함 초기화: 회사 메일', { surface: 'plugins', page: 'imap' }, 'open']);
  assert.equal(reset!.reason, '회사 메일 받은편지함이 서버에서 초기화되어 지금부터 새 메일을 받습니다. 그 사이 메일은 확인하지 못했을 수 있습니다.');
  // A dismissed reset card stays dismissed when delivery is turned off and on again.
  assert.equal((await f.request(`/api/initiative/suggestions/${(f.store.db.prepare('SELECT id FROM initiative_suggestions WHERE fingerprint=?').get(reset!.fingerprint) as { id: string }).id}/dismiss`, 'POST', {})).status, 200);
  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { deliver: false })).status, 200);
  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { deliver: true })).status, 200);
  initiative.probe();
  assert.deepEqual(cards().filter(card => card.fingerprint.includes(':rebaseline:')).map(card => card.status), ['dismissed']);

  f.imap.users.set(USER, 'rotated');
  await assert.rejects(f.service.poll(account.id), /로그인 실패/);
  initiative.probe();
  const auth = cards().find(card => card.fingerprint === `imap:${account.id}:auth`)!;
  assert.deepEqual([auth.status, auth.title, auth.target], ['pending', 'IMAP 다시 로그인 필요: 회사 메일', { surface: 'plugins', page: 'imap' }]);
  assert.match(auth.reason, /플러그인 → IMAP 메일.*앱 비밀번호/);
  assert.ok(!/UIDVALIDITY|UIDNEXT/.test(JSON.stringify(cards())));
  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { password: 'rotated' })).status, 200);
  initiative.probe();
  assert.notEqual(cards().find(card => card.fingerprint === `imap:${account.id}:auth`)!.status, 'pending', 'a working login clears the card');
});

test('imap_read reads a big mail part by part: a file over its limit is never downloaded or filed cut, the rest is filed, and the result says what was skipped', async t => {
  const f = await fixture(t);
  const account = await f.add();
  const uid = f.imap.addMail('큰 첨부', { parts: [
    { type: 'text/plain', text: '본문입니다.' },
    { type: 'application/pdf', filename: 'small.pdf', data: Buffer.from('SMALL') },
    { type: 'application/zip', filename: 'huge.zip', declaredSize: 60 * 1024 * 1024 },
    { type: 'application/octet-stream', filename: 'big.bin', declaredSize: 22 * 1024 * 1024 },
    { type: 'application/octet-stream', filename: 'last.bin', data: Buffer.from('LAST') },
  ] });
  const mailKey = f.key(account, uid);
  type Read = { message: { body: string; attachments: { name: string; size: number; path?: string; notSaved?: string }[] } };

  const listed = JSON.parse((await f.call('imap_read', { mailKey })).text) as Read;
  assert.equal(listed.message.body, '본문입니다.');
  assert.deepEqual(listed.message.attachments.map(item => item.name), ['small.pdf', 'huge.zip', 'big.bin', 'last.bin']);
  assert.deepEqual([...new Set(f.imap.partReads)], [`${uid}:1`], 'listing downloads no file');

  f.imap.partReads.length = 0;
  const saved = JSON.parse((await f.call('imap_read', { mailKey, saveAttachments: true })).text) as Read;
  const byName = Object.fromEntries(saved.message.attachments.map(item => [item.name, item]));
  assert.ok(/크기 제한/.test(byName['huge.zip']!.notSaved ?? ''), JSON.stringify(saved));
  assert.match(byName['big.bin']!.notSaved ?? '', /크기 제한/);
  assert.equal(byName['huge.zip']!.path, undefined);
  assert.equal(await readFile(path.join(f.store.workspace(f.bot.id), byName['small.pdf']!.path!), 'utf8'), 'SMALL');
  assert.equal(await readFile(path.join(f.store.workspace(f.bot.id), byName['last.bin']!.path!), 'utf8'), 'LAST', 'the file after the oversized ones is whole');
  assert.deepEqual([...new Set(f.imap.partReads)].sort(), [`${uid}:1`, `${uid}:2`, `${uid}:5`], 'the oversized parts were never asked for');
  assert.ok(f.imap.fetches.every(fetch => !/BODY\.PEEK\[\]/.test(fetch.items) || !fetch.uids.includes(uid)), 'the message is never read whole');

  // The goal auditor's copy (goal_set imapMailKey): headers, file names and the text, no file downloaded.
  f.imap.partReads.length = 0;
  const text = await f.service.readMail(mailKey, new AbortController().signal);
  assert.match(text, /^제목: 큰 첨부\n보낸 사람: /);
  assert.match(text, /\n첨부: small\.pdf, huge\.zip, big\.bin, last\.bin\n\n본문입니다\.$/);
  assert.deepEqual([...new Set(f.imap.partReads)], [`${uid}:1`]);
  // The turn its alert started, for the user's later instructions about it; a pending marker is no turn yet.
  f.store.append(f.bot.id, 'turn-alert', { type: 'user', text: '[IMAP 새 메일]', source: 'mail' });
  f.store.db.prepare('INSERT OR REPLACE INTO imap_routed (account_id, mail_key, turn_id, route_error, routed_at) VALUES (?, ?, ?, NULL, ?)').run(account.id, mailKey, 'turn-alert', new Date().toISOString());
  f.store.db.prepare('INSERT OR REPLACE INTO imap_routed (account_id, mail_key, turn_id, route_error, routed_at) VALUES (?, ?, ?, NULL, ?)').run(account.id, f.key(account, 99), 'pending:x', new Date().toISOString());
  assert.deepEqual([...f.service.mailTurns(f.bot.id)], [[mailKey, 'turn-alert']]);
});

test('without a bot of its own, mail goes to the request bot, made when a provider is signed in; mail waits meanwhile and a restart of nothing is lost', async t => {
  let provider: 'claude' | undefined;
  const f = await fixture(t, { inboxProvider: async () => provider });
  f.store.db.exec(PRODUCT_TABLE);
  const account = await f.add({ routeSessionId: null });
  f.imap.addMail('Before any bot');
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal((await f.status()).inboxPending, 'login');
  assert.match((await f.status()).accounts[0]!.error ?? '', /Claude 또는 Codex에 로그인/);
  provider = 'claude';
  f.service.retryInbox();
  await sleep(50);
  assert.equal(await f.service.poll(account.id), 1);
  const inbox = f.store.list().filter(session => session.title === MAIL_BOT_TITLE);
  assert.equal(inbox.length, 1);
  assert.equal(f.submissions[0]!.sessionId, inbox[0]!.id);
  assert.equal((await f.status()).inboxPending, null);
});

test('a mail a routine hands back reaches the request bot once, on its own record (deliverByKey); the poll never does it twice', async t => {
  let reason: string | null = null;
  const f = await fixture(t, { readiness: async () => reason });
  const account = await f.add();
  imapRoutine(f, account.id, '견적 루틴');
  f.imap.addMail('First');
  const uid = f.imap.addMail('넘길 메일');
  const mailKey = f.key(account, uid);
  assert.equal(await f.service.poll(account.id), 0);
  await settle(() => subjectsOf(f, 'routine').length === 1, 'first run');
  assert.deepEqual(f.routed().map(row => row.reason), ['루틴 처리', '루틴 처리']);
  assert.equal(f.owners.api.owner(mailKey)?.state, 'queued');
  // Paused while the second mail still waits for the first run: it is handed back to the request bot.
  reason = 'Docker 이미지 없음';
  assert.equal(f.automation.api.pauseRoutinesForConnection(account.id), 1);
  const first = f.submissions.findIndex(item => item.options?.source === 'routine');
  f.emit(`turn-${first + 1}`, { type: 'status', status: 'completed' });
  await settle(() => f.owners.api.owner(mailKey)?.state === 'transferred', 'handed back');
  assert.equal(subjectsOf(f, 'mail').length, 0, 'held while the bot cannot run');
  reason = null;
  assert.equal(await f.service.poll(account.id), 0, 'the drain delivers it, not the new-mail walk');
  assert.deepEqual(subjectsOf(f, 'mail'), ['넘길 메일']);
  const turnId = `turn-${f.submissions.findIndex(item => item.options?.source === 'mail') + 1}`;
  assert.deepEqual(f.routed().filter(row => row.mailKey === mailKey), [{ mailKey, turnId, reason: null }], 'the same record, now with the turn');
  assert.equal(f.owners.api.owner(mailKey)!.inboxTurnId, turnId);
  await f.owners.api.drain('imap');
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(subjectsOf(f, 'mail').length, 1, 'exactly one inbox turn');
  assert.equal(taskRegistry(f.store).taskByKey(f.bot.id, mailKey)?.kind, 'imap');
});

test('the poll never starts while one is running for the account, and a manual poll route reports what it handed over', async t => {
  const f = await fixture(t);
  const account = await f.add();
  f.imap.addMail('one'); f.imap.addMail('two');
  const [a, b] = await Promise.all([f.service.poll(account.id), f.service.poll(account.id)]);
  assert.deepEqual([a, b], [2, 2], 'one poll, shared');
  assert.equal(f.submissions.length, 2);
  f.imap.addMail('three');
  const manual = await f.request(`/api/imap/accounts/${account.id}/poll`, 'POST');
  assert.equal(manual.status, 200, manual.text);
  assert.equal(JSON.parse(manual.text).delivered, 1);
  assert.equal(JSON.parse(manual.text).account.lastUid, 3);
});

test('an unreachable server is an error shown on the account, polling retries; deleting a bot falls the account back to the request bot', async t => {
  const f = await fixture(t);
  f.store.db.exec(PRODUCT_TABLE);
  const account = await f.add();
  await f.imap.close();
  await assert.rejects(f.service.poll(account.id), /연결할 수 없습니다/);
  const down = (await f.status()).accounts[0]!;
  assert.equal(down.status, 'error');
  assert.match(down.error ?? '', /새 메일 확인 실패/);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM imap_account_log WHERE kind = 'error'").get()!.n, 1);
  const other = f.store.create('claude', undefined, 'Another').session;
  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { routeSessionId: other.id })).status, 200);
  for (const cleanup of f.context.beforeDeleteSession) await cleanup(other.id);
  assert.equal((await f.status()).accounts[0]!.routeSessionId, null);
});

// ---------- M2 acceptance ----------

const mailRoutine = (f: Fixture, accountId: string) => f.store.db.prepare('SELECT 1 FROM automation_routines WHERE enabled=1 AND data LIKE ?').get(`%${accountId}%`);
const historyOf = (f: Fixture, mailKey: string) => f.store.db.prepare("SELECT state, notify FROM mail_owner_history WHERE mail_key=? AND to_owner='inbox' ORDER BY id").all(mailKey).map(row => ({ ...row }));

test('an IMAP mail routine takes its mail first: polled with delivery off and the position kept, automated mail reaches it, older and own mail are left out, no inbox turn', async t => {
  const f = await fixture(t);
  const account = await f.add();
  imapRoutine(f, account.id, '견적 루틴', ['*@corp.example']);
  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { deliver: false })).status, 200);
  assert.equal((await f.status()).accounts[0]!.lastUid, 0, 'delivery off while a routine listens: the position is kept');
  const quote = f.imap.addMail('견적 요청', { from: { address: 'kim@corp.example' } });
  const other = f.imap.addMail('Other', { from: { address: 'carol@example.com' } });
  const news = f.imap.addMail('Newsletter', { from: { address: 'news@corp.example' }, automated: true });
  const mine = f.imap.addMail('Note to self', { from: { address: USER } });
  const old = f.imap.addMail('Old corp mail', { from: { address: 'park@corp.example' }, receivedAt: new Date(Date.now() - 2 * 3_600_000) });
  assert.equal(await f.service.poll(account.id), 0, 'nothing reaches the 받은 요청 bot');
  const reasonOf = (uid: number) => f.routed().filter(row => row.mailKey === f.key(account, uid)).map(row => [row.turnId, row.reason]);
  assert.deepEqual(reasonOf(quote), [[null, '루틴 처리']]);
  assert.deepEqual(reasonOf(other), [[null, '받은 요청 봇 전달 꺼짐 → 전달 안 함']]);
  assert.deepEqual(reasonOf(news), [[null, '루틴 처리']], 'automated mail reaches a routine that includes it');
  assert.deepEqual(reasonOf(mine), [[null, '내가 보낸 메일 → 전달 안 함']]);
  assert.deepEqual(reasonOf(old), [[null, '받은 요청 봇 전달 꺼짐 → 전달 안 함']], 'mail from before the routine was turned on never triggers it');
  assert.equal(f.owners.api.owner(f.key(account, mine)), undefined, 'own mail is never offered to anyone');
  assert.equal(f.owners.api.owner(f.key(account, old))!.owner, 'inbox');
  await settle(() => subjectsOf(f, 'routine').length === 1, 'the routine runs the first mail; the next waits for it');
  const run = f.submissions.find(item => item.options?.source === 'routine')!;
  assert.equal(run.options?.receivedMail?.mailKey, f.key(account, quote));
  assert.equal(subjectsOf(f, 'mail').length, 0);
  assert.equal((await f.status()).accounts[0]!.lastUid, old);

  // Nobody listens any more: the next poll drops the position again.
  f.store.db.prepare('UPDATE automation_routines SET enabled=0').run();
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal((await f.status()).accounts[0]!.lastUid, null);
});

test('IMAP: an unmatched mail is exactly one inbox turn, a matched one is a routine run with a 루틴 처리 row; automated mail is skipped by the inbox; no 받은 요청 bot holds only inbox mail', async t => {
  const f = await fixture(t);
  const account = await f.add({ routeSessionId: null });
  imapRoutine(f, account.id, '견적 루틴', ['*@corp.example']);
  const held = f.imap.addMail('Inbox mail', { from: { address: 'carol@example.com' } });
  const claimed = f.imap.addMail('견적 요청', { from: { address: 'kim@corp.example' } });
  const behind = f.imap.addMail('Later inbox', { from: { address: 'dan@example.com' } });
  assert.equal(await f.service.poll(account.id), 0, 'no bot for the inbox yet');
  assert.deepEqual(f.routed().map(row => [row.mailKey, row.reason]), [[f.key(account, claimed), '루틴 처리']]);
  assert.equal(f.owners.api.owner(f.key(account, claimed))!.owner, 'routine');
  assert.equal(f.owners.api.owner(f.key(account, behind))!.owner, 'inbox');
  await settle(() => subjectsOf(f, 'routine').length === 1, 'the routine ran');
  assert.equal(subjectsOf(f, 'mail').length, 0);
  assert.equal((await f.status()).accounts[0]!.lastUid, held - 1);

  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { routeSessionId: f.bot.id })).status, 200);
  const robot = f.imap.addMail('Robot', { from: { address: 'robot@example.com' }, automated: true });
  assert.equal(await f.service.poll(account.id), 2);
  assert.deepEqual(subjectsOf(f, 'mail'), ['Inbox mail', 'Later inbox']);
  assert.equal(f.routed().find(row => row.mailKey === f.key(account, robot))!.reason, '자동 발송 메일 → 전달 안 함', 'the inbox skips automated mail');
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(subjectsOf(f, 'mail').length, 2, 'each mail is handed over once');
  assert.equal(subjectsOf(f, 'routine').length, 1);
});

test('IMAP: turning a routine on takes the starting point at once on an account with no position, and the account is checked and listed', async t => {
  // Polling on its own timers (as in the app): turning the routine on checks the mailbox now instead of after the interval.
  const f = await fixture(t, { autoPoll: true });
  const account = await f.add();
  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { deliver: false })).status, 200);
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal((await f.status()).accounts[0]!.lastUid, null, 'nobody takes the mail');
  const routine = imapRoutine(f, account.id, '견적 루틴', ['*@corp.example']);
  f.store.db.prepare('UPDATE automation_routines SET enabled=0, data=? WHERE id=?').run(JSON.stringify({ ...routine, enabled: false, enabledAt: null }), routine.id);
  const before = f.imap.addMail('While off', { from: { address: 'kim@corp.example' } });
  assert.equal((await f.request(`/api/routines/${routine.id}`, 'PATCH', { enabled: true })).status, 200);
  await settle(() => (f.store.db.prepare('SELECT last_uid AS lastUid FROM imap_accounts').get() as { lastUid: number | null }).lastUid === before, 'baseline taken on enable');
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(f.routed().length, 0, 'mail from before the routine was turned on is not replayed');
  // The mailbox dates mail to the second: a mail dated just after the routine was turned on.
  f.imap.addMail('견적 요청', { from: { address: 'kim@corp.example' }, receivedAt: new Date(Date.now() + 2000) });
  await f.service.poll(account.id);
  await settle(() => subjectsOf(f, 'routine').length === 1, 'new mail runs the routine');

  const orphan = f.automation.api.installForBot(f.bot.id, { skills: [], routines: [{ name: '없는 계정', prompt: 'x', schedule: { kind: 'provider', timezone: 'UTC', provider: 'imap', connectionId: 'gone', event: 'mail', source: '' } }] }).routines[0]!;
  const refused = await f.request(`/api/routines/${orphan.id}`, 'PATCH', { enabled: true });
  assert.deepEqual([refused.status, JSON.parse(refused.text).error], [409, 'IMAP 메일함 연결 없음. 플러그인 → IMAP 메일에서 연결합니다.']);
  // A refused login: turning a routine on is refused with the reason, and no connection is tried.
  f.imap.users.set(USER, 'rotated');
  await assert.rejects(f.service.poll(account.id), /로그인 실패/);
  const logins = f.imap.logins.length;
  const paused = f.automation.api.installForBot(f.bot.id, { skills: [], routines: [{ name: '비밀번호 바뀐 계정', prompt: 'x', schedule: { kind: 'provider', timezone: 'UTC', provider: 'imap', connectionId: account.id, event: 'mail', source: '' } }] }).routines[0]!;
  const blocked = await f.request(`/api/routines/${paused.id}`, 'PATCH', { enabled: true });
  assert.deepEqual([blocked.status, JSON.parse(blocked.text).error], [409, '로그인 실패: 아이디 또는 앱 비밀번호 확인. 플러그인 → IMAP 메일에서 앱 비밀번호를 다시 넣으세요.']);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.imap.logins.length, logins, 'no login attempt with the refused password');
  const sources = JSON.parse((await f.call('event_sources_list', {})).text) as { sources: { provider: string; connections: { connectionId: string; label: string; account: string; state: string }[] }[] };
  assert.deepEqual(sources.sources.find(item => item.provider === 'imap')!.connections.map(item => [item.connectionId, item.label, item.account, item.state]), [[account.id, account.label, USER, 'error']]);
  assert.ok(mailRoutine(f, account.id));
});

test('IMAP: a mail handed back goes to the request bot exactly once in place; a gated or refusing inbox holds it with the routine row restored; automated mail is not delivered; the request stays the same', async t => {
  let reason: string | null = null;
  let refuse = false;
  const f = await fixture(t, { readiness: async () => reason });
  const submit = f.context.submit;
  f.context.submit = async (sessionId, text, options) => { if (refuse && options?.source === 'mail') throw new Error('대기열 가득'); return submit(sessionId, text, options); };
  const account = await f.add();
  imapRoutine(f, account.id, '견적 루틴', ['*@corp.example']);
  f.imap.addMail('First', { from: { address: 'kim@corp.example' } });
  const handed = f.imap.addMail('Handed back', { from: { address: 'lee@corp.example' } });
  const robot = f.imap.addMail('Robot', { from: { address: 'bot@corp.example' }, automated: true });
  const mailKey = f.key(account, handed);
  assert.equal(await f.service.poll(account.id), 0);
  await settle(() => subjectsOf(f, 'routine').length === 1, 'first run');
  const taskBefore = taskRegistry(f.store).taskByKey(f.bot.id, mailKey)!;
  assert.equal(taskBefore.kind, 'imap', 'the routine claimed the request');

  // The routine is paused while both mails still wait: they go back to the inbox, which is gated.
  reason = 'Docker 이미지 없음';
  assert.equal(f.automation.api.pauseRoutinesForConnection(account.id), 1);
  const first = f.submissions.findIndex(item => item.options?.source === 'routine');
  f.emit(`turn-${first + 1}`, { type: 'status', status: 'completed' });
  await settle(() => f.owners.api.owner(mailKey)?.state === 'transferred' && f.owners.api.owner(f.key(account, robot))?.state === 'skipped_automated', 'handed back');
  assert.equal(subjectsOf(f, 'mail').length, 0, 'gated: held');
  assert.deepEqual(f.routed().filter(row => row.mailKey === mailKey).map(row => [row.turnId, row.reason]), [[null, '루틴 처리']]);

  // Open but refusing: the record is restored and the mail stays held.
  reason = null; refuse = true;
  await f.service.poll(account.id);
  assert.deepEqual(f.routed().filter(row => row.mailKey === mailKey).map(row => [row.turnId, row.reason]), [[null, '루틴 처리']], 'row restored after the refusal');
  assert.equal(f.owners.api.owner(mailKey)!.state, 'transferred');
  assert.equal(subjectsOf(f, 'mail').length, 0);

  refuse = false;
  await f.service.poll(account.id);
  assert.deepEqual(subjectsOf(f, 'mail'), ['Handed back']);
  const turnId = `turn-${f.submissions.findIndex(item => item.options?.source === 'mail') + 1}`;
  assert.deepEqual(f.routed().filter(row => row.mailKey === mailKey), [{ mailKey, turnId, reason: null }], 'the same row, now with the turn');
  assert.equal(f.owners.api.owner(mailKey)!.inboxTurnId, turnId);
  await f.owners.api.drain('imap');
  assert.equal(await f.service.poll(account.id), 0);
  assert.equal(subjectsOf(f, 'mail').length, 1, 'exactly one inbox turn');
  assert.equal(f.owners.api.owner(f.key(account, robot))!.state, 'skipped_automated');
  assert.equal(f.submissions.some(item => item.text.includes('Robot')), false, 'automated mail is not delivered');
  // The inbox turn itself is bound to the request the routine had: not a new one.
  const inbox = f.submissions.find(item => item.options?.source === 'mail')!;
  assert.equal(taskRegistry(f.store).boundTask(inbox.sessionId, turnId)?.id, taskBefore.id, 'the inbox works on the same shared request');
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM cabinet_tasks WHERE key=?").get(mailKey)!.n, 1, 'one request for the mail');
  assert.ok(taskRegistry(f.store).detail(taskBefore.id)!.history.some(entry => entry.action === 'handed'));
});

test('IMAP: with delivery off a mail handed back is lost quietly (no notice for the user own setting)', async t => {
  const f = await fixture(t);
  const account = await f.add();
  imapRoutine(f, account.id, '견적 루틴', ['*@corp.example']);
  f.imap.addMail('First', { from: { address: 'kim@corp.example' } });
  const second = f.imap.addMail('Second', { from: { address: 'lee@corp.example' } });
  const mailKey = f.key(account, second);
  assert.equal(await f.service.poll(account.id), 0);
  await settle(() => subjectsOf(f, 'routine').length === 1, 'first run');
  assert.equal((await f.request(`/api/imap/accounts/${account.id}`, 'PATCH', { deliver: false })).status, 200);
  assert.equal(f.automation.api.pauseRoutinesForConnection(account.id), 1);
  const first = f.submissions.findIndex(item => item.options?.source === 'routine');
  f.emit(`turn-${first + 1}`, { type: 'status', status: 'completed' });
  await settle(() => f.owners.api.owner(mailKey)?.state === 'transferred' || f.owners.api.owner(mailKey)?.state === 'orphaned', 'handed back');
  await f.owners.api.drain('imap');
  await settle(() => f.owners.api.owner(mailKey)?.state === 'orphaned', 'orphaned');
  assert.equal(subjectsOf(f, 'mail').length, 0);
  const orphaned = historyOf(f, mailKey).filter(row => row.state === 'orphaned');
  assert.deepEqual(orphaned.map(row => row.notify), [0], 'delivery off is the user own setting: no notice');
});

/** One mail a routine handed back to a 받은 요청 bot that cannot run yet: its key, `transferred`, with its `루틴 처리` record. */
async function handedBackMail(f: Fixture, account: ImapAccountInfo, hold: (reason: string | null) => void) {
  imapRoutine(f, account.id, '견적 루틴');
  f.imap.addMail('First');
  const mailKey = f.key(account, f.imap.addMail('넘길 메일'));
  assert.equal(await f.service.poll(account.id), 0);
  await settle(() => subjectsOf(f, 'routine').length === 1, 'first run');
  hold('Docker 이미지 없음');
  assert.equal(f.automation.api.pauseRoutinesForConnection(account.id), 1);
  f.emit(`turn-${f.submissions.findIndex(item => item.options?.source === 'routine') + 1}`, { type: 'status', status: 'completed' });
  await settle(() => f.owners.api.owner(mailKey)?.state === 'transferred', 'handed back');
  hold(null);
  return mailKey;
}

test('a crash after the pending marker but before the submit: the next start frees the handed-back IMAP mail and it is delivered once', async t => {
  let reason: string | null = null;
  const f = await fixture(t, { readiness: async () => reason });
  const account = await f.add();
  const mailKey = await handedBackMail(f, account, next => { reason = next; });
  f.store.db.prepare("UPDATE imap_routed SET turn_id = 'pending:crashed', route_error = NULL WHERE mail_key = ?").run(mailKey);
  await f.owners.api.drain('imap');
  assert.equal(subjectsOf(f, 'mail').length, 0, 'a leftover marker holds the mail');
  await f.restart();
  assert.deepEqual(f.routed().filter(row => row.mailKey === mailKey), [{ mailKey, turnId: null, reason: '루틴 처리' }]);
  await f.owners.api.drain('imap');
  const mail = f.submissions.filter(item => item.options?.source === 'mail');
  assert.deepEqual(mail.map(item => item.options?.mailKey), [mailKey], 'delivered once, carrying the mail key it can be found by');
  const turnId = `turn-${f.submissions.indexOf(mail[0]!) + 1}`;
  assert.deepEqual(f.routed().filter(row => row.mailKey === mailKey), [{ mailKey, turnId, reason: null }]);
  assert.equal(f.owners.api.owner(mailKey)!.inboxTurnId, turnId);
  await f.restart();
  await f.owners.api.drain('imap');
  assert.equal(subjectsOf(f, 'mail').length, 1, 'exactly one 받은 요청 turn');
});

test('a crash after the submit but before the turn was recorded: the next start records that turn and the IMAP mail is not submitted again', async t => {
  let reason: string | null = null;
  const f = await fixture(t, { readiness: async () => reason });
  const account = await f.add();
  const mailKey = await handedBackMail(f, account, next => { reason = next; });
  f.store.db.prepare("UPDATE imap_routed SET turn_id = 'pending:crashed', route_error = NULL WHERE mail_key = ?").run(mailKey);
  f.store.db.prepare("INSERT INTO task_queue (turn_id, session_id, prompt, options, status, created_at) VALUES ('turn-accepted', ?, '', ?, 'completed', ?)").run(f.bot.id, JSON.stringify({ source: 'mail', mailKey }), new Date().toISOString());
  await f.restart();
  assert.deepEqual(f.routed().filter(row => row.mailKey === mailKey), [{ mailKey, turnId: 'turn-accepted', reason: null }]);
  await f.owners.api.drain('imap');
  assert.equal(subjectsOf(f, 'mail').length, 0, 'not submitted a second time');
  assert.deepEqual([f.owners.api.owner(mailKey)!.state, f.owners.api.owner(mailKey)!.inboxTurnId], ['delivered', 'turn-accepted']);
});

test('a marker that replaced an earlier turn is put back to that turn at the next start unless a new turn was accepted', async t => {
  let reason: string | null = null;
  const f = await fixture(t, { readiness: async () => reason });
  const account = await f.add();
  const mailKey = await handedBackMail(f, account, next => { reason = next; });
  await f.owners.api.drain('imap');
  const earlier = f.routed().find(row => row.mailKey === mailKey)!.turnId!;
  const queue = f.store.db.prepare("INSERT OR REPLACE INTO task_queue (turn_id, session_id, prompt, options, status, created_at) VALUES (?, ?, '', ?, ?, ?)");
  queue.run(earlier, f.bot.id, JSON.stringify({ source: 'mail', mailKey }), 'failed', new Date().toISOString());
  const mark = () => f.store.db.prepare('UPDATE imap_routed SET turn_id = ? WHERE mail_key = ?').run(`pending:crashed:${earlier}`, mailKey);
  mark();
  await f.restart();
  assert.deepEqual(f.routed().filter(row => row.mailKey === mailKey), [{ mailKey, turnId: earlier, reason: null }]);
  await f.owners.api.drain('imap');
  assert.equal(subjectsOf(f, 'mail').length, 1, 'nothing was sent again');
  mark();
  queue.run('turn-accepted', f.bot.id, JSON.stringify({ source: 'mail', mailKey }), 'queued', new Date().toISOString());
  await f.restart();
  assert.deepEqual(f.routed().filter(row => row.mailKey === mailKey), [{ mailKey, turnId: 'turn-accepted', reason: null }]);
  assert.equal(subjectsOf(f, 'mail').length, 1);
});

test('IMAP results: the last day\'s turns by how they ended, with a refresh when one ends', async t => {
  const f = await fixture(t);
  const account = await f.add();
  for (const subject of ['Done', 'Failed', 'Running']) f.imap.addMail(subject);
  assert.equal(await f.service.poll(account.id), 3);
  f.turn('turn-1', 'completed'); f.turn('turn-2', 'failed'); f.turn('turn-3', 'queued');
  assert.deepEqual((await f.status()).results, { running: 1, completed: 1, failed: 1, cancelled: 0, expired: 0, retryable: 1 });
  f.store.db.prepare('UPDATE imap_routed SET routed_at = ? WHERE turn_id = ?').run(new Date(Date.now() - 25 * 3_600_000).toISOString(), 'turn-2');
  assert.equal((await f.status()).results.failed, 0, 'older than a day is not counted');
  f.changes.length = 0;
  f.emit('turn-3', { type: 'status', status: 'running' });
  f.emit('turn-9', { type: 'status', status: 'failed' });
  assert.deepEqual(f.changes, []);
  f.emit('turn-3', { type: 'status', status: 'failed' });
  assert.deepEqual(f.changes, ['imap']);
});

test('an IMAP mail whose turn failed is handed over again with its record kept; a refusal leaves it failed', async t => {
  let reason: string | null = null;
  const f = await fixture(t, { readiness: async () => reason });
  const account = await f.add();
  const redo = f.imap.addMail('Please redo'), done = f.imap.addMail('Finished');
  assert.equal(await f.service.poll(account.id), 2);
  f.turn('turn-1', 'failed'); f.turn('turn-2', 'completed');
  const turnOf = (uid: number) => f.routed().find(row => row.mailKey === f.key(account, uid))!.turnId;

  reason = 'Docker 이미지 없음';
  assert.deepEqual(JSON.parse((await f.request('/api/imap/reprocess', 'POST')).text), { requeued: 0, held: `봇 대기: ${reason}` });
  reason = null;
  f.failSubmits('대기열이 가득 찼습니다.');
  const refused = JSON.parse((await f.request('/api/imap/reprocess', 'POST')).text) as { requeued: number; held: string };
  assert.equal(refused.requeued, 0); assert.match(refused.held, /가득/);
  assert.equal(turnOf(redo), 'turn-1', 'the failed record is still there, still retryable');
  f.failSubmits(undefined);

  f.changes.length = 0;
  assert.deepEqual(JSON.parse((await f.request('/api/imap/reprocess', 'POST')).text), { requeued: 1, held: null });
  assert.deepEqual(subjectsOf(f, 'mail'), ['Please redo', 'Finished', 'Please redo']);
  assert.equal(f.submissions[2]!.options?.mailKey, f.key(account, redo));
  assert.equal(turnOf(redo), 'turn-3');
  assert.equal(turnOf(done), 'turn-2', 'finished work is not repeated');
  assert.equal(f.routed().length, 2);
  assert.ok(f.changes.includes('imap'));
  assert.equal((await f.status()).results.retryable, 0, 'the new turn has not failed');
  assert.deepEqual(JSON.parse((await f.request('/api/imap/reprocess', 'POST')).text), { requeued: 0, held: null });
});

test('overlapping IMAP reprocess calls resend a failed mail once', async t => {
  const f = await fixture(t);
  const account = await f.add();
  const uid = f.imap.addMail('Please redo');
  assert.equal(await f.service.poll(account.id), 1);
  f.turn('turn-1', 'failed');
  const replies = await Promise.all([f.request('/api/imap/reprocess', 'POST'), f.request('/api/imap/reprocess', 'POST')]);
  assert.deepEqual(replies.map(reply => (JSON.parse(reply.text) as { requeued: number }).requeued).sort(), [0, 1]);
  assert.equal(f.submissions.length, 2, 'one first delivery and one resend');
  assert.equal(f.routed().find(row => row.mailKey === f.key(account, uid))!.turnId, 'turn-2');
});

test('a crash while a failed IMAP mail was being handed over again: the next start puts back the earlier turn and sends nothing', async t => {
  const f = await fixture(t);
  const account = await f.add();
  const uid = f.imap.addMail('Please redo');
  assert.equal(await f.service.poll(account.id), 1);
  f.turn('turn-1', 'failed');
  f.store.db.prepare('UPDATE imap_routed SET turn_id = ? WHERE mail_key = ?').run('pending:crashed:turn-1', f.key(account, uid));
  await f.restart();
  assert.equal(f.routed().find(row => row.mailKey === f.key(account, uid))!.turnId, 'turn-1');
  assert.equal(f.submissions.length, 1, 'nothing was sent again');
  assert.equal((f.store.db.prepare('SELECT q.status FROM imap_routed r JOIN task_queue q ON q.turn_id = r.turn_id').get() as { status: string }).status, 'failed', 'the failed turn is back, still retryable');
});
