import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import koffi from 'koffi';
import { FeatureError } from './feature-context.js';
import { KeychainSecrets, WindowsSecrets, platformSecrets, secureStorageSupported } from './secrets.js';
import { CREDENTIAL_BLOB_LIMIT, CREDENTIALW, CredentialStoreError, ERROR_NO_SUCH_LOGON_SESSION, type CredentialStore } from './windows-credentials.js';
import { STARTUPINFOEXW } from './windows-process.js';

/** In-memory Credential Manager with the real per-credential blob ceiling. */
class FakeCredentials implements CredentialStore {
  readonly items = new Map<string, { blob: Buffer; userName: string }>();
  failWrite: number | undefined;
  corruptWrites = false;
  read(target: string) { const item = this.items.get(target); return item && Buffer.from(item.blob); }
  write(target: string, blob: Buffer, userName: string) {
    if (blob.length > CREDENTIAL_BLOB_LIMIT) throw new RangeError('blob too large');
    if (this.failWrite !== undefined) throw new CredentialStoreError('CredWriteW', this.failWrite);
    this.items.set(target, { blob: this.corruptWrites ? Buffer.from('other') : Buffer.from(blob), userName });
  }
  remove(target: string) { return this.items.delete(target); }
  list(prefix: string) { return [...this.items.keys()].filter(key => key.startsWith(prefix)); }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-win-secrets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = new FakeCredentials();
  const vault = new WindowsSecrets({ root, instanceKey: root }, () => credentials);
  const prefix = `My-bot.features.${createHash('sha256').update(root).digest('hex').slice(0, 24)}/`;
  const blobs = async () => { try { return await readdir(path.join(root, 'secure-blobs')); } catch { return []; } };
  return { root, credentials, vault, prefix, blobs };
}

const rejectsWith = (status: number, pattern?: RegExp) => (error: unknown) =>
  error instanceof FeatureError && error.status === status && (!pattern || pattern.test(error.message));

test('Windows secrets round-trip Korean values inline under the per-root Keychain-compatible service name', async t => {
  const { credentials, vault, prefix, blobs } = await fixture(t);
  const value = { username: '홍길동', password: '비밀번호-한글✓', note: '회사 SSO 🔐' };
  await vault.set('login-1', value);
  assert.deepEqual(await vault.get('login-1'), value);
  const item = credentials.items.get(`${prefix}login-1`)!;
  assert.equal(item.blob[0], 1, 'small values are stored inline');
  assert.equal(item.userName, 'login-1');
  assert.equal(JSON.parse(item.blob.subarray(1).toString('utf8')).password, value.password, 'stored as UTF-8 JSON');
  assert.deepEqual(await blobs(), []);
  assert.equal(await vault.get('missing'), undefined);
  await vault.set('token', 'plain-string');
  assert.equal(await vault.get<string>('token'), 'plain-string');
});

test('values larger than one credential blob are sealed to a file whose key lives only in Credential Manager', async t => {
  const { root, credentials, vault, prefix, blobs } = await fixture(t);
  const large = { refresh: 'r'.repeat(3000), memo: '가나다라마바사'.repeat(1500) };
  await vault.set('google-oauth', large);
  const record = credentials.items.get(`${prefix}google-oauth`)!.blob;
  assert.equal(record.length, 49);
  assert.equal(record[0], 2);
  const files = await blobs();
  assert.equal(files.length, 1);
  const sealed = await readFile(path.join(root, 'secure-blobs', files[0]!));
  assert.ok(!sealed.includes(Buffer.from('rrrrrrrr')) && !sealed.includes(Buffer.from('가나다', 'utf8')), 'file holds ciphertext only');
  assert.deepEqual(await vault.get('google-oauth'), large);

  // Replacing a sealed value removes the old file; shrinking back moves it inline.
  const larger = { refresh: 's'.repeat(5000) };
  await vault.set('google-oauth', larger);
  const replaced = await blobs();
  assert.equal(replaced.length, 1);
  assert.notEqual(replaced[0], files[0]);
  assert.deepEqual(await vault.get('google-oauth'), larger);
  await vault.set('google-oauth', { refresh: 'short' });
  assert.deepEqual(await blobs(), []);
  assert.deepEqual(await vault.get('google-oauth'), { refresh: 'short' });

  // The boundary: exactly CREDENTIAL_BLOB_LIMIT bytes inline, one more sealed.
  const fits = 'x'.repeat(CREDENTIAL_BLOB_LIMIT - 3); // JSON quotes + tag byte
  await vault.set('edge', fits);
  assert.equal(credentials.items.get(`${prefix}edge`)!.blob.length, CREDENTIAL_BLOB_LIMIT);
  await vault.set('edge', `${fits}x`);
  assert.equal(credentials.items.get(`${prefix}edge`)!.blob[0], 2);
  assert.equal(await vault.get('edge'), `${fits}x`);
});

