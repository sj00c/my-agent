import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type ToolContext } from './feature-context.js';
import { createToolBridge, shellContainerArgs, shellReadOnlyBindLimit, shellReadOnlyBinds } from './tool-bridge.js';
import { installHostTools } from './host-tools.js';
import { isReadOnlyInput, isReadOnlyInputRelative } from './workspace-files.js';
import { taskRegistry } from './tasks.js';
import { zipSync } from 'fflate';
import { spawnSync } from 'node:child_process';
import { DEFAULT_PYTHONS, pythonEnv } from './hwp-report.js';
import { findPillowPython } from './image-preview.js';

async function fixture(t: TestContext) {
  const reviewed: Record<string, unknown>[] = [];
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-guards-'));
  const store = new Store(path.join(root, 'data'), { cabinetRoot: path.join(root, 'cabinet') });
  const context: FeatureContext = {
    app: express(), store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit() { throw new Error('Synthetic fixture does not run models.'); }, async approve() { return true; },
    async review(request) { reviewed.push(request.input); return { status: 'allowed', input: request.input }; },
  };
  const bot = store.create('claude', undefined, 'Synthetic guard test').session;
  const bridge = createToolBridge(context);
  const host = installHostTools(context);
  t.after(async () => { await bridge.close(); await host.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const scope: ToolContext = { sessionId: bot.id, turnId: 'guard-turn', signal: new AbortController().signal };
  const run = (name: string, input: Record<string, unknown>) => context.tools.get(name)!.execute(input, scope);
  return { root, store, bot, bridge, context, reviewed, workspace: await realpath(store.workspace(bot.id)), run };
}
const forbidden = (error: unknown) => error instanceof FeatureError && error.status === 403;

test('the read-only received folder in/ is recognized by resolved and by relative path', () => {
  assert.equal(isReadOnlyInput('/w', '/w/in'), true);
  assert.equal(isReadOnlyInput('/w', '/w/in/11-09 요청/a.hwp'), true);
  assert.equal(isReadOnlyInput('/w', '/w/inbox/a'), false);
  assert.equal(isReadOnlyInput('/w', '/w/out/in'), false, 'only the top-level in/ is read-only');
  assert.equal(isReadOnlyInput('/w', '/other/in'), false);
  for (const relative of ['in', 'in/a.txt', './in/x', 'in\\x', '/workspace/in/a.pdf']) assert.equal(isReadOnlyInputRelative(relative), true, relative);
  for (const relative of ['out/in', 'inbox', 'forms/a.txt', 'reports/r.md', 'notes.md', '/workspace/inbox']) assert.equal(isReadOnlyInputRelative(relative), false, relative);
});

test('deliver files a workspace file as a deliverable, and refuses Korean documents however they are named or packed', async t => {
  const f = await fixture(t);
  const registry = taskRegistry(f.store);
  const hwp = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(504), Buffer.from('HWP Document File')]);
  await mkdir(path.join(f.workspace, 'out'));
  await writeFile(path.join(f.workspace, 'out', 'memo.txt'), 'notes');
  await writeFile(path.join(f.workspace, 'out', 'report.pdf'), '%PDF-1.4 synthetic');
  await writeFile(path.join(f.workspace, 'made.hwp'), hwp);
  await writeFile(path.join(f.workspace, 'renamed.dat'), hwp);
  await writeFile(path.join(f.workspace, 'bundle.zip'), zipSync({ 'a.hwp': hwp }));
  const text = (result: Awaited<ReturnType<typeof f.run>>) => (result.content[0] as { text: string }).text;

  for (const [input, name] of [[{ path: 'out/memo.txt' }, 'memo.txt'], [{ path: '/workspace/out/report.pdf', name: '결과 보고서.pdf' }, '결과 보고서.pdf']] as const) {
    const filed = JSON.parse(text(await f.run('deliver', input))) as { ref: string; name: string; folder: string; path: string; instruction: string };
    assert.equal(filed.name, name);
    assert.match(filed.folder, /^output[\\/]\d{4}-\d{2}-\d{2}$/, 'a chat result goes to output/<date> of the cabinet');
    const entry = registry.file(filed.ref.slice('deliverable:'.length))!;
    assert.equal(filed.path, registry.absolute(entry.path!), 'the result carries the absolute path');
    assert.ok(path.isAbsolute(filed.path) && filed.path.endsWith(name));
    assert.ok(filed.instruction.includes(`[${name}](${filed.ref})`), 'the bot is told to show the link and the path');
    assert.deepEqual([entry.role, entry.tool, entry.source], ['deliverable', 'deliver', 'deliver']);
    assert.equal((await registry.resolveOutgoing(f.bot.id, filed.ref, 1_000_000)).filename, name, 'the ref is sendable');
  }
  for (const target of ['made.hwp', 'renamed.dat', 'bundle.zip']) {
    await assert.rejects(f.run('deliver', { path: target }), (error: unknown) => forbidden(error) && /office_fill·hwp_report·kordoc patch_document/.test((error as Error).message), target);
  }
  await assert.rejects(f.run('deliver', { path: 'out/memo.txt', name: 'renamed.hwpx' }), forbidden, 'a Korean extension is refused for the filed name too');
  await assert.rejects(f.run('deliver', { path: '../outside.txt' }), (error: unknown) => error instanceof FeatureError && error.status === 400);
  assert.equal(registry.listTasks().flatMap(task => registry.detail(task.id)!.files).filter(file => file.role === 'deliverable').length, 2, 'refused files are never filed');
});

