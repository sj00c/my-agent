import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_MOVED_LOG, DATA_MOVING_LOG } from '../shared/startup-wait.js';
import { checkKeychainIdentity, describeIdentityFailure, type CredentialProbe, type IdentityReport } from './identity-preflight.js';
import { readInstanceFile, writeInstanceFile } from './store.js';

/** Raised when the data folder must not be opened; the server exits with code 1 and creates nothing. */
export class DataRootError extends Error {}

export type DataRootOutcome = 'none' | 'migrated' | 'finished';
export interface DataRootReport {
  at: string; outcome: DataRootOutcome; legacy: string; target: string; archivedLegacy?: string;
  files?: number; bytes?: number; databaseSha256?: string; identity?: IdentityReport; preMigration?: string;
}

const SKIP = (name: string) => name.startsWith('local-update-') || name.startsWith('sessions.before-compaction.sqlite') || name === 'server.lock';

async function portAnswers(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = connect({ host: '127.0.0.1', port });
  socket.setTimeout(1000);
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('timeout', () => { socket.destroy(); resolve(false); });
  socket.once('error', () => resolve(false));
  return promise;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** `<root>/server.lock`: the pid of the server that owns this data folder. */
export async function writeServerLock(root: string): Promise<void> {
  await writeFile(path.join(root, 'server.lock'), `${process.pid}\n`, { mode: 0o600 });
}

async function lockedByLiveServer(root: string): Promise<number | undefined> {
  const text = await readFile(path.join(root, 'server.lock'), 'utf8').catch(() => '');
  const pid = Number(text.trim());
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid && pidAlive(pid) ? pid : undefined;
}

interface Manifest { files: Map<string, number>; bytes: number }
async function manifest(root: string, relative = '', into: Manifest = { files: new Map(), bytes: 0 }): Promise<Manifest> {
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    if (!relative && SKIP(entry.name)) continue;
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) await manifest(root, name, into);
    else {
      const size = entry.isFile() ? (await lstat(path.join(root, name))).size : -1;
      into.files.set(name, size);
      if (size > 0) into.bytes += size;
    }
  }
  return into;
}

const sha256 = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');

