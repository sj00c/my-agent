import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { removeInterruptedContainers, startContainer, turnClock, type RuntimeOptions } from './runtime.js';
import { laneKey } from './docker-identity.js';
import type { ToolBridge } from './tool-bridge.js';
import type { Session } from '../shared/types.js';

const capability = 'a'.repeat(64);
// The fake `docker` is a /bin/sh script found through PATH, which Windows cannot run as a program.
const noShell = process.platform === 'win32' && 'the fake docker is a /bin/sh script';
const text = (n: number) => `{"type":"text","text":"${n}","messageId":"m","mode":"delta"}`;

/** Runs a fake `docker run` whose body is `script`; `docker stop`/`rm` kill it like the real CLI would. */
async function run(script: string, options: RuntimeOptions, reviewOnly = true) {
  const root = await mkdtemp(path.join(tmpdir(), 'runtime-deadline-'));
  const savedPath = process.env.PATH;
  try {
    await writeFile(path.join(root, 'docker'), `#!/bin/sh
if [ "$1" != run ]; then pkill -P "$(cat '${root}/pid')"; kill "$(cat '${root}/pid')"; exit 0; fi
echo $$ > '${root}/pid'
${script}
`);
    await chmod(path.join(root, 'docker'), 0o755);
    process.env.PATH = `${root}:${savedPath}`;
    const now = new Date().toISOString();
    const session: Session = { id: 's1', title: 't', provider: 'claude', status: 'running', createdAt: now, updatedAt: now };
    const running = startContainer(session, 't1', root, root, { provider: 'claude', prompt: 'hi', reviewOnly },
      { provider: 'claude', token: 'x', secrets: [], dispose: async () => {} }, () => {}, options);
    return await running.completion;
  } finally {
    process.env.PATH = savedPath;
    await rm(root, { recursive: true, force: true });
  }
}

test('a silent runner is stopped after the idle limit, with a resume hint', { skip: noShell }, async () => {
  const result = await run('sleep 30', { idleMs: 300, deadlineMs: 60_000 });
  assert.equal(result.success, false);
  assert.match(result.error ?? '', /응답하지 않아/);
  assert.match(result.error ?? '', /계속/);
});

test('steady output keeps a turn alive past the idle limit', { skip: noShell }, async () => {
  const loop = Array.from({ length: 20 }, (_, n) => n).map(n => `echo '${text(n)}'; sleep 0.1`).join('\n');
  const result = await run(`${loop}\necho '{"type":"done"}'`, { idleMs: 1000, deadlineMs: 60_000 });
  assert.deepEqual(result, { cancelled: false, success: true });
});

test('a tool call in flight (approval wait, long tool) does not count as idle', { skip: noShell }, async () => {
  const bridge = { openRun: () => ({ capability, handle: () => new Promise(resolve => setTimeout(() => resolve({}), 1500)), close() {} }) } as unknown as ToolBridge;
  const script = `echo '{"type":"bridge-request","id":"r1","capability":"${capability}","method":"call","tool":"x"}'\nsleep 2\necho '{"type":"done"}'`;
  const result = await run(script, { idleMs: 1000, deadlineMs: 60_000, bridge }, false);
  assert.deepEqual(result, { cancelled: false, success: true });
});

test('the absolute cap still stops a turn that never finishes', { skip: noShell }, async () => {
  // The idle limit stays well beyond the cap: under a loaded test run the fake runner's output can pause for over a
  // second, and the idle stop would then answer first.
  const result = await run(`while true; do echo '${text(0)}'; sleep 0.1; done`, { idleMs: 10_000, deadlineMs: 1500 });
  assert.equal(result.success, false);
  assert.match(result.error ?? '', /실행 제한 시간/);
});

