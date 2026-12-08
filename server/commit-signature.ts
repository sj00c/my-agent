// Proves who wrote a commit before the updater merges or builds it (the build runs the commit's code: npm ci / npm run
// build). Release commits are SSH-signed; the trusted public keys are listed in `.github/allowed_signers` (git's
// allowed-signers format). The list is read from the INSTALLED commit (HEAD), never from the incoming one, so a new key
// can only arrive in a commit signed by a key that is already trusted. Verified in Node (ed25519 SSHSIG) because
// Windows PCs may have no usable ssh-keygen.
import { createHash, createPublicKey, verify } from 'node:crypto';
import type { Run } from './dev-updates.js';

export const SIGNERS_PATH = '.github/allowed_signers';
export type SignatureVerdict = { ok: true; skipped?: true } | { ok: false; reason: string };

const NAMESPACE = 'git';
const KEY_TYPE = 'ssh-ed25519';
// DER prefix of an ed25519 SubjectPublicKeyInfo; the 32-byte raw key follows.
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

class Reader {
  private offset = 0;
  constructor(private readonly data: Buffer) {}
  bytes(length: number): Buffer {
    if (length < 0 || this.offset + length > this.data.length) throw new Error('truncated');
    const out = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }
  uint32(): number { return this.bytes(4).readUInt32BE(0); }
  string(): Buffer { return this.bytes(this.uint32()); }
  get done(): boolean { return this.offset === this.data.length; }
}

const sshString = (value: Buffer | string): Buffer => {
  const data = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
};

/** Raw ed25519 keys of the allowed-signers lines that may sign for `git`. Other key types, certificate authorities and options this verifier does not enforce are ignored (never trusted). */
export function allowedKeys(text: string): Buffer[] {
  const keys: Buffer[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:"[^"]*"|\S+)\s+(?:((?:[^\s"]|"[^"]*")+)\s+)?ssh-ed25519\s+(\S+)/.exec(line);
    if (!match || line.trimStart().startsWith('#')) continue;
    // The only option honored is namespaces="..."; a line with any other option (valid-before, cert-authority, ...) is not trusted.
    if (match[1] && !/^namespaces="([^"]*)"$/i.exec(match[1])?.[1]!.split(',').includes(NAMESPACE)) continue;
    try {
      const blob = new Reader(Buffer.from(match[2]!, 'base64'));
      if (blob.string().toString() !== KEY_TYPE) continue;
      const key = blob.string();
      if (key.length === 32 && blob.done) keys.push(key);
    } catch { /* malformed line: not a trusted key */ }
  }
  return keys;
}

/** The commit object split into the signed payload (the object without its `gpgsig` header) and the armored signature; null when unsigned. */
export function splitSignature(object: string): { payload: Buffer; armor: string } | null {
  const end = object.indexOf('\n\n');
  const headers = (end < 0 ? object : object.slice(0, end)).split('\n');
  const rest = end < 0 ? '' : object.slice(end);
  const kept: string[] = [];
  let armor: string[] | null = null;
  let inSignature = false;
  for (const line of headers) {
    if (inSignature && line.startsWith(' ')) armor!.push(line.slice(1));
    else if (!armor && line.startsWith('gpgsig ')) { armor = [line.slice('gpgsig '.length)]; inSignature = true; }
    else { inSignature = false; kept.push(line); }
  }
  return armor ? { payload: Buffer.from(kept.join('\n') + rest, 'utf8'), armor: armor.join('\n') } : null;
}

/** True when `armor` is an ed25519 git-namespace SSHSIG over `payload` made by one of `keys`. */
export function verifyArmor(payload: Buffer, armor: string, keys: Buffer[]): boolean {
  const match = /^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=\n]+)\n-----END SSH SIGNATURE-----$/.exec(armor.trim());
  if (!match) return false;
  try {
    const blob = new Reader(Buffer.from(match[1]!.replace(/\n/g, ''), 'base64'));
    if (blob.bytes(6).toString('latin1') !== 'SSHSIG' || blob.uint32() !== 1) return false;
    const publicKey = new Reader(blob.string());
    const namespace = blob.string(), reserved = blob.string(), algorithm = blob.string().toString();
    const signature = new Reader(blob.string());
    if (!blob.done || namespace.toString() !== NAMESPACE || (algorithm !== 'sha512' && algorithm !== 'sha256')) return false;
    if (publicKey.string().toString() !== KEY_TYPE) return false;
    const key = publicKey.string();
    if (key.length !== 32 || !publicKey.done || !keys.some(allowed => allowed.equals(key))) return false;
    if (signature.string().toString() !== KEY_TYPE) return false;
    const raw = signature.string();
    if (raw.length !== 64 || !signature.done) return false;
    const signed = Buffer.concat([Buffer.from('SSHSIG', 'latin1'), sshString(NAMESPACE), sshString(reserved), sshString(algorithm), sshString(createHash(algorithm).update(payload).digest())]);
    return verify(null, signed, createPublicKey({ key: Buffer.concat([SPKI_PREFIX, key]), format: 'der', type: 'spki' }), raw);
  } catch { return false; }
}

export const UNTRUSTED_COMMIT = '서명되지 않았거나 신뢰하지 않는 키로 서명된 커밋이라 업데이트하지 않습니다.';

/**
 * Checks the signature of commit `sha` against the allowed signers of the installed HEAD. Run it right before every merge
 * or build of `sha`; an earlier verdict is not evidence for a later one.
 * One-time transition: when the installed HEAD has no allowed_signers file (a build from before signing), it cannot know
 * any key, so the check is skipped; the first signed release that adds the file starts the enforcement.
 */
export async function verifyCommitSignature(root: string, sha: string, exec: Run): Promise<SignatureVerdict> {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return { ok: false, reason: `${UNTRUSTED_COMMIT} (잘못된 커밋 ID)` };
  try {
    if (!(await exec('git', ['ls-tree', '--name-only', 'HEAD', '--', SIGNERS_PATH], root)).trim()) return { ok: true, skipped: true };
    const keys = allowedKeys(await exec('git', ['show', `HEAD:${SIGNERS_PATH}`], root));
    const signed = splitSignature(await exec('git', ['cat-file', 'commit', sha], root));
    if (!signed) return { ok: false, reason: UNTRUSTED_COMMIT };
    return verifyArmor(signed.payload, signed.armor, keys) ? { ok: true } : { ok: false, reason: UNTRUSTED_COMMIT };
  } catch (error) {
    return { ok: false, reason: `${UNTRUSTED_COMMIT} (서명을 확인하지 못했습니다: ${error instanceof Error ? error.message : String(error)})` };
  }
}
