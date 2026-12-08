import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UNTRUSTED_COMMIT, allowedKeys, splitSignature, verifyCommitSignature } from './commit-signature.js';
import { run, type Run } from './dev-updates.js';

const str = (value: Buffer | string) => { const data = Buffer.from(value); const n = Buffer.alloc(4); n.writeUInt32BE(data.length); return Buffer.concat([n, data]); };
const SHA = 'a'.repeat(40);

function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).subarray(-32);
  const blob = Buffer.concat([str('ssh-ed25519'), str(raw)]);
  return { privateKey, line: (options = '') => `dev@example.com ${options ? `${options} ` : ''}ssh-ed25519 ${blob.toString('base64')}`, blob };
}

/** An SSHSIG armor over `payload`, built by hand. */
function armor(key: { privateKey: KeyObject; blob: Buffer }, payload: Buffer, namespace = 'git', algorithm = 'sha512') {
  const signed = Buffer.concat([Buffer.from('SSHSIG'), str(namespace), str(''), str(algorithm), str(createHash(algorithm).update(payload).digest())]);
  const signature = str(Buffer.concat([str('ssh-ed25519'), str(sign(null, signed, key.privateKey))]));
  const blob = Buffer.concat([Buffer.from('SSHSIG'), Buffer.from([0, 0, 0, 1]), str(key.blob), str(namespace), str(''), str(algorithm), signature]);
  const lines = blob.toString('base64').match(/.{1,70}/g)!;
  return ['-----BEGIN SSH SIGNATURE-----', ...lines, '-----END SSH SIGNATURE-----'].join('\n');
}

const UNSIGNED = `tree ${'b'.repeat(40)}\nparent ${'c'.repeat(40)}\nauthor A <a@example.com> 1700000000 +0900\ncommitter A <a@example.com> 1700000000 +0900\n\nrelease\n`;
const signedObject = (armored: string) => UNSIGNED.replace('\n\nrelease', `\ngpgsig ${armored.split('\n').join('\n ')}\n\nrelease`);

/** HEAD carries `signers` (undefined: no file); the target commit object is `object`. */
function fakeGit(signers: string | undefined, object: string, calls: string[] = []): Run {
  return async (_command, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'ls-tree') return signers === undefined ? '' : '.github/allowed_signers\n';
    if (args[0] === 'show') { assert.equal(args[1], 'HEAD:.github/allowed_signers'); return signers!; }
    if (args[0] === 'cat-file') { assert.deepEqual(args.slice(1), ['commit', SHA]); return object; }
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
}

test('a commit signed by an allowed key verifies, with either hash algorithm', async () => {
  const key = newKey();
  for (const algorithm of ['sha512', 'sha256']) {
    const object = signedObject(armor(key, Buffer.from(UNSIGNED), 'git', algorithm));
    assert.deepEqual(await verifyCommitSignature('.', SHA, fakeGit(`# keys\n${key.line('namespaces="git"')}\n`, object)), { ok: true });
  }
  assert.deepEqual(splitSignature(signedObject(armor(key, Buffer.from(UNSIGNED))))!.payload, Buffer.from(UNSIGNED));
});

test('unsigned, foreign-key, tampered and wrong-namespace commits fail', async () => {
  const trusted = newKey(), other = newKey();
  const signers = trusted.line();
  const fails = async (object: string, list = signers) => assert.deepEqual(await verifyCommitSignature('.', SHA, fakeGit(list, object)), { ok: false, reason: UNTRUSTED_COMMIT });
  await fails(UNSIGNED);
  await fails(signedObject(armor(other, Buffer.from(UNSIGNED))));
  await fails(signedObject(armor(trusted, Buffer.from(UNSIGNED))).replace('release', 'something else'));
  await fails(signedObject(armor(trusted, Buffer.from(UNSIGNED), 'file')));
  await fails(signedObject(armor(trusted, Buffer.from(UNSIGNED))), other.line());
  await fails(signedObject(armor(trusted, Buffer.from(UNSIGNED))), trusted.line('namespaces="file"'));
  await fails(signedObject(armor(trusted, Buffer.from(UNSIGNED))), trusted.line('cert-authority'));
  await fails(signedObject(armor(trusted, Buffer.from(UNSIGNED))).replace('-----END SSH SIGNATURE-----', ''));
});

test('allowed signers come from the installed HEAD, never from the target commit', async () => {
  const trusted = newKey(), attacker = newKey();
  const calls: string[] = [];
  const object = signedObject(armor(attacker, Buffer.from(UNSIGNED)));
  assert.equal((await verifyCommitSignature('.', SHA, fakeGit(trusted.line(), object, calls))).ok, false);
  assert.ok(calls.includes('show HEAD:.github/allowed_signers'));
  assert.ok(calls.every(call => !call.includes(SHA) || call.startsWith('cat-file commit')));
});

test('an installed HEAD without allowed_signers skips the check (one-time transition); a bad commit id or git failure refuses', async () => {
  assert.deepEqual(await verifyCommitSignature('.', SHA, fakeGit(undefined, UNSIGNED)), { ok: true, skipped: true });
  const bad = await verifyCommitSignature('.', '--upload-pack=x', fakeGit('', UNSIGNED));
  assert.equal(bad.ok, false);
  const broken = await verifyCommitSignature('.', SHA, async () => { throw new Error('git exploded'); });
  assert.ok(!broken.ok && broken.reason.startsWith(UNTRUSTED_COMMIT) && broken.reason.includes('git exploded'));
});

test('allowed_signers parsing ignores comments, other key types and unsupported options', () => {
  const key = newKey();
  const text = ['# comment', '', 'a@b ssh-rsa AAAAB3NzaC1yc2E', key.line('namespaces="git,file"'), key.line('valid-before="2000"'), 'bad line'].join('\n');
  assert.deepEqual(allowedKeys(text), [key.blob.subarray(-32)]);
});

const hasSshKeygen = (() => { try { execFileSync('ssh-keygen', ['-V'], { stdio: 'ignore' }); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; } })();

test('a commit signed by real git + ssh-keygen verifies, and a tampered copy does not', { skip: !hasSshKeygen && 'ssh-keygen is not installed' }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'commit-signature-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => run('git', args, dir);
  const keyFile = path.join(dir, 'id');
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyFile, '-C', 'test'], dir);
  const publicKey = (await readFile(`${keyFile}.pub`, 'utf8')).trim();
  await git('init', '--quiet');
  await git('config', 'user.email', 't@example.com'); await git('config', 'user.name', 'T');
  await git('config', 'gpg.format', 'ssh'); await git('config', 'user.signingkey', `${keyFile}.pub`);
  await mkdir(path.join(dir, '.github'));
  await writeFile(path.join(dir, '.github', 'allowed_signers'), `t@example.com namespaces="git" ${publicKey.split(' ').slice(0, 2).join(' ')}\n`);
  await git('add', '.'); await git('commit', '--quiet', '-m', 'signers');
  await writeFile(path.join(dir, 'a.txt'), '1\n');
  await git('add', '.'); await git('commit', '--quiet', '-S', '-m', 'signed release');
  const signed = (await git('rev-parse', 'HEAD')).trim();
  assert.deepEqual(await verifyCommitSignature(dir, signed, run), { ok: true });
  const object = await git('cat-file', 'commit', signed);
  assert.equal((await verifyCommitSignature(dir, signed, async (command, args, cwd, input) => args[0] === 'cat-file' ? object.replace('signed release', 'forged release') : run(command, args, cwd, input))).ok, false);
});