async function renameWithRetry(from: string, to: string): Promise<void> {
  const deadline = Date.now() + (process.platform === 'win32' ? 10_000 : 0);
  for (;;) {
    try { await rename(from, to); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'EACCES'].includes(code ?? '') || Date.now() > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

const stamp = (date: Date) => date.toISOString().replace(/[:.]/g, '-');

/**
 * Phase A: move the pre-redesign dev data folder (`<repo>/.agent-desk`) to the unified app data folder. Decided from
 * disk only, run before the Store opens any database, and never deletes the legacy folder (it is renamed to
 * `.agent-desk.migrated-<ts>` beside it). A target that already has its own database while legacy data still exists is
 * split-brain and refused: picking either side would hide the other side's bots.
 */
export async function migrateDataRoot({ legacy, target, port, probe, instanceKey: givenKey, log = console.log, now = new Date() }: {
  /** Keychain namespace of the legacy data; defaults to the legacy folder path (a dry run on a copy passes the original's). */
  legacy: string; target: string; port?: number; probe?: CredentialProbe; instanceKey?: string; log?: (line: string) => void; now?: Date;
}): Promise<DataRootReport> {
  legacy = path.resolve(legacy); target = path.resolve(target);
  const base: DataRootReport = { at: now.toISOString(), outcome: 'none', legacy, target };
  if (legacy === target || !existsSync(path.join(legacy, 'sessions.sqlite'))) return base;
  const instance = readInstanceFile(target);
  const targetDb = existsSync(path.join(target, 'sessions.sqlite'));
  const archive = async (report: DataRootReport): Promise<DataRootReport> => {
    const archivedLegacy = `${legacy}.migrated-${stamp(now)}`;
    await renameWithRetry(legacy, archivedLegacy);
    const done = { ...report, archivedLegacy };
    await mkdir(path.join(target, 'migrations'), { recursive: true });
    await writeFile(path.join(target, 'migrations', `${stamp(now)}-data-root.json`), `${JSON.stringify(done, null, 2)}\n`, { mode: 0o600 });
    log(`${DATA_MOVED_LOG}${archivedLegacy}`);
    return done;
  };
  if (instance?.migratedFrom && targetDb) {
    if (path.resolve(instance.migratedFrom) !== legacy) throw new DataRootError(`${target}은(는) 다른 폴더(${instance.migratedFrom})에서 옮겨 온 데이터입니다. ${legacy}를 직접 확인하세요.`);
    // A crash between the folder rename and archiving the legacy folder: finish the job.
    return archive({ ...base, outcome: 'finished' });
  }
  if (targetDb) throw new DataRootError(`데이터가 두 곳에 있습니다: ${legacy}와 ${target}. 한쪽을 옮기거나 지운 뒤 다시 여세요 (자동으로 고르지 않습니다).`);

  const pid = await lockedByLiveServer(legacy);
  if (pid) throw new DataRootError(`이전 My-bot 서버(pid ${pid})가 ${legacy}를 쓰는 중입니다. 종료한 뒤 다시 여세요.`);
  if (port && await portAnswers(port)) throw new DataRootError(`포트 ${port}에서 이전 버전 서버가 실행 중입니다. 종료한 뒤 다시 여세요.`);

  const instanceKey = givenKey ?? path.resolve(legacy);
  const db = new DatabaseSync(path.join(legacy, 'sessions.sqlite'));
  let identity: IdentityReport;
  try {
    identity = await checkKeychainIdentity({ instanceKey, db, root: legacy, ...(probe ? { probe } : {}) });
    if (!identity.ok) throw new DataRootError(`자격 증명 확인에 실패해 데이터를 옮기지 않았습니다: ${describeIdentityFailure(identity)}`);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }

  log(`${DATA_MOVING_LOG}${legacy} -> ${target}`);
  const partial = `${target}.partial`;
  await rm(partial, { recursive: true, force: true });
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await cp(legacy, partial, {
    recursive: true, preserveTimestamps: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
    filter: source => path.dirname(source) !== legacy || !SKIP(path.basename(source)),
  });
  const [before, after] = [await manifest(legacy), await manifest(partial)];
  const missing = [...before.files].filter(([name, size]) => after.files.get(name) !== size).map(([name]) => name);
  if (missing.length || before.files.size !== after.files.size) throw new DataRootError(`복사 확인 실패 (${missing.slice(0, 5).join(', ') || '파일 수 불일치'}). 원본은 그대로입니다.`);
  const databaseSha256 = await sha256(path.join(partial, 'sessions.sqlite'));
  if (databaseSha256 !== await sha256(path.join(legacy, 'sessions.sqlite'))) throw new DataRootError('데이터베이스 복사본이 원본과 다릅니다. 원본은 그대로입니다.');
  const copy = new DatabaseSync(path.join(partial, 'sessions.sqlite'));
  try {
    const result = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    if (result.integrity_check !== 'ok') throw new DataRootError(`데이터베이스 복사본 검사 실패: ${result.integrity_check}`);
  } finally { copy.close(); }
  writeInstanceFile(partial, { instanceKey, createdAt: now.toISOString(), migratedFrom: legacy, migratedAt: now.toISOString() });

  let preMigration: string | undefined;
  if (existsSync(target)) {
    // Only non-database leftovers can be here (desktop state written by a build that ran before the server migrated).
    preMigration = `${target}.pre-migration-${stamp(now)}`;
    await renameWithRetry(target, preMigration);
  }
  await renameWithRetry(partial, target);
  return archive({ ...base, outcome: 'migrated', files: after.files.size, bytes: after.bytes, databaseSha256, identity, ...(preMigration ? { preMigration } : {}) });
}