test('files leaving the workspace are resolved before approval: deliverable refs and registered files pass, unregistered Korean documents are refused', async t => {
  const f = await fixture(t);
  const registry = taskRegistry(f.store);
  const hwp = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(504), Buffer.from('HWP Document File')]);
  f.context.tools.set('send_probe', { name: 'send_probe', description: 'probe', risk: 'write', sends: ['attachments'], inputSchema: { type: 'object' }, async execute() { return { content: [{ type: 'text', text: 'sent' }] }; } });
  await writeFile(path.join(f.workspace, 'made.hwp'), hwp);
  await writeFile(path.join(f.workspace, 'plain.txt'), 'x');
  const made = await registry.saveDeliverable(f.bot.id, { turnId: 'guard-turn', name: '결과.hwp', bytes: Buffer.concat([hwp, Buffer.from('filled')]), tool: 'office_fill', source: 'office_fill' });
  const run = f.bridge.openRun(f.bot.id, 'guard-turn', new AbortController().signal);
  t.after(() => run.close());
  let id = 0;
  const send = async (attachments: string[]) => {
    const result = await run.handle({ type: 'bridge-request', id: `s${id++}`, capability: run.capability, method: 'call', tool: 'send_probe', input: { attachments } }) as { content: { text: string }[]; isError?: boolean };
    return { text: result.content.map(block => block.text).join(' '), isError: result.isError === true };
  };
  assert.equal((await send([`deliverable:${made.id}`, 'plain.txt', '/workspace/plain.txt'])).text, 'sent');
  const shown = f.reviewed.at(-1)!.attachmentSources as { name: string; source: string }[];
  assert.deepEqual(shown.map(entry => entry.name), ['결과.hwp', 'plain.txt', 'plain.txt'], 'the card names each file, a ref by its file name');
  assert.deepEqual(shown.slice(1).map(entry => entry.source), ['일반 파일', '일반 파일']);
  assert.ok(shown[0]!.source.includes('office_fill'), shown[0]!.source);
  const refused = await send(['made.hwp']);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /한글 문서는/);
  const foreign = await send(['deliverable:00000000-0000-0000-0000-000000000000']);
  assert.equal(foreign.isError, true);
  assert.match(foreign.text, /결과물이 아닙니다/);
});

test('workspace_write refuses in/ and Korean documents, and still writes elsewhere', async t => {
  const f = await fixture(t);
  for (const target of ['in/a.txt', '/workspace/in/r.md', 'x.hwp', 'out/y.HWPX']) await assert.rejects(f.run('workspace_write', { path: target, content: 'no' }), forbidden, target);
  await mkdir(path.join(f.workspace, 'in'));
  await symlink('in', path.join(f.workspace, 'alias'));
  await assert.rejects(f.run('workspace_write', { path: 'alias/r.md', content: 'no' }), forbidden, 'a symlink into in/ is refused too');
  for (const target of ['out/notes.md', 'forms/notes.md', 'reports/r.md']) {
    await f.run('workspace_write', { path: target, content: 'yes' });
    assert.equal(await readFile(path.join(f.workspace, target), 'utf8'), 'yes', 'forms/ and reports/ are ordinary folders now');
  }
});

test('host_transfer never copies into in/ but still copies out of it', async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'a.pdf'), 'pdf');
  for (const workspacePath of ['in/a.pdf', './in/b.pdf', 'in\\c.pdf']) {
    await assert.rejects(f.run('host_transfer', { direction: 'to-workspace', hostPath: path.join(outside, 'a.pdf'), workspacePath }), forbidden, workspacePath);
  }
  await mkdir(path.join(f.workspace, 'in'));
  await symlink('in', path.join(f.workspace, 'alias'));
  await assert.rejects(f.run('host_transfer', { direction: 'to-workspace', hostPath: path.join(outside, 'a.pdf'), workspacePath: 'alias/a.pdf' }), forbidden, 'resolved through a symlink');
  await writeFile(path.join(f.workspace, 'in', 'done.pdf'), 'final');
  await f.run('host_transfer', { direction: 'from-workspace', hostPath: path.join(outside, 'done.pdf'), workspacePath: 'in/done.pdf' });
  assert.equal(await readFile(path.join(outside, 'done.pdf'), 'utf8'), 'final');
  await mkdir(path.join(f.workspace, 'reports'));
  await f.run('host_transfer', { direction: 'to-workspace', hostPath: path.join(outside, 'a.pdf'), workspacePath: 'reports/a.pdf' });
  assert.equal(await readFile(path.join(f.workspace, 'reports', 'a.pdf'), 'utf8'), 'pdf');
});

