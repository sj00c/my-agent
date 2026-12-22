import test from 'node:test';
import assert from 'node:assert/strict';
import { macWindowControls, nextZoom, ZOOM_FACTORS, zoomKey } from '../shared/desktop.js';

test('macOS window controls stay clear of header actions and the compact rail at every zoom', () => {
  for (const zoom of ZOOM_FACTORS) {
    const { position, left, top } = macWindowControls(zoom, false);
    assert.ok(Math.abs(position.y + 8 - 26 * zoom) <= 0.5);
    assert.ok(left * zoom >= position.x + 58 + 11.99);
    assert.ok(top * zoom >= position.y + 16 + 11.99);
    assert.ok(left + 2 * 24 + 4 + 8 <= 239, 'both controls fit in the narrowest sidebar');
    const full = macWindowControls(zoom, true);
    assert.equal(full.left, 0);
    assert.equal(full.top, 0);
  }
});

test('⌘ on macOS and Ctrl on Windows zoom in, out and back, by key position', () => {
  const key = (code: string, mods: { meta?: boolean; control?: boolean; alt?: boolean } = {}, type = 'keyDown') => ({ type, code, meta: false, control: false, alt: false, ...mods });
  assert.equal(zoomKey(key('Equal', { meta: true }), true), 1, '⌘= (and ⌘+ with Shift)');
  assert.equal(zoomKey(key('NumpadAdd', { meta: true }), true), 1);
  assert.equal(zoomKey(key('Minus', { meta: true }), true), -1);
  assert.equal(zoomKey(key('Digit0', { meta: true }), true), 0);
  assert.equal(zoomKey(key('Equal', { control: true }), false), 1, 'Ctrl+= on Windows');
  assert.equal(zoomKey(key('Minus', { control: true }), false), -1);
  assert.equal(zoomKey(key('Equal', { control: true }), true), undefined, 'Ctrl alone does not zoom on macOS');
  assert.equal(zoomKey(key('Equal', { meta: true }), false), undefined, 'the Windows key does not zoom');
  assert.equal(zoomKey(key('Equal', { meta: true, alt: true }), true), undefined);
  assert.equal(zoomKey(key('Equal', { meta: true }, 'keyUp'), true), undefined);
  assert.equal(zoomKey(key('Digit1', { meta: true }), true), undefined, '⌘1…9 stay bot switching');
});

test('zoom moves one step at a time, resets to 100% and stops at the ends', () => {
  assert.equal(nextZoom(1, 1), 1.1);
  assert.equal(nextZoom(1, -1), 0.9);
  assert.equal(nextZoom(1.5, 0), 1);
  assert.equal(nextZoom(2, 1), 2);
  assert.equal(nextZoom(0.5, -1), 0.5);
  assert.equal(nextZoom(1.2, 1), 1.5, 'an off-step value moves from its nearest step');
});
