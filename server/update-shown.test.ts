import assert from 'node:assert/strict';
import test from 'node:test';
import { upstreamUpdate, type DevChannel, type LocalUpdateStatus } from '../shared/preferences.js';

const git = (over: Partial<DevChannel> = {}): DevChannel => ({
  following: true, branch: 'main', head: 'a', remote: 'b', behind: 1, ahead: 0, incoming: [], dirty: false,
  target: { sha: 'b', subject: 'x', date: '' }, ci: 'success', ...over,
});
const status = (over: Partial<LocalUpdateStatus> = {}): LocalUpdateStatus => ({ state: 'available', version: '1', message: '', restartRequired: false, git: git(), ...over });

test('only a CI-passed new upstream commit counts as an update', () => {
  assert.equal(upstreamUpdate(status()), true);
  // A local build older than the checkout (own edits, version bump) is not an upstream update.
  assert.equal(upstreamUpdate(status({ git: git({ behind: 0, target: { sha: 'a', subject: 'x', date: '' } }) })), false);
  assert.equal(upstreamUpdate(status({ git: undefined })), false);
  assert.equal(upstreamUpdate(status({ git: git({ following: false }) })), false);
  assert.equal(upstreamUpdate(status({ git: git({ ci: 'pending' }) })), false);
  assert.equal(upstreamUpdate(status({ git: git({ blocked: 'diverged' }) })), false);
  assert.equal(upstreamUpdate(status({ state: 'current' })), false);
  assert.equal(upstreamUpdate(null), false);
});
