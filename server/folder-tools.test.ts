import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from './store.js';
import { installFolderTools } from './folder-tools.js';
import { classifyTool } from './tool-groups.js';
import { hostSettings, normalizeWorkFolders, saveHostSettings } from './host-policy.js';
import { FeatureError, type FeatureContext } from './feature-context.js';

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'my-bot-folder-test-')));
  // The app's own folders live inside the connected parent, so the app-folder refusal is what is under test.
  const parent = path.join(base, 'parent'); await mkdir(parent);
  const store = new Store(path.join(parent, 'data'), { cabinetRoot: path.join(parent, 'cabinet') });
  await mkdir(path.join(parent, 'cabinet'), { recursive: true });
  const outside = path.join(base, 'outside'); await mkdir(outside);
  const context: FeatureContext = {
    app: {} as FeatureContext['app'], store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('Synthetic fixture does not run models.'); },
    async approve() { return false; }, async review(input) { return { status: 'denied', input: input.input }; },
  };
  const service = installFolderTools(context);
  const sessionId = store.create('claude').session.id;
  // One hook: stores hold open files, which Windows cannot delete.
  t.after(async () => { await service.close(); store.close(); await rm(base, { recursive: true, force: true }); });
  const scope = { sessionId, turnId: 'turn', signal: new AbortController().signal };
  const tool = (name: string) => context.tools.get(name)!;
  const text = async (name: string, input: Record<string, unknown>) => { const [first] = (await tool(name).execute(input, scope)).content; assert.equal(first?.type, 'text'); return first.type === 'text' ? first.text : ''; };
  const refused = (name: string, input: Record<string, unknown>) => assert.rejects(() => tool(name).execute(input, scope));
  const connect = (folders: string[], mode: 'ask' | 'sandbox' | 'full' = 'sandbox') => saveHostSettings(store.db, sessionId, { mode, folders });
  const project = path.join(parent, 'project'); await mkdir(project);
  return { base, parent, outside, project, store, context, sessionId, scope, tool, text, refused, connect };
}
const trySymlink = async (target: string, file: string, t: TestContext): Promise<boolean> => {
  try { await symlink(target, file); return true; } catch { t.skip('cannot create symlinks here'); return false; }
};

test('the folder tools exist only for a bot with a connected folder, and are in the host group', async t => {
  const f = await fixture(t);
  for (const name of ['folder_list', 'folder_read', 'folder_write']) {
    assert.equal(classifyTool(name), 'host', name);
    assert.equal(f.tool(name).available!(f.sessionId), false, name);
  }
  f.connect([f.project]);
  for (const name of ['folder_list', 'folder_read', 'folder_write']) assert.equal(f.tool(name).available!(f.sessionId), true, name);
  assert.equal(f.tool('folder_list').risk, 'read'); assert.equal(f.tool('folder_read').risk, 'read'); assert.equal(f.tool('folder_write').risk, 'host');
});

