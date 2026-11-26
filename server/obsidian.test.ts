import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { obsidianConfigDir, obsidianVaults } from './obsidian.js';

test('obsidian settings live in the per-platform app data folder', () => {
  assert.equal(obsidianConfigDir('darwin', {}, '/Users/kim'), '/Users/kim/Library/Application Support/obsidian');
  assert.equal(obsidianConfigDir('win32', { APPDATA: 'C:\\Users\\kim\\AppData\\Roaming' }, 'C:\\Users\\kim'), path.join('C:\\Users\\kim\\AppData\\Roaming', 'obsidian'));
  assert.equal(obsidianConfigDir('linux', {}, '/home/kim'), '/home/kim/.config/obsidian');
});

test('known vaults are existing absolute folders, last opened first; a missing or broken obsidian.json lists none', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'obsidian-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(obsidianVaults(root), []);
  writeFileSync(path.join(root, 'obsidian.json'), '{broken');
  assert.deepEqual(obsidianVaults(root), []);
  const work = path.join(root, 'work'), notes = path.join(root, 'notes');
  mkdirSync(work); mkdirSync(notes);
  writeFileSync(path.join(root, 'obsidian.json'), JSON.stringify({ vaults: {
    a: { path: notes, ts: 1 }, b: { path: work, ts: 5 }, c: { path: path.join(root, 'gone'), ts: 9 }, d: { path: 'relative/vault', ts: 9 }, e: { ts: 3 },
  } }));
  assert.deepEqual(obsidianVaults(root), [{ path: work, name: 'work' }, { path: notes, name: 'notes' }]);
});
