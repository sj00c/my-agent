import assert from 'node:assert/strict';
import test from 'node:test';
import { DATA_MIGRATION_LOG_PREFIX, DATA_MOVED_LOG, DATA_MOVING_LOG, STARTUP_MIGRATION_MAX_MS, STARTUP_QUIET_MS, dataMoving, startupTrack, startupWait, type StartupStatus, type StartupTrack } from '../shared/startup-wait.js';

const migrating = (done: number): StartupStatus => ({ phase: 'migrating', progress: { stage: 'legacy', done, total: 100 } });

test('nothing answering expires after the quiet window', () => {
  const track = startupTrack(0);
  assert.equal(startupWait(undefined, STARTUP_QUIET_MS, track).expired, false);
  assert.equal(startupWait(undefined, STARTUP_QUIET_MS + 1, track).expired, true);
});

test('moving progress extends the wait; a stalled counter does not', () => {
  let track: StartupTrack = startupTrack(0);
  let now = 0;
  for (let done = 1; done <= 20; done++) {
    now += 30_000;
    const result = startupWait(migrating(done), now, track);
    assert.equal(result.expired, false, `done ${done} at ${now}`);
    track = result.track;
  }
  // 10 minutes in progress, still moving: the hard cap ends it.
  assert.equal(startupWait(migrating(21), STARTUP_MIGRATION_MAX_MS + 1, track).expired, true);
});

test('a counter that stops moving is stalled well before the hard cap', () => {
  const track = startupWait(migrating(7), 120_000, startupTrack(0)).track;
  assert.equal(startupWait(migrating(7), 120_000 + STARTUP_QUIET_MS, track).expired, false);
  assert.equal(startupWait(migrating(7), 120_000 + STARTUP_QUIET_MS + 1, track).expired, true);
});

test('an unanswered poll keeps the migrating state, and a stage change counts as progress', () => {
  let track = startupWait(migrating(5), 100_000, startupTrack(0)).track;
  assert.equal(track.migrating, true);
  track = startupWait(undefined, 140_000, track).track;
  assert.equal(track.migrating, true, 'a busy server may miss one poll');
  assert.equal(startupWait(undefined, 100_000 + STARTUP_QUIET_MS + 1, track).expired, true);
  const staged = startupWait({ phase: 'migrating', progress: { stage: 'cabinet', done: 5, total: 5 } }, 150_000, track);
  assert.equal(staged.expired, false);
  assert.equal(staged.track.lastProgressAt, 150_000);
});

test('a ready status returns to the quiet window', () => {
  const track = startupWait(migrating(1), 10_000, startupTrack(0)).track;
  const result = startupWait({ phase: 'ready' }, STARTUP_QUIET_MS + 1, track);
  assert.equal(result.track.migrating, false);
  assert.equal(result.expired, true);
});

test('a data-folder move never expires the wait, even with nothing answering', () => {
  const track = startupTrack(0);
  assert.equal(startupWait(undefined, STARTUP_MIGRATION_MAX_MS * 3, track, { dataMoving: true }).expired, false);
  assert.equal(startupWait(undefined, STARTUP_MIGRATION_MAX_MS * 3, track, { dataMoving: false }).expired, true);
});

test('the server output says a data move is under way only between its opening and closing lines', () => {
  const moving = `${DATA_MIGRATION_LOG_PREFIX}${DATA_MOVING_LOG}/old -> /new\n`;
  assert.equal(dataMoving(''), false);
  assert.equal(dataMoving(moving), true);
  assert.equal(dataMoving(`${moving}${DATA_MIGRATION_LOG_PREFIX}${DATA_MOVED_LOG}/old.bak\n`), false);
  assert.equal(dataMoving(`${DATA_MOVING_LOG}/old -> /new`), false, 'a line without the migration prefix is not the server migration');
});