test('list, read and write inside a connected folder', async t => {
  const f = await fixture(t);
  f.connect([f.project]);
  assert.deepEqual(JSON.parse(await f.text('folder_list', {})), { connectedFolders: [{ path: f.project, exists: true }] });
  await mkdir(path.join(f.project, 'sub')); await writeFile(path.join(f.project, 'b.txt'), '안녕 hello'); await writeFile(path.join(f.project, 'a.txt'), 'a');
  const listed = JSON.parse(await f.text('folder_list', { path: f.project })) as { entries: { name: string; type: string; size?: number }[] };
  assert.deepEqual(listed.entries.map(entry => [entry.name, entry.type]), [['a.txt', 'file'], ['b.txt', 'file'], ['sub', 'dir']]);
  assert.equal(listed.entries[1]!.size, Buffer.byteLength('안녕 hello'));
  assert.deepEqual(JSON.parse(await f.text('folder_read', { path: path.join(f.project, 'b.txt') })), { path: path.join(f.project, 'b.txt'), size: 12, offset: 0, nextOffset: 12, hasMore: false, content: '안녕 hello' });

  // Chunks never split a character and chain through nextOffset.
  let offset = 0, joined = '';
  for (let i = 0; i < 20; i++) {
    const chunk = JSON.parse(await f.text('folder_read', { path: path.join(f.project, 'b.txt'), offset, maxBytes: 4 })) as { nextOffset: number; hasMore: boolean; content: string };
    assert.ok(chunk.nextOffset > offset); joined += chunk.content; offset = chunk.nextOffset;
    if (!chunk.hasMore) break;
  }
  assert.equal(joined, '안녕 hello');

  assert.match(await f.text('folder_write', { path: path.join(f.project, 'deep', 'er', 'new.md'), content: '# hi' }), /^Created .*new\.md \(4 bytes\)\.$/);
  assert.equal(await readFile(path.join(f.project, 'deep', 'er', 'new.md'), 'utf8'), '# hi');
  assert.match(await f.text('folder_write', { path: path.join(f.project, 'deep', 'er', 'new.md'), content: 'second' }), /^Replaced /);
  assert.equal(await readFile(path.join(f.project, 'deep', 'er', 'new.md'), 'utf8'), 'second');
  assert.deepEqual(await readdir(path.join(f.project, 'deep', 'er')), ['new.md'], 'no temporary file is left');
});

test('a binary file is not read as text', async t => {
  const f = await fixture(t);
  f.connect([f.project]);
  await writeFile(path.join(f.project, 'data.bin'), Buffer.from([1, 2, 0, 3]));
  await assert.rejects(() => f.tool('folder_read').execute({ path: path.join(f.project, 'data.bin') }, f.scope), /host_transfer/);
});

test('paths outside the connected folders, escapes, the app folders and secret files are refused', async t => {
  const f = await fixture(t);
  f.connect([f.project]);
  await writeFile(path.join(f.outside, 'o.txt'), 'outside');
  await writeFile(path.join(f.project, '.env'), 'KEY=1'); await writeFile(path.join(f.project, 'id_ed25519'), 'key'); await writeFile(path.join(f.project, 'cert.pem'), 'pem');
  await mkdir(path.join(f.project, '.git')); await writeFile(path.join(f.project, '.git', 'config'), '[core]');
  for (const name of ['folder_read', 'folder_write']) {
    for (const target of [path.join(f.outside, 'o.txt'), path.join(f.project, '..', 'outside', 'o.txt'), 'relative.txt', f.project, path.join(f.parent, 'data', 'x.txt'), path.join(f.parent, 'cabinet', 'x.txt'), path.join(f.project, '.env'), path.join(f.project, 'id_ed25519'), path.join(f.project, 'cert.pem')]) {
      await assert.rejects(() => f.tool(name).execute(name === 'folder_write' ? { path: target, content: 'x' } : { path: target }, f.scope), FeatureError, `${name} ${target}`);
    }
  }
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(f.project, '.git', 'config'), content: 'x' }, f.scope), /\.git/);
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(f.project, 'new', '.git', 'hooks', 'pre-commit'), content: 'x' }, f.scope), /\.git/);
  assert.equal(await readFile(path.join(f.project, '.git', 'config'), 'utf8'), '[core]');
  assert.equal((await readdir(f.project)).includes('new'), false, 'a refused write creates no folders');
  assert.equal(await readFile(path.join(f.project, '.env'), 'utf8'), 'KEY=1');
  await assert.rejects(() => f.tool('folder_list').execute({ path: f.outside }, f.scope), /연결된 폴더/);
  // The message names the connected folders and where to change them.
  await assert.rejects(() => f.tool('folder_read').execute({ path: path.join(f.outside, 'o.txt') }, f.scope), new RegExp(`${f.project.replaceAll('\\', '\\\\')}[\\s\\S]*봇 설정 › 지식 › 참고 자료 › 연결된 폴더`));
});

