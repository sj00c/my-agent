import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, constants, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Request } from 'express';
import { z } from 'zod';
import { FeatureError, route } from './feature-context.js';
import type { FeatureContext } from './feature-context.js';
import type { WebAuthnDevice, WebAuthnRequestView, WebAuthnStage, WebAuthnStatus } from '../shared/computer.js';

/**
 * Security-key forwarding for the isolated Docker browser.
 * The browser page only supplies WebAuthn options; the origin always comes from the Chromium execution context,
 * the host builds clientDataJSON itself, and libfido2's fido2-assert/fido2-cred talk to an attached USB/NFC key.
 * Platform passkeys (iCloud Keychain, Touch ID) are not reachable through this path.
 */

export type WebAuthnErrorName = 'NotAllowedError' | 'SecurityError' | 'NotSupportedError' | 'InvalidStateError' | 'AbortError' | 'UnknownError';
export class WebAuthnError extends Error {
  constructor(readonly code: WebAuthnErrorName, message: string) { super(message); }
}
export class Fido2Error extends Error {
  /** `detail` is stderr tail for setup diagnostics only; fido2 tool output never reaches the page or model. */
  constructor(readonly code: string, readonly detail = '') { super(code); }
}

export const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
function bytes(value: string, label: string, min: number, max: number): Buffer {
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length < min || decoded.length > max) throw new WebAuthnError('NotAllowedError', `${label} 길이가 올바르지 않습니다.`);
  return decoded;
}
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest();