test('delete removes the credential and its sealed file; missing values delete cleanly', async t => {
  const { credentials, vault, prefix, blobs } = await fixture(t);
  await vault.set('small', { a: '한' });
  await vault.set('big', { a: '한'.repeat(2000) });
  assert.equal((await blobs()).length, 1);
  await vault.delete('big');
  await vault.delete('small');
  await vault.delete('never-saved');
  assert.equal(credentials.list(prefix).length, 0);
  assert.deepEqual(await blobs(), []);
  assert.equal(await vault.get('big'), undefined);
});

test('tampered or missing sealed files and invalid input fail closed with Korean errors', async t => {
  const { root, vault, blobs } = await fixture(t);
  await vault.set('big', 'v'.repeat(4000));
  const file = path.join(root, 'secure-blobs', (await blobs())[0]!);
  const sealed = await readFile(file);
  sealed.writeUInt8(sealed.readUInt8(sealed.length - 1) ^ 1, sealed.length - 1);
  await writeFile(file, sealed);
  await assert.rejects(vault.get('big'), rejectsWith(503, /해독/));
  await rm(file);
  await assert.rejects(vault.get('big'), rejectsWith(503, /해독/));
  await assert.rejects(vault.set('huge', 'x'.repeat(80000)), rejectsWith(400));
  await assert.rejects(vault.set('bad id!', 'x'), rejectsWith(400));
});

test('a failed or unconfirmed write keeps the previous value and leaves no orphaned ciphertext', async t => {
  const { credentials, vault, blobs } = await fixture(t);
  await vault.set('item', 'original');
  credentials.failWrite = ERROR_NO_SUCH_LOGON_SESSION;
  await assert.rejects(vault.set('item', 'n'.repeat(4000)), rejectsWith(503, /정책/));
  assert.deepEqual(await blobs(), []);
  credentials.failWrite = 5;
  await assert.rejects(vault.set('item', 'next'), rejectsWith(503, /오류 5/));
  credentials.failWrite = undefined;
  assert.equal(await vault.get('item'), 'original');
  credentials.corruptWrites = true;
  await assert.rejects(vault.set('other', 'n'.repeat(4000)), rejectsWith(503, /확인/));
  assert.deepEqual(await blobs(), []);
});

test('data folder identities never share credentials', async t => {
  const first = await fixture(t);
  const second = new WindowsSecrets({ root: first.root, instanceKey: path.join(first.root, 'other') }, () => first.credentials);
  await first.vault.set('same', 'a');
  await second.set('same', 'b');
  assert.equal(await first.vault.get('same'), 'a');
  assert.equal(await second.get('same'), 'b');
});

test('the backend is chosen by platform at one construction point', () => {
  const identity = { root: '/tmp/root', instanceKey: '/tmp/root' };
  assert.ok(platformSecrets(identity, 'win32') instanceof WindowsSecrets);
  assert.ok(platformSecrets(identity, 'darwin') instanceof KeychainSecrets);
  assert.ok(platformSecrets(identity, 'linux') instanceof KeychainSecrets);
  assert.equal(secureStorageSupported('darwin'), true);
  assert.equal(secureStorageSupported('win32'), true);
  assert.equal(secureStorageSupported('linux'), false);
});

test('Win32 struct layouts match the 64-bit SDK', { skip: koffi.sizeof('void *') !== 8 }, () => {
  assert.equal(koffi.sizeof(CREDENTIALW), 80);
  assert.equal(koffi.offsetof(CREDENTIALW, 'TargetName'), 8);
  assert.equal(koffi.offsetof(CREDENTIALW, 'LastWritten'), 24);
  assert.equal(koffi.offsetof(CREDENTIALW, 'CredentialBlobSize'), 32);
  assert.equal(koffi.offsetof(CREDENTIALW, 'CredentialBlob'), 40);
  assert.equal(koffi.offsetof(CREDENTIALW, 'Persist'), 48);
  assert.equal(koffi.offsetof(CREDENTIALW, 'UserName'), 72);
  assert.equal(koffi.sizeof(STARTUPINFOEXW), 112);
  assert.equal(koffi.offsetof(STARTUPINFOEXW, 'lpAttributeList'), 104);
});