test('a Docker failure while cleaning interrupted containers returns the names instead of throwing', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sessions = [{ id: 's1', activeTurnId: 't1' }, { id: 's2' }, { id: 's3', activeTurnId: 't3' }] as Session[];
  const expected = ['ad-runner-' + laneKey('s1') + '-' + laneKey('t1'), 'agent-desk-s1-t1', 'ad-runner-' + laneKey('s3') + '-' + laneKey('t3'), 'agent-desk-s3-t3'];
  const calls: string[][] = [];
  const failing = async (args: string[]) => { calls.push(args); throw new Error('Cannot connect to the Docker daemon'); };
  assert.deepEqual(await removeInterruptedContainers(db, sessions, failing), expected);
  assert.equal(calls.length, 4);
  for (const [index, name] of expected.entries()) {
    assert.deepEqual(calls[index], ['ps', '-aq', '--filter', `name=^/${name}$`, '--filter', 'label=app=agent-desk']);
  }
  const removed: string[][] = [];
  const working = async (args: string[]) => {
    if (args[0] === 'rm') { removed.push(args.slice(2)); return ''; }
    const filter = args.find(value => value.startsWith('name=^/'))!;
    return `id-${filter.slice('name=^/'.length, -1)}\n`;
  };
  assert.deepEqual(await removeInterruptedContainers(db, sessions, working), []);
  assert.deepEqual(removed, expected.map(name => [`id-${name}`]), 'removal uses the IDs verified by the app-owned, exact-name query');
});

test('once Docker answers only failures remain pending', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sessions = [{ id: 's1', activeTurnId: 't1' }, { id: 's2', activeTurnId: 't2' }] as Session[];
  const removed: string[] = [];
  const reachable = async (args: string[]) => {
    if (args[0] === 'ps' && args.some(arg => arg.includes('s2-t2'))) throw new Error('Cannot connect to the Docker daemon');
    if (args[0] === 'rm') removed.push(args[2]!);
    if (args[0] === 'ps') return `id-${args.find(arg => arg.startsWith('name=^/'))?.slice('name=^/'.length, -1)}\n`;
    return '';
  };
  assert.deepEqual(await removeInterruptedContainers(db, sessions, reachable), ['agent-desk-s2-t2']);
  assert.equal(removed.length, 3);
  assert.deepEqual(await removeInterruptedContainers(db, [], async () => ''), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM interrupted_containers').get()?.n, 0);
});

test('the Docker-ready retry survives another offline restart after the active turn was cleared', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'interrupted-'));
  const file = path.join(dir, 'sessions.sqlite');
  let db = new DatabaseSync(file);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const session = { id: 's-private', activeTurnId: 't-private' } as Session;
  const names = [`ad-runner-${laneKey(session.id)}-${laneKey(session.activeTurnId!)}`, `agent-desk-${session.id}-${session.activeTurnId}`];
  const unavailable = async () => { throw new Error('Cannot connect to the Docker daemon'); };
  const failed = await removeInterruptedContainers(db, [session], unavailable);
  assert.deepEqual(failed, names);
  db.close();
  db = new DatabaseSync(file);
  assert.deepEqual(await removeInterruptedContainers(db, [], unavailable), names);

  const checked: string[] = [], removed: string[] = [];
  const reachable = async (args: string[]) => {
    if (args[0] === 'ps') {
      const exact = args.find(value => value.startsWith('name=^/'))!.slice('name=^/'.length, -1);
      checked.push(exact);
      return args.includes('label=app=agent-desk') ? `id-${exact}\n` : '';
    }
    if (args[0] === 'rm') removed.push(...args.slice(2));
    return '';
  };
  assert.deepEqual(await removeInterruptedContainers(db, [], reachable), []);
  assert.deepEqual(checked, names);
  assert.deepEqual(removed, names.map(name => `id-${name}`));
  assert.equal(db.prepare('SELECT count(*) AS n FROM interrupted_containers').get()?.n, 0);
});

test('time the computer spends asleep counts toward neither the idle limit nor the deadline', () => {
  let now = 0;
  const clock = turnClock(15 * 60_000, 3 * 60 * 60_000, () => now);
  const step = (ms: number) => { now += ms; return clock.tick(); };
  assert.equal(step(clock.tickMs), null);
  assert.equal(step(16 * 60_000), null, 'a 16-minute sleep is not 16 quiet minutes');
  // Awake and quiet so far: the first tick and the tick the sleep ended in.
  for (let quiet = 2 * clock.tickMs; quiet < 15 * 60_000 - clock.tickMs; quiet += clock.tickMs) assert.equal(step(clock.tickMs), null);
  assert.equal(step(clock.tickMs), 'idle', 'awake quiet time still stops the turn');
  clock.activity();
  assert.equal(step(4 * 60 * 60_000), null, 'four hours asleep do not use up the three-hour cap');
});