/** WebAuthn secure-context origins: HTTPS, or HTTP only for localhost names. */
export function secureOrigin(origin: string): URL {
  let url: URL;
  try { url = new URL(origin); } catch { throw new WebAuthnError('SecurityError', '보안 출처가 아닌 페이지입니다.'); }
  if (url.origin !== origin) throw new WebAuthnError('SecurityError', '보안 출처가 아닌 페이지입니다.');
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname.endsWith('.localhost'))) return url;
  throw new WebAuthnError('SecurityError', '보안 키는 HTTPS 페이지에서만 사용할 수 있습니다.');
}
/** RP ID must be the origin host or a dot-bounded registrable suffix of it (no IP suffixes, no bare TLDs). */
export function rpIdFor(origin: string, requested: unknown): string {
  const host = secureOrigin(origin).hostname;
  if (requested === undefined || requested === null) return host;
  if (typeof requested !== 'string' || !requested || requested.length > 253 || /[/:?#@\s\\]/.test(requested)) throw new WebAuthnError('SecurityError', 'RP ID가 올바르지 않습니다.');
  let rp: string;
  try { rp = new URL(`https://${requested}`).hostname; } catch { throw new WebAuthnError('SecurityError', 'RP ID가 올바르지 않습니다.'); }
  if (rp === host) return rp;
  const ip = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
  if (ip || !rp.includes('.') || rp.startsWith('.') || !host.endsWith(`.${rp}`)) throw new WebAuthnError('SecurityError', `RP ID ${rp}는 ${host} 출처에서 사용할 수 없습니다.`);
  return rp;
}
export function clientDataJSON(kind: 'get' | 'create', challenge: Uint8Array, origin: string): Buffer {
  return Buffer.from(JSON.stringify({ type: kind === 'get' ? 'webauthn.get' : 'webauthn.create', challenge: b64url(challenge), origin, crossOrigin: false }));
}

type Verification = 'required' | 'preferred' | 'discouraged';
const algorithms: Record<number, 'es256' | 'eddsa' | 'rs256'> = { [-7]: 'es256', [-8]: 'eddsa', [-257]: 'rs256' };
export interface Ceremony {
  kind: 'get' | 'create';
  origin: string;
  rpId: string;
  challenge: Buffer;
  timeoutMs: number;
  userVerification: Verification;
  allow: Buffer[];
  exclude: Buffer[];
  rpName?: string;
  user?: { id: Buffer; name: string; displayName?: string };
  algorithm?: number;
  residentKey: Verification;
  attestation: 'none' | 'indirect' | 'direct' | 'enterprise';
}
// Page-supplied JSON from the injected bridge. Unknown enum strings fall back to WebAuthn defaults, as browsers do.
const encoded = z.string().regex(/^[A-Za-z0-9_-]*$/).max(1400);
const displayName = z.string().max(256).regex(/^[^\0-\x1f\x7f]*$/).nullish();
const descriptorList = z.array(z.object({ type: z.string(), id: encoded })).max(64).nullish();
const verificationValue = z.string().nullish().transform((value): Verification => value === 'required' || value === 'discouraged' ? value : 'preferred');
const timeoutValue = z.number().nullish().transform(value => Math.min(300000, Math.max(30000, value != null && Number.isFinite(value) ? value : 120000)));
const getOptions = z.object({ challenge: encoded, rpId: z.string().nullish(), timeout: timeoutValue, userVerification: verificationValue, allowCredentials: descriptorList, mediation: z.string().nullish() });
const createOptions = z.object({
  challenge: encoded, timeout: timeoutValue, excludeCredentials: descriptorList, attestation: z.string().nullish(),
  rp: z.object({ id: z.string().nullish(), name: displayName }).nullish(),
  user: z.object({ id: encoded, name: displayName, displayName }),
  pubKeyCredParams: z.array(z.object({ type: z.string(), alg: z.number().nullable() })).max(32).nullish(),
  authenticatorSelection: z.object({ authenticatorAttachment: z.string().nullish(), residentKey: z.string().nullish(), requireResidentKey: z.boolean().nullish(), userVerification: verificationValue }).nullish(),
});
const credentialIds = (list: { type: string; id: string }[] | null | undefined) => (list ?? []).filter(item => item.type === 'public-key').map(item => bytes(item.id, '자격 증명 ID', 1, 1023));
/** Parses page-supplied options. `origin` must come from the browser's execution context, never from the page payload. */
export function parseCeremony(kind: 'get' | 'create', origin: string, raw: unknown): Ceremony {
  secureOrigin(origin);
  if (kind === 'get') {
    const parsed = getOptions.safeParse(raw);
    if (!parsed.success) throw new WebAuthnError('NotAllowedError', 'WebAuthn 요청 옵션이 올바르지 않습니다.');
    const input = parsed.data;
    if (input.mediation === 'conditional') throw new WebAuthnError('NotSupportedError', '자동완성(조건부) 패스키 UI는 지원되지 않습니다.');
    return { kind, origin, rpId: rpIdFor(origin, input.rpId), challenge: bytes(input.challenge, '챌린지', 1, 1024), timeoutMs: input.timeout, userVerification: input.userVerification, allow: credentialIds(input.allowCredentials), exclude: [], residentKey: 'discouraged', attestation: 'none' };
  }
  const parsed = createOptions.safeParse(raw);
  if (!parsed.success) throw new WebAuthnError('NotAllowedError', 'WebAuthn 등록 옵션이 올바르지 않습니다.');
  const input = parsed.data, selection = input.authenticatorSelection;
  if (selection?.authenticatorAttachment === 'platform') throw new WebAuthnError('NotAllowedError', '플랫폼 패스키(iCloud 키체인·Touch ID)는 지원되지 않습니다. 외부 보안 키만 사용할 수 있습니다.');
  const params = input.pubKeyCredParams?.length ? input.pubKeyCredParams : [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }];
  const algorithm = params.find(item => item.type === 'public-key' && item.alg !== null && item.alg in algorithms)?.alg ?? undefined;
  if (algorithm === undefined) throw new WebAuthnError('NotSupportedError', '보안 키가 지원하는 서명 알고리즘(ES256·EdDSA·RS256)이 요청에 없습니다.');
  const residentKey: Verification = selection?.requireResidentKey === true ? 'required' : selection?.residentKey === 'required' || selection?.residentKey === 'preferred' ? selection.residentKey : 'discouraged';
  const attestation = input.attestation === 'direct' || input.attestation === 'indirect' || input.attestation === 'enterprise' ? input.attestation : 'none';
  return {
    kind, origin, rpId: rpIdFor(origin, input.rp?.id), challenge: bytes(input.challenge, '챌린지', 1, 1024), timeoutMs: input.timeout,
    userVerification: selection?.userVerification ?? 'preferred', allow: [], exclude: credentialIds(input.excludeCredentials),
    ...(input.rp?.name ? { rpName: input.rp.name } : {}),
    user: { id: bytes(input.user.id, '사용자 핸들', 1, 64), name: input.user.name || input.user.displayName || 'user', ...(input.user.displayName ? { displayName: input.user.displayName } : {}) },
    algorithm, residentKey, attestation,
  };
}

// Minimal deterministic CBOR for authenticator data and attestation objects.
type Cbor = number | string | Buffer | boolean | null | Cbor[] | Map<Cbor, Cbor>;
function head(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([major << 5 | length]);
  if (length < 0x100) return Buffer.from([major << 5 | 24, length]);
  if (length < 0x10000) { const out = Buffer.alloc(3); out[0] = major << 5 | 25; out.writeUInt16BE(length, 1); return out; }
  const out = Buffer.alloc(5); out[0] = major << 5 | 26; out.writeUInt32BE(length, 1); return out;
}
export function cborEncode(value: Cbor): Buffer {
  if (typeof value === 'number') { if (!Number.isSafeInteger(value) || Math.abs(value) > 0xffffffff) throw new Error('CBOR integer range'); return value >= 0 ? head(0, value) : head(1, -1 - value); }
  if (typeof value === 'string') { const text = Buffer.from(value); return Buffer.concat([head(3, text.length), text]); }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (value === false) return Buffer.from([0xf4]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === null) return Buffer.from([0xf6]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cborEncode)]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, item]) => [cborEncode(key), cborEncode(item)])]);
}
export function cborDecode(buffer: Buffer, start = 0, depth = 0): { value: Cbor; end: number } {
  if (depth > 16 || start >= buffer.length) throw new Error('CBOR truncated');
  const first = buffer[start], major = first >> 5, info = first & 31;
  let offset = start + 1, length: number;
  if (info < 24) length = info;
  else if (info === 24) { length = buffer.readUInt8(offset); offset += 1; }
  else if (info === 25) { length = buffer.readUInt16BE(offset); offset += 2; }
  else if (info === 26) { length = buffer.readUInt32BE(offset); offset += 4; }
  else if (major === 7 && info >= 20 && info <= 22) length = info;
  else throw new Error('Unsupported CBOR');
  if (major === 0) return { value: length, end: offset };
  if (major === 1) return { value: -1 - length, end: offset };
  if (major === 2 || major === 3) {
    if (offset + length > buffer.length) throw new Error('CBOR truncated');
    const data = buffer.subarray(offset, offset + length);
    return { value: major === 2 ? Buffer.from(data) : data.toString('utf8'), end: offset + length };
  }
  if (major === 4) { const items: Cbor[] = []; for (let i = 0; i < length; i++) { const next = cborDecode(buffer, offset, depth + 1); items.push(next.value); offset = next.end; } return { value: items, end: offset }; }
  if (major === 5) { const map = new Map<Cbor, Cbor>(); for (let i = 0; i < length; i++) { const key = cborDecode(buffer, offset, depth + 1); const item = cborDecode(buffer, key.end, depth + 1); map.set(key.value, item.value); offset = item.end; } return { value: map, end: offset }; }
  if (major === 7) return { value: length === 20 ? false : length === 21 ? true : null, end: offset };
  throw new Error('Unsupported CBOR');
}
/** libfido2 prints authenticator data as a CBOR byte string; unwrap it to the raw WebAuthn bytes. */
export function unwrapAuthData(encoded: Buffer): Buffer {
  const decoded = cborDecode(encoded);
  if (!Buffer.isBuffer(decoded.value) || decoded.end !== encoded.length) throw new WebAuthnError('UnknownError', '보안 키 응답 형식이 올바르지 않습니다.');
  return decoded.value;
}
export interface AuthData { rpIdHash: Buffer; flags: number; credentialId?: Buffer; publicKey?: Map<Cbor, Cbor> }
export function parseAuthData(data: Buffer): AuthData {
  if (data.length < 37) throw new WebAuthnError('UnknownError', '인증 데이터가 너무 짧습니다.');
  const result: AuthData = { rpIdHash: data.subarray(0, 32), flags: data[32] };
  if (result.flags & 0x40) {
    if (data.length < 55) throw new WebAuthnError('UnknownError', '자격 증명 데이터가 잘렸습니다.');
    const length = data.readUInt16BE(53);
    result.credentialId = data.subarray(55, 55 + length);
    const key = cborDecode(data, 55 + length);
    if (!(key.value instanceof Map)) throw new WebAuthnError('UnknownError', '공개 키 형식이 올바르지 않습니다.');
    result.publicKey = key.value;
  }
  return result;
}
/** Converts a COSE public key to DER SPKI for AuthenticatorAttestationResponse.getPublicKey(). */
export function coseToSpki(key: Map<Cbor, Cbor>): Buffer | null {
  const part = (label: number) => { const value = key.get(label); return Buffer.isBuffer(value) ? value.toString('base64url') : undefined; };
  try {
    if (key.get(1) === 2 && key.get(-1) === 1) return createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: part(-2), y: part(-3) }, format: 'jwk' }).export({ type: 'spki', format: 'der' });
    if (key.get(1) === 1 && key.get(-1) === 6) return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: part(-2) }, format: 'jwk' }).export({ type: 'spki', format: 'der' });
    if (key.get(1) === 3) return createPublicKey({ key: { kty: 'RSA', n: part(-1), e: part(-2) }, format: 'jwk' }).export({ type: 'spki', format: 'der' });
  } catch { return null; }
  return null;
}

