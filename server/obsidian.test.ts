import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { obsidianConfigDir, obsidianVaults } from './obsidian.js';
import { classifyConnectorTool, presetAllows, templateToolAccess } from '../shared/connectors.js';

test('obsidian settings live in the per-platform app data folder', () => {
  // The folder is built with the host's path module, so the expected values are too (backslashes when this runs on Windows).
  assert.equal(obsidianConfigDir('darwin', {}, '/Users/kim'), path.join('/Users/kim', 'Library', 'Application Support', 'obsidian'));
  assert.equal(obsidianConfigDir('win32', { APPDATA: 'C:\\Users\\kim\\AppData\\Roaming' }, 'C:\\Users\\kim'), path.join('C:\\Users\\kim\\AppData\\Roaming', 'obsidian'));
  assert.equal(obsidianConfigDir('linux', {}, '/home/kim'), path.join('/home/kim', '.config', 'obsidian'));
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

test('under the obsidian template, write covers notes, tags and properties; deleting, moving and renaming stay off until full', () => {
  const tools = ['search_notes', 'read_note', 'wiki_link', 'get_frontmatter', 'list_all_tags', 'write_note', 'patch_note', 'manage_tags', 'update_frontmatter', 'move_note', 'move_file', 'delete_note'];
  const tier = (name: string) => templateToolAccess('obsidian', name) ?? classifyConnectorTool({ name });
  assert.deepEqual(tools.filter(name => presetAllows('read', tier(name))), ['search_notes', 'read_note', 'wiki_link', 'get_frontmatter', 'list_all_tags']);
  assert.deepEqual(tools.filter(name => presetAllows('write', tier(name))), tools.slice(0, 9));
  assert.equal(templateToolAccess('kordoc', 'wiki_link'), undefined, 'overrides belong to their template');
});
