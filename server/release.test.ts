import test from 'node:test';
import assert from 'node:assert/strict';
import { assertRepository, releaseVersion } from '../scripts/release.js';

test('release is confined to agent-desk dev and refuses a different push target', () => {
  const urls = ['https://github.com/sj00c/my-agent.git', 'git@github.com:sj00c/my-agent.git'];
  assertRepository('dev', urls);
  assert.throws(() => assertRepository('main', urls));
  assert.throws(() => assertRepository('dev', [urls[0], 'git@github.com:sj00c/other.git']));
  assert.throws(() => assertRepository('dev', [urls[0], urls.join('\n')]));
});

test('release increments one version component and refuses unexpected input', () => {
  assert.equal(releaseVersion('0.13.9', 'patch'), '0.13.10');
  assert.equal(releaseVersion('0.13.9', 'minor'), '0.14.0');
  assert.throws(() => releaseVersion('0.13.0-rc', 'patch'));
  assert.throws(() => releaseVersion('0.13.0', 'major'));
});
