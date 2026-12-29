import assert from 'node:assert/strict';
import test from 'node:test';
import { laneKey } from './docker-identity.js';
import { shellContainerArgs, shellContainerName } from './tool-bridge.js';

test('workspace shell containers use short private names and the tool role, trigger, and hashed lane labels', () => {
  const sessionId = 'session-private-identity';
  const name = shellContainerName(sessionId);
  assert.match(name, /^ad-tool-[a-f0-9]{12}-[a-f0-9]{12}$/);
  assert.ok(name.length <= 40);
  assert.ok(!name.includes(sessionId));

  const args = shellContainerArgs('/workspace', name, 'true', 501, 20, [], sessionId, 'image:tag');
  assert.ok(args.includes('app=my-bot-tool'));
  assert.ok(args.includes('mybot.role=tool'));
  assert.ok(args.includes('mybot.trigger=tool'));
  assert.ok(args.includes(`mybot.lane=${laneKey(sessionId)}`));
  assert.ok(!args.includes(`session=${sessionId}`));
  assert.ok(args.includes('image:tag'));
});
