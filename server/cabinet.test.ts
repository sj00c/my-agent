import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { datalessFiles, diskState, isDataless, readVerified, realFolder, setCabinetRuntime, writeAtomic } from './cabinet.js';
import { FeatureError } from './feature-context.js';
import { Store } from './store.js';
import { taskRegistry } from './tasks.js';

async function temp(t: TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), 'mybot-cabinet-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

const DATALESS = '40000000\n';
type Exec = (file: string, args: string[], options?: { timeout?: number }) => Promise<{ stdout: string; stderr: string }>;
/** A fake clock: `sleep` advances it, so timeouts need no real waiting. */
function clock() {
  const state = { at: 1_000_000, sleeps: 0 };
  return { state, now: () => state.at, sleep: async (ms: number) => { state.at += ms; state.sleeps++; } };
}
const fail = (code: number, stderr: string) => Object.assign(new Error(`Command failed: ${stderr}`), { code, stderr });

test('a dataless file is downloaded with brctl, polled until local, and read', async t => {
  const base = await temp(t);
  const file = path.join(base, 'a.txt');
  await writeFile(file, 'content');
  const clk = clock();
  const calls: string[] = [];
  let polls = 0, downloaded = false;
  const exec: Exec = async (command, args) => {
    calls.push(`${path.basename(command)} ${args[0]}`);
    if (command.endsWith('brctl')) { downloaded = true; return { stdout: '', stderr: '' }; }
    return { stdout: downloaded && ++polls > 2 ? '0\n' : DATALESS, stderr: '' };
  };
  const restore = setCabinetRuntime({ platform: 'darwin', exec, now: clk.now, sleep: clk.sleep });
  try {
    assert.equal((await readVerified(file)).toString(), 'content');
    assert.ok(calls.includes('brctl download'));
    assert.equal(clk.state.sleeps, 2, 'polled until the placeholder was filled');
  } finally { restore(); }
});

test('a download that never finishes times out with a Korean message and no real waiting', async t => {
  const base = await temp(t);
  const file = path.join(base, 'a.txt');
  await writeFile(file, 'content');
  const clk = clock();
  const restore = setCabinetRuntime({ platform: 'darwin', exec: async command => ({ stdout: command.endsWith('brctl') ? '' : DATALESS, stderr: '' }), now: clk.now, sleep: clk.sleep });
  try {
    await assert.rejects(readVerified(file, 3000), (error: unknown) => error instanceof FeatureError && error.status === 503 && /iCloud에서 파일을 내려받지 못했습니다\(3초\)/.test(error.message) && error.message.includes('a.txt'));
    assert.ok(clk.state.sleeps >= 6 && clk.state.sleeps < 10);
  } finally { restore(); }
});

test('a brctl failure fails fast and carries the exit code and stderr', async t => {
  const base = await temp(t);
  const file = path.join(base, 'a.txt');
  await writeFile(file, 'content');
  const clk = clock();
  const exec: Exec = async command => { if (command.endsWith('brctl')) throw fail(2, 'brctl: no iCloud account'); return { stdout: DATALESS, stderr: '' }; };
  const restore = setCabinetRuntime({ platform: 'darwin', exec, now: clk.now, sleep: clk.sleep });
  try {
    await assert.rejects(readVerified(file), (error: unknown) => error instanceof FeatureError && /종료 코드 2/.test(error.message) && /no iCloud account/.test(error.message) && error.message.includes('a.txt'));
    assert.equal(clk.state.sleeps, 0, 'no polling after a failed download command');
  } finally { restore(); }
});

test('a failing dataless probe propagates instead of reporting the file as ok', async t => {
  const base = await temp(t);
  const file = path.join(base, 'a.txt');
  await writeFile(file, 'content');
  const restore = setCabinetRuntime({ platform: 'darwin', exec: async () => { throw fail(1, 'stat: Operation not permitted'); } });
  try {
    await assert.rejects(isDataless(file), /Operation not permitted/);
    await assert.rejects(diskState(file), /Operation not permitted/);
    await assert.rejects(readVerified(file), /Operation not permitted/);
  } finally { restore(); }
  assert.deepEqual(await diskState(path.join(base, 'absent.txt')), { state: 'missing', size: 0, mtimeMs: 0 }, 'only ENOENT means missing');
});

test('diskState reports evicted placeholders from metadata alone', async t => {
  const base = await temp(t);
  const file = path.join(base, 'a.txt');
  await writeFile(file, 'content');
  const restore = setCabinetRuntime({ platform: 'darwin', exec: async () => ({ stdout: DATALESS, stderr: '' }) });
  try { assert.equal((await diskState(file)).state, 'evicted'); } finally { restore(); }
  assert.equal((await diskState(file)).state, 'ok');
});

