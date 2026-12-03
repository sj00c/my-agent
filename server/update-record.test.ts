import assert from 'node:assert/strict';
import test from 'node:test';
import { stampBuild, updateNotInstalled } from '../desktop/update-record.js';

test('a start that still runs the build an update restart meant to replace reports the update as not installed', () => {
  const record = JSON.stringify({ from: 'old', to: 'new' });
  assert.equal(updateNotInstalled(record, 'old'), true);
  assert.equal(updateNotInstalled(record, 'new'), false, 'installed');
  assert.equal(updateNotInstalled(record, 'other'), false, 'rebuilt by hand since');
  assert.equal(updateNotInstalled(record, undefined), false, 'no stamp to compare');
  assert.equal(updateNotInstalled(JSON.stringify({ from: 'same', to: 'same' }), 'same'), false);
  assert.equal(updateNotInstalled('', 'old'), false);
  assert.equal(updateNotInstalled('{"from":1}', 'old'), false);
});

test('the build fingerprint comes from the build stamp', () => {
  assert.equal(stampBuild('{"source":"s","build":"b","lock":"l"}'), 'b');
  assert.equal(stampBuild('{"source":"s"}'), undefined);
  assert.equal(stampBuild('not json'), undefined);
});