test('host tools never write into or read from the 서류함 or the data folder', async t => {
  const f = await fixture(t);
  const cabinetFolder = path.join(f.store.cabinetRoot, '2026-11', '11-09 요청', '결과물');
  await mkdir(cabinetFolder, { recursive: true });
  await writeFile(path.join(cabinetFolder, 'final.pdf'), 'filed');
  await writeFile(path.join(f.workspace, 'out.pdf'), 'mine');
  await assert.rejects(f.run('host_transfer', { direction: 'from-workspace', hostPath: path.join(cabinetFolder, 'sneak.pdf'), workspacePath: 'out.pdf' }), forbidden, 'no writes into the cabinet');
  await assert.rejects(f.run('host_transfer', { direction: 'from-workspace', hostPath: path.join(f.store.root, 'evil.pdf'), workspacePath: 'out.pdf' }), forbidden, 'no writes into the data folder');
  await assert.rejects(f.run('host_transfer', { direction: 'to-workspace', hostPath: path.join(cabinetFolder, 'final.pdf'), workspacePath: 'copy.pdf' }), (error: unknown) => forbidden(error) && /deliverable:<id>/.test((error as Error).message), 'cabinet files are used through refs');
  await symlink(cabinetFolder, path.join(f.root, 'cab-link'));
  await assert.rejects(f.run('host_transfer', { direction: 'to-workspace', hostPath: path.join(f.root, 'cab-link', 'final.pdf'), workspacePath: 'copy.pdf' }), forbidden, 'resolved through a symlink');
  if (process.platform !== 'win32') { // host_command is macOS/Linux only by design; on Windows it refuses every call before checking the folder.
    await assert.rejects(f.run('host_command', { command: 'ls', cwd: cabinetFolder }), forbidden, 'no host command runs inside the cabinet');
    await assert.rejects(f.run('host_command', { command: 'ls', cwd: f.workspace }), forbidden, 'or inside the data folder');
  }
});

test('the shell sandbox mounts in/ and every Korean document read-only', async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.workspace, 'mail', 'deep'), { recursive: true });
  await writeFile(path.join(f.workspace, 'mail', '서식 a,b.hwp'), 'form');
  await writeFile(path.join(f.workspace, 'mail', 'deep', 'x.HWPX'), 'form');
  await writeFile(path.join(f.workspace, 'mail', 'notes.md'), 'n');
  await symlink('/etc/hosts', path.join(f.workspace, 'link.hwp'));
  const binds = await shellReadOnlyBinds(f.workspace);
  assert.deepEqual(binds.slice(0, 1), ['in'], 'a missing in/ is created and protected');
  assert.deepEqual(binds.slice(1).sort(), [path.join('mail', 'deep', 'x.HWPX'), path.join('mail', '서식 a,b.hwp')].sort(), 'symlinks and other files are not mounted');

  const args = shellContainerArgs(f.workspace, 'n', 'ls', 501, 20, binds, 'session-1', 'image:tag');
  const mounts = args.flatMap((value, index) => args[index - 1] === '--mount' ? [value] : []);
  assert.equal(mounts[0], `type=bind,src=${f.workspace},dst=/workspace`, 'the workspace comes first so the read-only mounts sit on top of it');
  assert.ok(mounts.includes(`type=bind,src=${path.join(f.workspace, 'in')},dst=/workspace/in,readonly`));
  assert.ok(!mounts.some(mount => mount.includes(f.store.cabinetRoot)), 'the 서류함 is never mounted');
  assert.ok(mounts.includes(`type=bind,"src=${path.join(f.workspace, 'mail', '서식 a,b.hwp')}","dst=/workspace/mail/서식 a,b.hwp",readonly`), 'names with commas or spaces are CSV-quoted for Docker');
  assert.deepEqual(args.slice(-4), ['/bin/sh', 'image:tag', '-c', 'ls'], 'the command runs last, unchanged');
  assert.ok(args.includes('--network=none') && args.includes('--read-only') && args.includes('501:20'));

  await rm(path.join(f.workspace, 'in'), { recursive: true });
  await symlink(path.join(f.workspace, 'mail'), path.join(f.workspace, 'in'));
  await assert.rejects(shellReadOnlyBinds(f.workspace), (error: FeatureError) => error.status === 409 && /in\//.test(error.message), 'a symlinked in/ is refused');
});