export interface DeviceInfo { fido2: boolean; pinSet: boolean; rk: boolean; credMgmt: boolean; pinRetries: number | null }
export interface Fido2Tools {
  available(): Promise<boolean>;
  devices(signal: AbortSignal): Promise<WebAuthnDevice[]>;
  info(device: string, signal: AbortSignal): Promise<DeviceInfo>;
  assert(device: string, input: { cdh: Buffer; rpId: string; credentialId: Buffer; up: boolean; pin?: string; u2f: boolean }, signal: AbortSignal): Promise<{ authData: Buffer; signature: Buffer }>;
  listResident(device: string, rpId: string, pin: string, signal: AbortSignal): Promise<{ id: Buffer; userId: Buffer; displayName: string }[]>;
  make(device: string, input: { cdh: Buffer; rpId: string; userName: string; userId: Buffer; type: 'es256' | 'eddsa' | 'rs256'; rk: boolean; pin?: string; u2f: boolean }, signal: AbortSignal): Promise<{ fmt: string; authData: Buffer; id: Buffer; signature: Buffer; x5c?: Buffer }>;
}

const toolDirectories = ['/opt/homebrew/bin', '/usr/local/bin'];
async function findTool(name: string): Promise<string | null> {
  for (const directory of toolDirectories) {
    const file = path.join(directory, name);
    try { await access(file, constants.X_OK); return file; } catch { /* Try the next Homebrew prefix. */ }
  }
  return null;
}
const devicePath = (value: string) => /^(ioreg:\/\/\d+|\/dev\/[A-Za-z0-9._/-]+|pcsc:\/\/slot\d+)$/.test(value);
/**
 * Runs libfido2 command-line tools. The child gets its own session (no controlling TTY), so readpassphrase(3)
 * reads the PIN from stdin. PINs only ever travel through that pipe; stdout/stderr are parsed, never logged.
 */