test('a quarantine failure is logged with the file path and does not lose the file', async t => {
  const base = await temp(t);
  const warnings: { message: string; cause: unknown }[] = [];
  const restore = setCabinetRuntime({ platform: 'darwin', exec: async () => { throw fail(1, 'xattr: No such attribute'); }, warn: (message, cause) => warnings.push({ message, cause }) });
  try { await writeAtomic(base, 'in.txt', Buffer.from('x'), { received: true }); } finally { restore(); }
  assert.equal(await readFile(path.join(base, 'in.txt'), 'utf8'), 'x');
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.message.includes(path.join(base, 'in.txt')));
  assert.match(String((warnings[0]!.cause as Error).message), /No such attribute/);
});

test('writeAtomic leaves no .partial behind when it fails, and wraps the cause in Korean', async t => {
  const base = await temp(t);
  await writeFile(path.join(base, 'taken.txt'), 'old');
  await assert.rejects(writeAtomic(base, 'taken.txt', Buffer.from('new')), (error: unknown) => (error as NodeJS.ErrnoException).code === 'EEXIST');
  assert.deepEqual((await readdir(base)).sort(), ['taken.txt'], 'the target was not touched and no partial remains');
  assert.equal(await readFile(path.join(base, 'taken.txt'), 'utf8'), 'old');
  await assert.rejects(writeAtomic(path.join(base, 'no-such-dir'), 'a.txt', Buffer.from('x')), (error: unknown) => error instanceof FeatureError && /서류함에 저장하지 못했습니다\(ENOENT\)/.test(error.message));
  assert.equal(existsSync(path.join(base, 'no-such-dir')), false);
});

test('cabinet folder failures are FeatureErrors that name the cause', { skip: process.platform === 'win32' && 'POSIX folder permissions' }, async t => {
  const base = await temp(t);
  await assert.rejects(realFolder(base, '../escape'), (error: unknown) => error instanceof FeatureError && error.status === 409);
  await writeFile(path.join(base, 'file'), 'x');
  await assert.rejects(realFolder(base, 'file/sub'), (error: unknown) => error instanceof FeatureError && /실제 폴더가 아닙니다/.test(error.message));
  const locked = path.join(base, 'locked');
  await mkdir(locked);
  await chmod(locked, 0o500);
  t.after(() => chmod(locked, 0o700).catch(() => undefined));
  if (process.getuid?.() !== 0) await assert.rejects(realFolder(locked, 'new'), (error: unknown) => error instanceof FeatureError && error.status === 403 && /쓸 권한이 없습니다\(EACCES\)/.test(error.message));
});

test('reconcile marks a sync conflict and an evicted placeholder', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'mybot-cabinet-'));
  const store = new Store(path.join(base, 'data'), { cabinetRoot: path.join(base, 'Documents', 'My-bot') });
  // One hook closes the store before the folder goes: Windows cannot delete an open database.
  t.after(async () => { store.close(); await rm(base, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, '봇').session;
  const registry = taskRegistry(store);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:1', title: 't' });
  const a = await registry.saveDeliverable(bot.id, { task, name: 'a.hwp', bytes: Buffer.from('a'), tool: 'deliver', source: 'deliver' });
  const b = await registry.saveDeliverable(bot.id, { task, name: 'b.hwp', bytes: Buffer.from('b'), tool: 'deliver', source: 'deliver' });
  await writeFile(path.join(path.dirname(registry.absolute(a.path!)), 'a 2.hwp'), 'other side');
  const restore = setCabinetRuntime({ platform: 'darwin', exec: async (_command, args) => ({ stdout: args.slice(3).map(file => `${file.endsWith('b.hwp') ? '40000000' : '0'} ${file}\n`).join(''), stderr: '' }) });
  try {
    const counts = await registry.reconcile();
    assert.equal(counts.conflict, 1);
    assert.equal(counts.evicted, 1);
  } finally { restore(); }
  assert.equal(registry.file(a.id)!.state, 'conflict');
  assert.equal(registry.file(b.id)!.state, 'evicted');
  await rm(path.join(path.dirname(registry.absolute(a.path!)), 'a 2.hwp'));
  await registry.reconcile();
  assert.equal(registry.file(a.id)!.state, 'ok');
  assert.equal(registry.file(b.id)!.state, 'ok', 'once the placeholder is filled the row is ok again without a hash');
});

/** The PowerShell script a Windows probe or recall ran (it is passed UTF-16LE base64 encoded). */
const psScript = (args: string[]) => Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
const RECALL_ON_DATA_ACCESS = String(0x400000 | 0x20);

