import assert from 'node:assert/strict';
import test from 'node:test';
import { updateHeldBack, upstreamUpdate, type DevChannel, type LocalUpdateStatus } from '../shared/preferences.js';

const git = (over: Partial<DevChannel> = {}): DevChannel => ({
  following: true, branch: 'main', head: 'a', remote: 'b', behind: 1, ahead: 0, incoming: [], dirty: false,
  target: { sha: 'b', subject: 'x', date: '' }, ci: 'success', ...over,
});
const status = (over: Partial<LocalUpdateStatus> = {}): LocalUpdateStatus => ({ state: 'available', version: '1', message: '', restartRequired: false, git: git(), ...over });

test('only a CI-passed new upstream commit counts as an update', () => {
  assert.equal(upstreamUpdate(status()), true);
  // The pushed commit is already checked out (committed here, or pulled by hand) but the running build predates it.
  const landed = { behind: 0, remote: 'a', target: { sha: 'a', subject: 'x', date: '' } };
  assert.equal(upstreamUpdate(status({ git: git(landed) })), true);
  // A local build older than the checkout's own edits or unpushed commits is not an upstream update.
  assert.equal(upstreamUpdate(status({ git: git({ ...landed, dirty: true }) })), false);
  assert.equal(upstreamUpdate(status({ git: git({ ...landed, ahead: 1, remote: 'b' }) })), false);
  assert.equal(upstreamUpdate(status({ git: git({ ...landed, ci: 'none' }) })), false);
  assert.equal(upstreamUpdate(status({ git: undefined })), false);
  assert.equal(upstreamUpdate(status({ git: git({ following: false }) })), false);
  assert.equal(upstreamUpdate(status({ git: git({ ci: 'pending' }) })), false);
  assert.equal(upstreamUpdate(status({ git: git({ blocked: 'diverged' }) })), false);
  assert.equal(upstreamUpdate(status({ state: 'current' })), false);
  assert.equal(upstreamUpdate(null), false);
});

test('a new commit this PC cannot take is held back with its reason; CI still running or failed is not', () => {
  assert.equal(updateHeldBack(status()), undefined, 'installable');
  assert.equal(updateHeldBack(status({ git: git({ blocked: '커밋하지 않은 변경' }) })), '커밋하지 않은 변경');
  assert.match(updateHeldBack(status({ git: git({ ci: 'unknown', error: 'GitHub CI: fetch failed (SELF_SIGNED_CERT_IN_CHAIN)' }) })) ?? '', /CI 결과를 확인하지 못해.*인증서.*SELF_SIGNED_CERT_IN_CHAIN/);
  assert.match(updateHeldBack(status({ git: git({ ci: 'unknown', error: 'GitHub CI: GitHub API 404 (check-runs)' }) })) ?? '', /비공개 저장소에 접근하지 못합니다/);
  assert.match(updateHeldBack(status({ git: git({ ci: 'unknown', error: "GitHub CI: 'gh' is not recognized as an internal or external command" }) })) ?? '', /GitHub 로그인이 없습니다/);
  assert.match(updateHeldBack(status({ git: git({ ci: 'unknown', error: 'GitHub CI: fetch failed (ENOTFOUND)' }) })) ?? '', /인터넷 연결/);
  assert.match(updateHeldBack(status({ git: git({ ci: 'unknown', error: 'GitHub CI: something new' }) })) ?? '', /받지 않았습니다\. \(GitHub CI: something new\)$/);
  assert.equal(updateHeldBack(status({ git: git({ ci: 'pending', blocked: 'CI가 아직 돌고 있습니다.' }) })), undefined);
  assert.equal(updateHeldBack(status({ git: git({ ci: 'failure', blocked: 'CI 실패' }) })), undefined);
  assert.equal(updateHeldBack(status({ git: git({ behind: 0, ci: 'unknown' }) })), undefined, 'nothing new');
  assert.equal(updateHeldBack(status({ state: 'building', git: git({ ci: 'unknown' }) })), undefined);
});