function runTool(file: string, args: string[], signal: AbortSignal, timeout: number, stdin = '', env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', LANG: 'C' }): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  if (signal.aborted) { reject(new Fido2Error('CANCELLED')); return promise; }
  const child = spawn(file, args, { detached: true, stdio: ['pipe', 'pipe', 'pipe'], env });
  let stdout = '', stderr = '', failure: Fido2Error | undefined;
  const kill = (sig: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* Already exited. */ } };
  const stop = (error: Fido2Error) => { failure ??= error; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 1500).unref(); };
  const abort = () => stop(new Fido2Error('CANCELLED'));
  const timer = setTimeout(() => stop(new Fido2Error('TIMEOUT')), timeout);
  signal.addEventListener('abort', abort, { once: true });
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); if (stdout.length > 1024 * 1024) stop(new Fido2Error('OUTPUT_LIMIT')); });
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  child.stdin.on('error', () => { /* Early exits are reported by close. */ });
  child.stdin.end(stdin);
  child.on('error', () => { failure ??= new Fido2Error('SPAWN'); });
  child.on('close', code => {
    clearTimeout(timer); signal.removeEventListener('abort', abort);
    if (failure) reject(failure);
    else if (code !== 0) reject(new Fido2Error(/FIDO_ERR_[A-Z0-9_]+/.exec(stderr)?.[0] ?? (/invalid PIN length/.test(stderr) ? 'PIN_LENGTH' : 'FAILED'), stderr.slice(-600).trim()));
    else resolve(stdout);
  });
  return promise;
}
export class Fido2Cli implements Fido2Tools {
  private async tool(name: 'fido2-token' | 'fido2-assert' | 'fido2-cred'): Promise<string> {
    const file = await findTool(name);
    if (!file) throw new Fido2Error('NOT_INSTALLED');
    return file;
  }
  private async withInput<T>(lines: string[], work: (file: string) => Promise<T>): Promise<T> {
    const directory = await mkdtemp(path.join(tmpdir(), 'mybot-fido2-'));
    try {
      const file = path.join(directory, 'input');
      await writeFile(file, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
      return await work(file);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  async available() { return (await Promise.all([findTool('fido2-token'), findTool('fido2-assert'), findTool('fido2-cred')])).every(Boolean); }
  async devices(signal: AbortSignal) {
    const output = await runTool(await this.tool('fido2-token'), ['-L'], signal, 10000);
    return output.split('\n').flatMap(line => {
      const match = /^(\S+): vendor=0x[0-9a-f]{4}, product=0x[0-9a-f]{4} \((.*)\)$/.exec(line.trim());
      return match && devicePath(match[1]) ? [{ path: match[1], label: match[2].replace(/\(null\)/g, '').trim() || '보안 키' }] : [];
    }).slice(0, 16);
  }
  async info(device: string, signal: AbortSignal): Promise<DeviceInfo> {
    if (!devicePath(device)) throw new Fido2Error('DEVICE');
    const output = await runTool(await this.tool('fido2-token'), ['-I', device], signal, 10000);
    const options = /^options: (.*)$/m.exec(output)?.[1].split(', ') ?? [];
    const retries = /^pin retries: (\d+)$/m.exec(output);
    return {
      fido2: /^versions: .*FIDO_2/m.test(output), pinSet: options.includes('clientPin'), rk: options.includes('rk'),
      credMgmt: options.includes('credMgmt') || options.includes('credentialMgmtPreview'), pinRetries: retries ? Number(retries[1]) : null,
    };
  }
  async assert(device: string, input: Parameters<Fido2Tools['assert']>[1], signal: AbortSignal) {
    if (!devicePath(device)) throw new Fido2Error('DEVICE');
    const file = await this.tool('fido2-assert');
    const output = await this.withInput([input.cdh.toString('base64'), input.rpId, input.credentialId.toString('base64')], inputFile => runTool(file, [
      '-G', ...(input.up ? ['-p'] : ['-t', 'up=false']), ...(input.pin ? ['-v'] : []), ...(input.u2f ? ['-u'] : []), '-i', inputFile, device,
    ], signal, input.up ? 120000 : 20000, input.pin ? `${input.pin}\n` : ''));
    const lines = output.trim().split('\n');
    if (lines.length < 4 || Buffer.from(lines[0], 'base64').compare(input.cdh) !== 0 || lines[1] !== input.rpId) throw new Fido2Error('OUTPUT');
    return { authData: unwrapAuthData(Buffer.from(lines[2], 'base64')), signature: Buffer.from(lines[3], 'base64') };
  }
  async listResident(device: string, rpId: string, pin: string, signal: AbortSignal) {
    if (!devicePath(device)) throw new Fido2Error('DEVICE');
    const output = await runTool(await this.tool('fido2-token'), ['-L', '-k', rpId, device], signal, 20000, `${pin}\n`);
    return output.split('\n').flatMap(line => {
      const match = /^\d+: (\S+) (.*) (\S+) (es256|es384|rs256|eddsa|unknown)\b/.exec(line.trim());
      return match ? [{ id: Buffer.from(match[1], 'base64'), userId: Buffer.from(match[3], 'base64'), displayName: match[2] === '(null)' ? '' : match[2].slice(0, 120) }] : [];
    }).slice(0, 64);
  }
  async make(device: string, input: Parameters<Fido2Tools['make']>[1], signal: AbortSignal) {
    if (!devicePath(device)) throw new Fido2Error('DEVICE');
    const file = await this.tool('fido2-cred');
    const output = await this.withInput([input.cdh.toString('base64'), input.rpId, input.userName.replace(/[\r\n]/g, ' '), input.userId.toString('base64')], inputFile => runTool(file, [
      '-M', ...(input.rk ? ['-r'] : []), '-t', input.pin ? 'pin=true' : 'pin=false', ...(input.u2f ? ['-u'] : []), '-i', inputFile, device, input.type,
    ], signal, 120000, input.pin ? `${input.pin}\n` : ''));
    const lines = output.trim().split('\n');
    if (lines.length < 6 || Buffer.from(lines[0], 'base64').compare(input.cdh) !== 0 || lines[1] !== input.rpId) throw new Fido2Error('OUTPUT');
    return { fmt: lines[2], authData: unwrapAuthData(Buffer.from(lines[3], 'base64')), id: Buffer.from(lines[4], 'base64'), signature: Buffer.from(lines[5], 'base64'), ...(lines[6] ? { x5c: Buffer.from(lines[6], 'base64') } : {}) };
  }
}

const fidoMessages: Record<string, [WebAuthnErrorName, string]> = {
  CANCELLED: ['NotAllowedError', '보안 키 요청이 취소되었습니다.'],
  TIMEOUT: ['NotAllowedError', '보안 키 응답 시간이 초과되었습니다.'],
  NOT_INSTALLED: ['NotSupportedError', 'libfido2가 설치되어 있지 않습니다. 컴퓨터 패널에서 보안 키 설정을 실행하세요.'],
  FIDO_ERR_NO_CREDENTIALS: ['NotAllowedError', '이 보안 키에 해당 사이트의 자격 증명이 없습니다.'],
  FIDO_ERR_PIN_BLOCKED: ['NotAllowedError', '보안 키 PIN이 잠겼습니다. 키를 초기화해야 합니다.'],
  FIDO_ERR_PIN_AUTH_BLOCKED: ['NotAllowedError', 'PIN 시도가 너무 많습니다. 보안 키를 뽑았다가 다시 연결하세요.'],
  FIDO_ERR_PIN_NOT_SET: ['NotAllowedError', '보안 키에 PIN이 설정되어 있지 않습니다.'],
  FIDO_ERR_PIN_REQUIRED: ['NotAllowedError', '보안 키 PIN이 필요합니다.'],
  FIDO_ERR_ACTION_TIMEOUT: ['NotAllowedError', '보안 키 터치 시간이 초과되었습니다.'],
  FIDO_ERR_USER_ACTION_TIMEOUT: ['NotAllowedError', '보안 키 터치 시간이 초과되었습니다.'],
  FIDO_ERR_OPERATION_DENIED: ['NotAllowedError', '보안 키에서 요청을 거부했습니다.'],
  FIDO_ERR_KEEPALIVE_CANCEL: ['NotAllowedError', '보안 키 요청이 취소되었습니다.'],
  FIDO_ERR_CREDENTIAL_EXCLUDED: ['InvalidStateError', '이 보안 키에는 이미 이 사이트 자격 증명이 등록되어 있습니다.'],
  FIDO_ERR_UNSUPPORTED_ALGORITHM: ['NotSupportedError', '보안 키가 요청한 서명 알고리즘을 지원하지 않습니다.'],
  FIDO_ERR_UNSUPPORTED_OPTION: ['NotSupportedError', '보안 키가 요청한 옵션을 지원하지 않습니다.'],
  FIDO_ERR_KEY_STORE_FULL: ['NotAllowedError', '보안 키 저장 공간이 가득 찼습니다.'],
  PIN_LENGTH: ['NotAllowedError', 'PIN은 4~63자여야 합니다.'],
};
export function outcomeError(error: unknown): { name: WebAuthnErrorName; message: string } {
  if (error instanceof WebAuthnError) return { name: error.code, message: error.message };
  if (error instanceof Fido2Error) { const [name, message] = fidoMessages[error.code] ?? ['NotAllowedError', `보안 키 작업 실패 (${error.code.replace(/^FIDO_ERR_/, '')})`]; return { name, message }; }
  return { name: 'UnknownError', message: '보안 키 작업에 실패했습니다.' };
}

/** Binds a ceremony to exactly one browser call site. Results are delivered only through `deliver`. */
export interface WebAuthnTarget { sessionId: string; pageId: string; contextId: number; callId: string }
export type WebAuthnOutcome = { ok: true; credential: Record<string, unknown> } | { ok: false; error: { name: WebAuthnErrorName; message: string } };
type Action = { action: 'approve'; device: string } | { action: 'pin'; pin: string } | { action: 'select'; index: number } | { action: 'cancel' } | { action: 'refresh' };
interface Pending {
  view: WebAuthnRequestView;
  target: WebAuthnTarget;
  ceremony: Ceremony;
  deliver(outcome: WebAuthnOutcome): void;
  controller: AbortController;
  timer: NodeJS.Timeout;
  waiter?: { stage: WebAuthnStage; resolve(value: unknown): void; reject(error: unknown): void };
  settled: boolean;
}

export class WebAuthnBroker {
  private readonly requests = new Map<string, Pending>();
  private device: Promise<unknown> = Promise.resolve();
  constructor(private readonly tools: Fido2Tools, private readonly changed: (sessionId: string) => void, private readonly now = () => Date.now()) {}

  list(): WebAuthnRequestView[] { return [...this.requests.values()].map(request => structuredClone(request.view)); }
  /** Starts a ceremony. The origin must come from the browser execution context; `deliver` is invoked exactly once. */
  submit(target: WebAuthnTarget, kind: 'get' | 'create', origin: string, options: unknown, deliver: (outcome: WebAuthnOutcome) => void): string | null {
    let ceremony: Ceremony;
    try { ceremony = parseCeremony(kind, origin, options); } catch (error) { deliver({ ok: false, error: outcomeError(error) }); return null; }
    if ([...this.requests.values()].filter(request => request.target.sessionId === target.sessionId).length >= 4) { deliver({ ok: false, error: { name: 'NotAllowedError', message: '대기 중인 보안 키 요청이 너무 많습니다.' } }); return null; }
    const id = randomUUID(), createdAt = this.now();
    const request: Pending = {
      target, ceremony, deliver, controller: new AbortController(), settled: false,
      timer: setTimeout(() => this.settle(request, { ok: false, error: { name: 'NotAllowedError', message: '보안 키 요청 시간이 초과되었습니다.' } }), ceremony.timeoutMs),
      view: { id, sessionId: target.sessionId, kind, origin: ceremony.origin, rpId: ceremony.rpId, ...(ceremony.rpName ? { rpName: ceremony.rpName } : {}), ...(ceremony.user ? { userName: ceremony.user.displayName || ceremony.user.name } : {}), userVerification: ceremony.userVerification, stage: 'working', message: '연결된 보안 키를 찾는 중', devices: [], createdAt, expiresAt: createdAt + ceremony.timeoutMs },
    };
    request.timer.unref?.();
    this.requests.set(id, request);
    void this.run(request).then(credential => this.settle(request, { ok: true, credential }), error => this.settle(request, { ok: false, error: outcomeError(error) }));
    return id;
  }
  /** Cancels ceremonies whose call site disappeared (page abort, navigation, tab close, session deletion). */
  cancel(match: (target: WebAuthnTarget) => boolean, message = '보안 키 요청이 취소되었습니다.'): void {
    for (const request of [...this.requests.values()]) if (match(request.target)) this.settle(request, { ok: false, error: { name: 'AbortError', message } });
  }
  async respond(id: string, action: Action): Promise<void> {
    const request = this.requests.get(id);
    if (!request) throw new FeatureError(404, '보안 키 요청이 이미 끝났습니다.');
    if (action.action === 'cancel') { this.settle(request, { ok: false, error: { name: 'NotAllowedError', message: '사용자가 보안 키 요청을 거부했습니다.' } }); return; }
    if (action.action === 'refresh') {
      if (request.view.stage !== 'consent') throw new FeatureError(409, '지금은 기기 목록을 새로고칠 수 없습니다.');
      request.view.devices = await this.tools.devices(request.controller.signal).catch(() => []); this.changed(request.target.sessionId); return;
    }
    const waiter = request.waiter;
    const stage = action.action === 'approve' ? 'consent' : action.action;
    if (!waiter || waiter.stage !== stage) throw new FeatureError(409, '보안 키 요청 상태가 바뀌었습니다. 다시 확인하세요.');
    if (action.action === 'approve') {
      if (!request.view.devices.some(device => device.path === action.device)) throw new FeatureError(400, '연결된 보안 키를 선택하세요.');
      request.waiter = undefined; waiter.resolve(action.device);
    } else if (action.action === 'pin') {
      const length = Buffer.byteLength(action.pin);
      if (length < 4 || length > 63 || /[\0\r\n]/.test(action.pin)) throw new FeatureError(400, 'PIN은 4~63바이트여야 합니다.');
      request.waiter = undefined; waiter.resolve(action.pin);
    } else {
      if (!Number.isInteger(action.index) || !request.view.accounts?.some(account => account.index === action.index)) throw new FeatureError(400, '계정을 선택하세요.');
      request.waiter = undefined; waiter.resolve(action.index);
    }
  }
  close(): void { this.cancel(() => true, 'My-bot이 종료되었습니다.'); }

  private settle(request: Pending, outcome: WebAuthnOutcome): void {
    if (request.settled) return;
    request.settled = true;
    clearTimeout(request.timer);
    request.controller.abort();
    request.waiter?.reject(new Fido2Error('CANCELLED'));
    this.requests.delete(request.view.id);
    this.changed(request.target.sessionId);
    try { request.deliver(outcome); } catch { /* The call site vanished; nothing else may receive the result. */ }
  }
  private ask<T>(request: Pending, stage: WebAuthnStage, view: Partial<WebAuthnRequestView> = {}): Promise<T> {
    if (request.settled) return Promise.reject(new Fido2Error('CANCELLED'));
    const { pinInvalid: _pinInvalid, pinRetries: _pinRetries, accounts: _accounts, message: _message, ...rest } = request.view;
    request.view = { ...rest, ...view, stage };
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    request.waiter = { stage, resolve: value => resolve(value as T), reject };
    this.changed(request.target.sessionId);
    return promise;
  }
  private stage(request: Pending, stage: WebAuthnStage, message?: string): void {
    if (request.settled) throw new Fido2Error('CANCELLED');
    const { pinInvalid: _pinInvalid, pinRetries: _pinRetries, accounts: _accounts, message: _message, ...rest } = request.view;
    request.view = { ...rest, stage, ...(message ? { message } : {}) };
    this.changed(request.target.sessionId);
  }
  /** One hardware ceremony at a time: a single key cannot serve two touches. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.device.catch(() => {}).then(work);
    this.device = next.catch(() => {});
    return next;
  }
  private async run(request: Pending): Promise<Record<string, unknown>> {
    const { signal } = request.controller, c = request.ceremony;
    request.view.devices = await this.tools.devices(signal).catch(() => []);
    const chosen = await this.ask<string>(request, 'consent');
    const device = request.view.devices.find(item => item.path === chosen)!;
    request.view.device = device;
    this.stage(request, 'working', '보안 키 확인 중');
    return this.exclusive(async () => {
      this.stage(request, 'working', '보안 키 확인 중');
      const info = await this.tools.info(device.path, signal);
      if (!info.fido2 && (c.allow.length === 0 && c.kind === 'get' || c.kind === 'create' && c.residentKey === 'required')) throw new WebAuthnError('NotSupportedError', '이 U2F 전용 보안 키는 요청된 패스키 기능을 지원하지 않습니다.');
      if (c.userVerification === 'required' && !info.pinSet) throw new WebAuthnError('NotAllowedError', '사이트가 사용자 확인을 요구하지만 이 보안 키에 PIN이 설정되어 있지 않습니다. 생체 인식 전용 확인은 지원되지 않습니다.');
      let pin: string | undefined;
      const askPin = async (invalid: boolean) => {
        const retries = invalid ? (await this.tools.info(device.path, signal).catch(() => info)).pinRetries : info.pinRetries;
        pin = await this.ask<string>(request, 'pin', { pinInvalid: invalid, pinRetries: retries });
        this.stage(request, 'working', '보안 키 확인 중');
      };
      const withPin = async <T>(operation: () => Promise<T>): Promise<T> => {
        for (;;) {
          try { return await operation(); } catch (error) {
            if (error instanceof Fido2Error && (error.code === 'FIDO_ERR_PIN_INVALID' || error.code === 'PIN_LENGTH') && pin !== undefined) { await askPin(true); continue; }
            if (error instanceof Fido2Error && error.code === 'FIDO_ERR_PIN_REQUIRED' && pin === undefined && info.pinSet) { await askPin(false); continue; }
            throw error;
          }
        }
      };
      if (info.pinSet && info.fido2 && (c.kind === 'create' || c.userVerification !== 'discouraged')) await askPin(false);
      const cdh = sha256(clientDataJSON(c.kind, c.challenge, c.origin));
      const present = async (ids: Buffer[]): Promise<Buffer | undefined> => {
        for (const credentialId of ids) {
          try { await withPin(() => this.tools.assert(device.path, { cdh, rpId: c.rpId, credentialId, up: false, pin, u2f: !info.fido2 }, signal)); return credentialId; }
          catch (error) { if (error instanceof Fido2Error && error.code === 'FIDO_ERR_NO_CREDENTIALS') continue; throw error; }
        }
        return undefined;
      };
      const rpHash = sha256(c.rpId);
      if (c.kind === 'get') {
        let credentialId: Buffer, userHandle: Buffer | null = null;
        if (c.allow.length === 0) {
          if (!info.credMgmt) throw new WebAuthnError('NotSupportedError', '이 보안 키는 사용자 이름 없는 로그인(계정 선택)을 지원하지 않습니다. 사이트에서 사용자 이름을 먼저 입력하세요.');
          if (pin === undefined) { if (!info.pinSet) throw new WebAuthnError('NotAllowedError', '보안 키에 저장된 계정을 읽으려면 PIN이 설정되어 있어야 합니다.'); await askPin(false); }
          const accounts = await withPin(() => this.tools.listResident(device.path, c.rpId, pin!, signal));
          if (!accounts.length) throw new WebAuthnError('NotAllowedError', '이 보안 키에는 이 사이트 계정이 저장되어 있지 않습니다.');
          const index = accounts.length === 1 ? 0 : await this.ask<number>(request, 'select', { accounts: accounts.map((account, position) => ({ index: position, label: account.displayName || `계정 ${position + 1}` })) });
          credentialId = accounts[index].id; userHandle = accounts[index].userId;
        } else if (c.allow.length === 1) credentialId = c.allow[0];
        else {
          const found = await present(c.allow);
          if (!found) throw new WebAuthnError('NotAllowedError', '이 보안 키에는 사이트가 허용한 자격 증명이 없습니다.');
          credentialId = found;
        }
        this.stage(request, 'touch', '보안 키를 터치하세요');
        const assertion = await withPin(() => this.tools.assert(device.path, { cdh, rpId: c.rpId, credentialId, up: true, pin, u2f: !info.fido2 }, signal));
        const auth = parseAuthData(assertion.authData);
        if (!timingSafeEqual(auth.rpIdHash, rpHash) || !(auth.flags & 0x01)) throw new WebAuthnError('NotAllowedError', '보안 키 응답이 요청한 RP와 일치하지 않습니다.');
        return { id: b64url(credentialId), rawId: b64url(credentialId), clientDataJSON: b64url(clientDataJSON(c.kind, c.challenge, c.origin)), authenticatorData: b64url(assertion.authData), signature: b64url(assertion.signature), userHandle: userHandle ? b64url(userHandle) : null };
      }
      const rk = c.residentKey === 'required' || (c.residentKey === 'preferred' && info.rk && info.fido2);
      if (rk && !info.rk) throw new WebAuthnError('NotSupportedError', '이 보안 키는 검색 가능한 자격 증명(패스키 저장)을 지원하지 않습니다.');
      const type = algorithms[c.algorithm!];
      if (!info.fido2 && type !== 'es256') throw new WebAuthnError('NotSupportedError', 'U2F 보안 키는 ES256만 지원합니다.');
      if (c.exclude.length && await present(c.exclude)) throw new WebAuthnError('InvalidStateError', '이 보안 키에는 이미 이 사이트 자격 증명이 등록되어 있습니다.');
      this.stage(request, 'touch', '보안 키를 터치하세요');
      const made = await withPin(() => this.tools.make(device.path, { cdh, rpId: c.rpId, userName: c.user!.name, userId: c.user!.id, type, rk, pin, u2f: !info.fido2 }, signal));
      const auth = parseAuthData(made.authData);
      if (!timingSafeEqual(auth.rpIdHash, rpHash) || !(auth.flags & 0x01) || !auth.credentialId || !auth.credentialId.equals(made.id) || !auth.publicKey) throw new WebAuthnError('NotAllowedError', '보안 키 등록 응답이 요청과 일치하지 않습니다.');
      const statement = c.attestation === 'none' || !['packed', 'fido-u2f'].includes(made.fmt) ? null
        : made.fmt === 'packed' ? new Map<Cbor, Cbor>([['alg', c.algorithm!], ['sig', made.signature], ...(made.x5c ? [['x5c', [made.x5c]] as [Cbor, Cbor]] : [])])
          : made.x5c ? new Map<Cbor, Cbor>([['sig', made.signature], ['x5c', [made.x5c]]]) : null;
      const attestationObject = cborEncode(new Map<Cbor, Cbor>([['fmt', statement ? made.fmt : 'none'], ['attStmt', statement ?? new Map()], ['authData', made.authData]]));
      const spki = coseToSpki(auth.publicKey);
      return {
        id: b64url(made.id), rawId: b64url(made.id), clientDataJSON: b64url(clientDataJSON(c.kind, c.challenge, c.origin)), attestationObject: b64url(attestationObject),
        authenticatorData: b64url(made.authData), publicKey: spki ? b64url(spki) : null, publicKeyAlgorithm: c.algorithm, transports: ['usb'],
      };
    });
  }
}

/** Main-world bridge injected into every new document while forwarding is enabled. */
export function bridgeSource(binding: string, resolver: string): string {
  return `(() => {
  const binding = globalThis[${JSON.stringify(binding)}];
  if (typeof binding !== 'function') return;
  try { delete globalThis[${JSON.stringify(binding)}]; } catch {}
  if (!globalThis.isSecureContext || typeof PublicKeyCredential !== 'function' || typeof CredentialsContainer !== 'function' || globalThis[${JSON.stringify(resolver)}]) return;
  const enc = value => { const view = value instanceof ArrayBuffer ? new Uint8Array(value) : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : null; if (!view) throw new TypeError('BufferSource required'); let text = ''; for (const byte of view) text += String.fromCharCode(byte); return btoa(text).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''); };
  const dec = text => { const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4)); const out = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i); return out.buffer; };
  const list = value => Array.isArray(value) ? value.slice(0, 64).map(item => ({ type: String(item.type), id: enc(item.id) })) : undefined;
  const pending = new Map();
  const nativeGet = CredentialsContainer.prototype.get, nativeCreate = CredentialsContainer.prototype.create;
  const send = message => binding(JSON.stringify(message));
  const aborted = signal => signal.reason === undefined ? new DOMException('The operation was aborted.', 'AbortError') : signal.reason;
  const ceremony = (kind, options) => {
    const signal = options.signal;
    if (signal && signal.aborted) return Promise.reject(aborted(signal));
    let payload;
    try {
      const pk = options.publicKey, selection = pk.authenticatorSelection;
      payload = kind === 'get'
        ? { challenge: enc(pk.challenge), rpId: pk.rpId, timeout: pk.timeout, userVerification: pk.userVerification, allowCredentials: list(pk.allowCredentials), mediation: options.mediation }
        : { challenge: enc(pk.challenge), rp: pk.rp && { id: pk.rp.id, name: pk.rp.name }, user: pk.user && { id: enc(pk.user.id), name: pk.user.name, displayName: pk.user.displayName },
          pubKeyCredParams: Array.isArray(pk.pubKeyCredParams) ? pk.pubKeyCredParams.slice(0, 32).map(item => ({ type: String(item.type), alg: Number(item.alg) })) : undefined,
          timeout: pk.timeout, excludeCredentials: list(pk.excludeCredentials), attestation: pk.attestation,
          authenticatorSelection: selection && { authenticatorAttachment: selection.authenticatorAttachment, residentKey: selection.residentKey, requireResidentKey: selection.requireResidentKey, userVerification: selection.userVerification } };
    } catch { return Promise.reject(new TypeError('Invalid WebAuthn options.')); }
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const abort = () => { if (!pending.delete(id)) return; try { send({ type: 'cancel', id }); } catch {} reject(aborted(signal)); };
      pending.set(id, { kind, resolve, reject, cleanup: () => signal && signal.removeEventListener('abort', abort) });
      if (signal) signal.addEventListener('abort', abort, { once: true });
      try { send({ type: kind, id, options: payload }); } catch { pending.delete(id); reject(new DOMException('Security key bridge unavailable.', 'NotAllowedError')); }
    });
  };
  const define = (target, name, value) => Object.defineProperty(target, name, { value, configurable: true, writable: true });
  define(CredentialsContainer.prototype, 'get', function get(options) { return options && options.publicKey ? ceremony('get', options) : nativeGet.call(this, options); });
  define(CredentialsContainer.prototype, 'create', function create(options) { return options && options.publicKey ? ceremony('create', options) : nativeCreate.call(this, options); });
  define(PublicKeyCredential, 'isUserVerifyingPlatformAuthenticatorAvailable', async () => false);
  define(PublicKeyCredential, 'isConditionalMediationAvailable', async () => false);
  const make = (proto, props) => { const object = Object.create(proto); for (const [key, value] of Object.entries(props)) Object.defineProperty(object, key, { value, enumerable: true }); return object; };
  const build = (kind, r) => {
    const response = kind === 'get'
      ? make(AuthenticatorAssertionResponse.prototype, { clientDataJSON: dec(r.clientDataJSON), authenticatorData: dec(r.authenticatorData), signature: dec(r.signature), userHandle: r.userHandle ? dec(r.userHandle) : null })
      : make(AuthenticatorAttestationResponse.prototype, { clientDataJSON: dec(r.clientDataJSON), attestationObject: dec(r.attestationObject), getTransports: () => r.transports.slice(), getAuthenticatorData: () => dec(r.authenticatorData), getPublicKey: () => r.publicKey ? dec(r.publicKey) : null, getPublicKeyAlgorithm: () => r.publicKeyAlgorithm });
    const json = () => ({ id: r.id, rawId: r.rawId, type: 'public-key', authenticatorAttachment: 'cross-platform', clientExtensionResults: {},
      response: kind === 'get' ? { clientDataJSON: r.clientDataJSON, authenticatorData: r.authenticatorData, signature: r.signature, ...(r.userHandle ? { userHandle: r.userHandle } : {}) }
        : { clientDataJSON: r.clientDataJSON, attestationObject: r.attestationObject, authenticatorData: r.authenticatorData, transports: r.transports.slice(), ...(r.publicKey ? { publicKey: r.publicKey } : {}), publicKeyAlgorithm: r.publicKeyAlgorithm } });
    return make(PublicKeyCredential.prototype, { id: r.id, rawId: dec(r.rawId), type: 'public-key', authenticatorAttachment: 'cross-platform', response, getClientExtensionResults: () => ({}), toJSON: json });
  };
  Object.defineProperty(globalThis, ${JSON.stringify(resolver)}, { value: (id, outcome) => {
    const entry = pending.get(id); if (!entry) return;
    pending.delete(id); entry.cleanup();
    if (!outcome.ok) { entry.reject(new DOMException(String(outcome.error.message), String(outcome.error.name))); return; }
    try { entry.resolve(build(entry.kind, outcome.credential)); } catch { entry.reject(new DOMException('Invalid authenticator response.', 'UnknownError')); }
  } });
})();`;
}

const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export interface WebAuthnService {
  broker: WebAuthnBroker;
  enabled(): boolean;
  onEnabled(listener: (enabled: boolean) => void): void;
  close(): Promise<void>;
}
/** Global (per-app) consent, settings, and explicit Homebrew setup routes. */
export function installWebAuthn(context: FeatureContext, tools: Fido2Tools = new Fido2Cli()): WebAuthnService {
  const { db } = context.store;
  db.exec('CREATE TABLE IF NOT EXISTS computer_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  let enabled = (db.prepare("SELECT value FROM computer_settings WHERE key='webauthn'").get() as { value: string } | undefined)?.value === '1';
  const csrf = randomBytes(32).toString('hex');
  const listeners = new Set<(enabled: boolean) => void>();
  const broker = new WebAuthnBroker(tools, sessionId => context.changed('computer-webauthn', sessionId));
  let setup: WebAuthnStatus['setup'] = { state: 'idle' };
  let setupAbort: AbortController | null = null;
  let setupTask: Promise<void> | null = null;
  const brew = async () => { for (const file of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) { try { await access(file, constants.X_OK); return file; } catch { /* Next prefix. */ } } return null; };
  const check = (req: Request) => {
    const host = req.get('host');
    if (!host || req.get('origin') !== `http://${host}` || !/^((127\.0\.0\.1)|(localhost)):\d+$/.test(host)) throw new FeatureError(403, '동일 출처 로컬 요청만 허용됩니다.');
    if (!equal(req.get('x-computer-csrf') || '', csrf)) throw new FeatureError(403, '화면을 새로고침하세요.');
  };
  context.app.get('/api/computer-webauthn', route(async (_req, res) => {
    res.json({ enabled, toolsReady: await tools.available(), canInstall: process.platform === 'darwin' && Boolean(await brew()), setup, csrfToken: csrf, requests: broker.list() } satisfies WebAuthnStatus);
  }));
  context.app.post('/api/computer-webauthn/settings', route(async (req, res) => {
    check(req);
    if (typeof req.body?.enabled !== 'boolean') throw new FeatureError(400, 'enabled 값이 필요합니다.');
    if (req.body.enabled && !await tools.available()) throw new FeatureError(409, '먼저 보안 키 도구(libfido2)를 설치하세요.');
    enabled = req.body.enabled;
    db.prepare("INSERT INTO computer_settings(key,value) VALUES('webauthn',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(enabled ? '1' : '0');
    if (!enabled) broker.cancel(() => true, '보안 키 전달이 꺼졌습니다.');
    for (const listener of listeners) listener(enabled);
    context.changed('computer-webauthn'); res.json({ enabled });
  }));
  context.app.post('/api/computer-webauthn/setup', route(async (req, res) => {
    check(req);
    if (setupAbort) throw new FeatureError(409, '설치가 이미 실행 중입니다.');
    if (process.platform !== 'darwin') throw new FeatureError(409, 'macOS에서만 Homebrew 설치를 지원합니다.');
    const installer = await brew();
    if (!installer) throw new FeatureError(409, 'Homebrew가 없습니다. https://brew.sh 설치 후 다시 시도하거나 libfido2를 직접 설치하세요.');
    const controller = new AbortController(); setupAbort = controller; setup = { state: 'installing' };
    context.changed('computer-webauthn');
    setupTask = (async () => {
      try {
        await runTool(installer, ['install', 'libfido2'], controller.signal, 20 * 60000, '', { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ENV_HINTS: '1' });
        if (!await tools.available()) throw new Error('설치 후에도 fido2-token/fido2-assert/fido2-cred를 찾을 수 없습니다.');
        setup = { state: 'ready' };
      } catch (error) {
        setup = { state: controller.signal.aborted ? 'cancelled' : 'failed', error: error instanceof Fido2Error ? `brew install libfido2 실패: ${error.detail || error.code}` : error instanceof Error ? error.message : '설치 실패' };
      } finally { setupAbort = null; context.changed('computer-webauthn'); }
    })();
    res.status(202).json({ setup });
  }));
  context.app.post('/api/computer-webauthn/setup/cancel', route(async (req, res) => { check(req); setupAbort?.abort(); res.json({ cancelled: Boolean(setupAbort) }); }));
  const actionSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('approve'), device: z.string().max(200) }),
    z.object({ action: z.literal('pin'), pin: z.string().max(256) }),
    z.object({ action: z.literal('select'), index: z.number().int() }),
    z.object({ action: z.literal('cancel') }),
    z.object({ action: z.literal('refresh') }),
  ]);
  context.app.post('/api/computer-webauthn/requests/:id', route(async (req, res) => {
    check(req);
    const parsed = actionSchema.safeParse(req.body);
    if (!parsed.success) throw new FeatureError(400, '지원되지 않는 보안 키 동작입니다.');
    await broker.respond(String(req.params.id), parsed.data);
    res.json({ ok: true });
  }));
  return {
    broker, enabled: () => enabled, onEnabled: listener => { listeners.add(listener); },
    close: async () => { listeners.clear(); broker.close(); setupAbort?.abort(); await setupTask; },
  };
}