test('Windows: an OneDrive placeholder is recognised from its attributes, recalled by a bounded read, then read', async t => {
  const base = await temp(t);
  const file = path.join(base, "김's 서식.hwp");
  await writeFile(file, 'content');
  const clk = clock();
  const scripts: { script: string; timeout?: number }[] = [];
  let recalled = false;
  const restore = setCabinetRuntime({ platform: 'win32', now: clk.now, sleep: clk.sleep, exec: async (command, args, options) => {
    assert.equal(command, 'powershell.exe');
    const script = psScript(args);
    scripts.push({ script, timeout: options?.timeout });
    if (script.includes('OpenRead')) { recalled = true; return { stdout: '', stderr: '' }; }
    return { stdout: `${recalled ? 32 : RECALL_ON_DATA_ACCESS}\r\n`, stderr: '' };
  } });
  try {
    assert.equal((await diskState(file)).state, 'evicted');
    assert.equal((await readVerified(file, 5000)).toString(), 'content');
    assert.ok(scripts[0].script.includes(`-LiteralPath '${file.replace(/'/g, "''")}'`), 'the Korean path with a quote is passed literally');
    assert.equal(scripts.find(item => item.script.includes('OpenRead'))?.timeout, 5000, 'the recall read is bounded by the timeout');
    assert.equal((await diskState(file)).state, 'ok');
  } finally { restore(); }
});

test('Windows: a recall that runs past the timeout fails with an OneDrive message', async t => {
  const base = await temp(t);
  const file = path.join(base, 'a.hwp');
  await writeFile(file, 'content');
  const restore = setCabinetRuntime({ platform: 'win32', exec: async (_command, args) => {
    if (psScript(args).includes('OpenRead')) throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null });
    return { stdout: RECALL_ON_DATA_ACCESS, stderr: '' };
  } });
  try {
    await assert.rejects(readVerified(file, 3000), (error: unknown) => error instanceof FeatureError && error.status === 503 && /OneDrive에서 파일을 내려받지 못했습니다\(3초\)/.test(error.message) && error.message.includes('a.hwp'));
  } finally { restore(); }
});

test('Windows: unreadable attributes propagate instead of reporting the file as ok', async t => {
  const base = await temp(t);
  const file = path.join(base, 'a.txt');
  await writeFile(file, 'content');
  const restore = setCabinetRuntime({ platform: 'win32', exec: async () => ({ stdout: '', stderr: 'Get-Item: denied' }) });
  try { await assert.rejects(isDataless(file), /파일 속성을 읽지 못했습니다/); } finally { restore(); }
});

test('datalessFiles asks stat once per chunk of names, keeps names with spaces, and tolerates vanished files', async t => {
  const calls: string[][] = [];
  const files = Array.from({ length: 5 }, (_, index) => `/cab/${'가'.repeat(15_000)} ${index}.hwp`);
  const restore = setCabinetRuntime({ platform: 'darwin', exec: async (_command, args) => {
    calls.push(args);
    return { stdout: args.slice(3).map(file => `${file.endsWith('1.hwp') || file.endsWith('3.hwp') ? '40000000' : '0'} ${file}\n`).join(''), stderr: '' };
  } });
  try {
    const found = await datalessFiles(files);
    assert.deepEqual([...found!].sort(), [files[1], files[3]].sort());
    assert.ok(calls.length > 1 && calls.length < files.length, 'chunked under the argument limit, not one process per file');
    assert.ok(calls.every(args => args[2] === '--' && args.slice(3).join('').length <= 128 * 1024));
    assert.deepEqual(calls.flatMap(args => args.slice(3)), files);
  } finally { restore(); }

  const gone = setCabinetRuntime({ platform: 'darwin', exec: async (_command, args) => {
    throw Object.assign(new Error('stat failed'), { code: 1, stdout: `40000000 ${args[3]}\n`, stderr: `stat: ${args[4]}: stat: No such file or directory\n` });
  } });
  try { assert.deepEqual([...(await datalessFiles(['/a b.txt', '/gone.txt']))!], ['/a b.txt']); } finally { gone(); }
  const denied = setCabinetRuntime({ platform: 'darwin', exec: async () => { throw Object.assign(new Error('stat failed'), { code: 1, stdout: '', stderr: 'stat: /a: Operation not permitted\n' }); } });
  try { await assert.rejects(datalessFiles(['/a']), /stat failed/); } finally { denied(); }
  const linux = setCabinetRuntime({ platform: 'linux' });
  try { assert.equal(await datalessFiles(files), undefined, 'only macOS batches'); } finally { linux(); }
});