test('the shell is refused rather than run with Korean documents it cannot protect', async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.workspace, 'many'));
  for (let index = 0; index <= shellReadOnlyBindLimit - 1; index++) await writeFile(path.join(f.workspace, 'many', `${index}.hwp`), '');
  await assert.rejects(shellReadOnlyBinds(f.workspace), (error: FeatureError) => error.status === 413);
});

const pillowPython = await findPillowPython(DEFAULT_PYTHONS);

test('workspace_read shows a photo over 4 MiB downscaled to a JPEG under 4 MiB', { skip: pillowPython ? false : 'no Python with Pillow is installed' }, async t => {
  const f = await fixture(t);
  const photo = path.join(f.workspace, 'photo.png');
  // Noise does not compress, so a 2600x2000 RGB PNG is well over 4 MiB; the EXIF-free source is landscape.
  const made = spawnSync(pillowPython!, ['-c', 'import sys, os; from PIL import Image; Image.frombytes("RGB", (2600, 2000), os.urandom(2600 * 2000 * 3)).save(sys.argv[1])', photo], { env: pythonEnv() });
  assert.equal(made.status, 0, String(made.stderr));
  const size = (await readFile(photo)).length;
  assert.ok(size > 4 * 1024 * 1024, `fixture is ${size} bytes`);
  const result = await f.run('workspace_read', { path: 'photo.png' });
  const block = result.content[1] as { type: string; data: string; mimeType: string };
  assert.equal(block.type, 'image');
  assert.equal(block.mimeType, 'image/jpeg');
  const jpeg = Buffer.from(block.data, 'base64');
  assert.ok(jpeg.length <= 4 * 1024 * 1024 && jpeg[0] === 0xff && jpeg[1] === 0xd8);
  const info = JSON.parse((result.content[0] as { text: string }).text);
  assert.equal(info.shown, 'downscaled');
  assert.equal(info.mimeType, 'image/jpeg');
  assert.deepEqual([info.originalWidth, info.originalHeight], [2600, 2000]);
  assert.ok(Math.max(info.width, info.height) <= 2048 && info.width > 0 && info.height > 0);
});

test('workspace_read shows an iPhone HEIC photo as a JPEG', { skip: process.platform !== 'darwin' ? 'HEIC is converted with macOS sips' : pillowPython ? false : 'no Python with Pillow is installed' }, async t => {
  const f = await fixture(t);
  const source = path.join(f.workspace, 'small.png');
  assert.equal(spawnSync(pillowPython!, ['-c', 'import sys; from PIL import Image; Image.new("RGB", (300, 200), (200, 30, 30)).save(sys.argv[1])', source], { env: pythonEnv() }).status, 0);
  assert.equal(spawnSync('sips', ['-s', 'format', 'heic', source, '--out', path.join(f.workspace, 'IMG_1.HEIC')]).status, 0);
  const result = await f.run('workspace_read', { path: 'IMG_1.HEIC' });
  assert.equal((result.content[1] as { mimeType: string }).mimeType, 'image/jpeg');
  const info = JSON.parse((result.content[0] as { text: string }).text);
  assert.deepEqual([info.shown, info.width, info.height], ['downscaled', 300, 200]);
});

test('workspace_read returns an image block for pictures and stays text-only for everything else', async t => {
  const f = await fixture(t);
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('synthetic')]);
  await mkdir(path.join(f.workspace, 'in'), { recursive: true });
  await writeFile(path.join(f.workspace, 'in', '캡처.png'), png);
  const image = await f.run('workspace_read', { path: 'in/캡처.png' });
  assert.deepEqual(image.content[1], { type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
  assert.deepEqual(JSON.parse((image.content[0] as { text: string }).text), { path: 'in/캡처.png', size: png.length, mimeType: 'image/png' });

  await writeFile(path.join(f.workspace, 'notes.md'), '# 메모');
  assert.deepEqual((await f.run('workspace_read', { path: 'notes.md' })).content, [{ type: 'text', text: '# 메모' }]);

  await writeFile(path.join(f.workspace, 'big.png'), Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)]));
  // A damaged picture over 4 MiB: the Pillow conversion fails (or, without Pillow, the error names what is missing).
  await assert.rejects(f.run('workspace_read', { path: 'big.png' }), pillowPython ? /This 4\.0 MiB image could not be converted/ : /needs the app's Python with Pillow .*this one is 4\.0 MiB/);
  await writeFile(path.join(f.workspace, 'big.txt'), 'a'.repeat(262145));
  await assert.rejects(f.run('workspace_read', { path: 'big.txt' }), /256 KiB/);
});