test('app folders are refused even when a connected folder contains them', async t => {
  const f = await fixture(t);
  f.connect([f.parent]);
  await writeFile(path.join(f.parent, 'cabinet', 'x.txt'), 'doc');
  await assert.rejects(() => f.tool('folder_read').execute({ path: path.join(f.parent, 'cabinet', 'x.txt') }, f.scope), /서류함/);
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(f.parent, 'data', 'x.txt'), content: 'x' }, f.scope), /서류함/);
  await assert.rejects(() => f.tool('folder_list').execute({ path: path.join(f.parent, 'data') }, f.scope), /서류함/);
  assert.match(await f.text('folder_write', { path: path.join(f.project, 'ok.txt'), content: 'x' }), /^Created /);
});

test('symlinks cannot lead out of a connected folder or be written through', async t => {
  const f = await fixture(t);
  f.connect([f.project]);
  await writeFile(path.join(f.outside, 'o.txt'), 'outside');
  if (!await trySymlink(f.outside, path.join(f.project, 'escape'), t)) return;
  await symlink(path.join(f.outside, 'o.txt'), path.join(f.project, 'file-link'));
  await mkdir(path.join(f.project, 'real')); await writeFile(path.join(f.project, 'real', 'r.txt'), 'real');
  await symlink(path.join(f.project, 'real', 'r.txt'), path.join(f.project, 'inside-link'));
  await assert.rejects(() => f.tool('folder_read').execute({ path: path.join(f.project, 'escape', 'o.txt') }, f.scope), /연결된 폴더 밖/);
  await assert.rejects(() => f.tool('folder_read').execute({ path: path.join(f.project, 'file-link') }, f.scope), /연결된 폴더 밖/);
  await assert.rejects(() => f.tool('folder_list').execute({ path: path.join(f.project, 'escape') }, f.scope), /연결된 폴더 밖/);
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(f.project, 'escape', 'new.txt'), content: 'x' }, f.scope), /연결된 폴더 밖/);
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(f.project, 'escape', 'deep', 'new.txt'), content: 'x' }, f.scope), /연결된 폴더 밖/);
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(f.project, 'file-link'), content: 'x' }, f.scope), /바로가기/);
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(f.project, 'inside-link'), content: 'x' }, f.scope), /바로가기/);
  assert.equal(await readFile(path.join(f.outside, 'o.txt'), 'utf8'), 'outside');
  assert.equal(await readFile(path.join(f.project, 'real', 'r.txt'), 'utf8'), 'real');
  assert.equal((await readdir(f.outside)).length, 1);
  // A symlink inside the folder that stays inside is readable.
  assert.equal(JSON.parse(await f.text('folder_read', { path: path.join(f.project, 'inside-link') })).content, 'real');
});

test('a file with several names, and a folder, cannot be overwritten', async t => {
  const f = await fixture(t);
  f.connect([f.project]);
  await writeFile(path.join(f.project, 'one.txt'), 'one');
  try { await link(path.join(f.project, 'one.txt'), path.join(f.project, 'two.txt')); } catch { t.skip('cannot create hard links here'); return; }
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(f.project, 'two.txt'), content: 'x' }, f.scope), /일반 파일만/);
  await mkdir(path.join(f.project, 'dir'));
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(f.project, 'dir'), content: 'x' }, f.scope), /일반 파일만/);
  assert.equal((await lstat(path.join(f.project, 'dir'))).isDirectory(), true);
});

