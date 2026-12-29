import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startContainer, runnerTrigger } from './runtime.js';
import { laneKey } from './docker-identity.js';
import type { ToolBridge } from './tool-bridge.js';
import type { Session } from '../shared/types.js';

const noShell = process.platform === 'win32' && 'the fake docker is a /bin/sh script';
const sessionId = 'session-private-identity';
const turnId = 'turn-private-identity';

async function capture(reviewOnly: boolean, trigger: 'user' | 'schedule' | 'event'): Promise<string[]> {
  const root = await mkdtemp(path.join(tmpdir(), 'runtime-identity-'));
  const savedPath = process.env.PATH;
  try {
    await writeFile(path.join(root, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${root}/args"\nhead -n 1 >/dev/null\nprintf '{"type":"done"}\\n'\n`);
    await chmod(path.join(root, 'docker'), 0o755);
    process.env.PATH = `${root}:${savedPath}`;
    const now = new Date().toISOString();
    const session: Session = { id: sessionId, title: 'private title', provider: 'claude', status: 'running', createdAt: now, updatedAt: now };
    const bridge: ToolBridge = { openRun: () => ({ capability: 'b'.repeat(64), handle: async () => ({}), close() {} }), close() {} };
    const running = startContainer(session, turnId, root, root, { provider: 'claude', prompt: 'hi', reviewOnly },
      { provider: 'claude', token: 'private-token', secrets: [], dispose: async () => {} }, () => {}, { bridge, trigger });
    assert.equal((await running.completion).success, true);
    return (await readFile(path.join(root, 'args'), 'utf8')).trimEnd().split('\n');
  } finally {
    process.env.PATH = savedPath;
    await rm(root, { recursive: true, force: true });
  }
}

test('runner and review containers have private short names and role, trigger, and hashed lane labels', { skip: noShell }, async () => {
  for (const trigger of ['user', 'schedule', 'event'] as const) {
    const args = await capture(false, trigger);
    const name = args[args.indexOf('--name') + 1]!;
    assert.equal(name, `ad-runner-${laneKey(sessionId)}-${laneKey(turnId)}`);
    assert.ok(name.length <= 40);
    assert.ok(!name.includes(sessionId) && !name.includes(turnId));
    assert.ok(args.includes('app=agent-desk'));
    assert.ok(args.includes('mybot.role=runner'));
    assert.ok(args.includes(`mybot.trigger=${trigger}`));
    assert.ok(args.includes(`mybot.lane=${laneKey(sessionId)}`));
    assert.ok(!args.includes(`session=${sessionId}`));
  }

  const review = await capture(true, 'event');
  const name = review[review.indexOf('--name') + 1]!;
  assert.equal(name, `ad-review-${laneKey(sessionId)}-${laneKey(turnId)}`);
  assert.ok(name.length <= 40);
  assert.ok(!name.includes(sessionId) && !name.includes(turnId));
  assert.ok(review.includes('mybot.role=review'));
  assert.ok(review.includes('mybot.trigger=review'));
  assert.ok(review.includes(`mybot.lane=${laneKey(sessionId)}`));
});

test('runner trigger labels distinguish scheduled and event automation from user and mail work', () => {
  assert.equal(runnerTrigger(undefined), 'user');
  assert.equal(runnerTrigger('user'), 'user');
  assert.equal(runnerTrigger('routine', 'manual'), 'user');
  assert.equal(runnerTrigger('routine', 'schedule'), 'schedule');
  assert.equal(runnerTrigger('routine', 'event'), 'event');
  assert.equal(runnerTrigger('routine', 'webhook'), 'event');
  assert.equal(runnerTrigger('mail'), 'event');
});