test('folder_write takes exactly one of content or workspacePath and copies workspace files byte for byte', async t => {
  const f = await fixture(t);
  f.connect([f.project]);
  const target = path.join(f.project, 'copy.bin');
  await assert.rejects(() => f.tool('folder_write').execute({ path: target }, f.scope), /exactly one/);
  await assert.rejects(() => f.tool('folder_write').execute({ path: target, content: 'x', workspacePath: 'a.bin' }, f.scope), /exactly one/);
  await assert.rejects(() => f.tool('folder_write').execute({ path: target, content: 'x'.repeat(60_001) }, f.scope), /60000/);
  await assert.rejects(() => f.tool('folder_write').execute({ path: target, workspacePath: '../a.bin' }, f.scope), /workspace/);
  await assert.rejects(() => f.tool('folder_write').execute({ path: target, workspacePath: 'missing.bin' }, f.scope), /not found/);
  const bytes = Buffer.from([0, 1, 2, 255, 254, 0, 10]);
  const workspace = f.store.workspace(f.sessionId);
  await writeFile(path.join(workspace, 'a.bin'), bytes);
  assert.match(await f.text('folder_write', { path: target, workspacePath: 'a.bin' }), /^Created /);
  assert.deepEqual(await readFile(target), bytes);
  // A Korean document leaves the workspace only as a registered original or deliverable.
  await writeFile(path.join(workspace, 'draft.hwpx'), 'not registered');
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(f.project, 'draft.hwpx'), workspacePath: 'draft.hwpx' }, f.scope));
  assert.equal((await readdir(f.project)).includes('draft.hwpx'), false);
});

test('prepare resolves the path and lets sandbox and full mode run without asking, ask mode asks', async t => {
  const f = await fixture(t);
  const target = path.join(f.project, 'x', 'note.txt');
  const prepare = async (input: Record<string, unknown>) => await f.tool('folder_write').prepare!(input, f.scope);
  for (const mode of ['sandbox', 'full'] as const) {
    f.connect([f.project], mode);
    const created = await prepare({ path: target, content: 'a' });
    assert.equal(created.hostAutonomous, 'sandbox'); assert.equal(created.requireHuman, undefined);
    assert.deepEqual(created.input, { path: target, effect: 'create', content: 'a' });
  }
  f.connect([f.project], 'ask');
  const asked = await prepare({ path: target, content: 'a' });
  assert.equal(asked.hostAutonomous, undefined); assert.equal(asked.requireHuman, true);
  f.connect([f.project], 'sandbox');
  await f.text('folder_write', { path: target, content: 'a' });
  assert.equal((await prepare({ path: target, content: 'b' })).input.effect, 'replace');
  assert.deepEqual((await prepare({ path: path.join(f.project, '..', 'project', 'x', 'note.txt'), content: 'b' })).input.path, target, 'the card shows the resolved path');
  await assert.rejects(() => prepare({ path: path.join(f.outside, 'a.txt'), content: 'a' }), /연결된 폴더 밖/);
  await assert.rejects(() => prepare({ path: path.join(f.project, '.env'), content: 'a' }), /비밀 파일/);
});

test('a connected folder that was moved away is skipped, and ~ expands with either separator', async t => {
  const f = await fixture(t);
  const gone = path.join(f.base, 'gone'); await mkdir(gone);
  f.connect([gone, f.project]);
  await rm(gone, { recursive: true });
  assert.deepEqual(JSON.parse(await f.text('folder_list', {})).connectedFolders, [{ path: gone, exists: false }, { path: f.project, exists: true }]);
  await assert.rejects(() => f.tool('folder_read').execute({ path: path.join(gone, 'x.txt') }, f.scope), /연결된 폴더/);
  assert.match(await f.text('folder_write', { path: path.join(f.project, 'ok.txt'), content: 'x' }), /^Created /);
  f.connect([gone]);
  await assert.rejects(() => f.tool('folder_write').execute({ path: path.join(gone, 'x.txt'), content: 'x' }, f.scope), /봇 설정 › 지식 › 참고 자료 › 연결된 폴더/);
  await assert.rejects(() => normalizeWorkFolders(['~\\no-such-folder-xyz'], []), /폴더를 찾을 수 없습니다: ~\\no-such-folder-xyz/);
  await assert.rejects(() => normalizeWorkFolders(['~/no-such-folder-xyz'], []), /폴더를 찾을 수 없습니다/);
  assert.deepEqual(hostSettings(f.store.db, f.sessionId).folders, [gone]);
});
