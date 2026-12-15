import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, link, rm } from 'node:fs/promises';
import { closeSync, readSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { FeatureContext } from './feature-context.js';
import { installArtifacts } from './artifacts.js';
import { copyWorkspaceFileAtomic, decodeWorkspaceText, editWorkspaceText, FileAccessError, listFiles, openWorkspaceFileSync, readWorkspaceFile } from './files.js';
import { strToU8, zipSync } from 'fflate';
import { artifactPathFromHref } from '../shared/artifacts.js';

test('descriptor reads reject symlinks and hardlinks and enforce snapshot size', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'artifact-boundary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'workspace'));
  await mkdir(path.join(root, 'workspace', 'nested'));
  await writeFile(path.join(root, 'private'), 'synthetic private fixture');
  await writeFile(path.join(root, 'workspace', 'nested', 'ok.txt'), 'hello');
  await symlink(root, path.join(root, 'workspace', 'escape'));
  await link(path.join(root, 'private'), path.join(root, 'workspace', 'hardlink'));
  const workspace = path.join(root, 'workspace');
  assert.throws(() => readWorkspaceFile(workspace, 'escape/private'), FileAccessError);
  assert.throws(() => readWorkspaceFile(workspace, 'hardlink'), FileAccessError);
  assert.throws(() => readWorkspaceFile(workspace, '../private'), FileAccessError);
  assert.throws(() => readWorkspaceFile(workspace, 'nested/ok.txt', 4), FileAccessError);
  assert.equal(readWorkspaceFile(workspace, 'nested/ok.txt').bytes.toString(), 'hello');
  assert.deepEqual((await listFiles(workspace)).map(file => file.path), ['nested/ok.txt']);
  const fd = openWorkspaceFileSync(workspace, 'nested/ok.txt');
  try { const bytes = Buffer.alloc(5); assert.equal(readSync(fd, bytes, 0, 5, 0), 5); assert.equal(bytes.toString(), 'hello'); }
  finally { closeSync(fd); }
});

test('text edits require the current version and preserve files while SDK is busy', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'artifact-edit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'data.csv'), 'a,b\n1,2\n');
  const first = readWorkspaceFile(root, 'data.csv');
  const edited = editWorkspaceText(root, 'data.csv', 'a,b\n3,4\n', first.version, () => {});
  assert.notEqual(first.version, edited.version);
  assert.throws(() => editWorkspaceText(root, 'data.csv', 'stale', first.version, () => {}), { status: 412 });
  assert.throws(() => editWorkspaceText(root, 'data.csv', 'busy', edited.version, () => { throw new Error('SDK busy'); }), /SDK busy/);
  assert.equal(await readFile(path.join(root, 'data.csv'), 'utf8'), 'a,b\n3,4\n');
  assert.equal(decodeWorkspaceText(Buffer.from([0, 1, 2])), null);
  assert.equal(decodeWorkspaceText(Buffer.from([0xc3, 0x28])), null);
  assert.equal(decodeWorkspaceText(Buffer.from('실제 UTF-8\n')), '실제 UTF-8\n');
});

test('artifact routes sandbox active content, distinguish binary, and enforce edit conflicts', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'artifact-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'page.html'), '<script>fetch("/api/sessions")</script><h1>Fixture</h1>');
  await writeFile(path.join(root, 'binary.txt'), Buffer.from([0, 255, 12]));
  await writeFile(path.join(root, 'table.csv'), 'name,note\n"one","two, three"\n');
  let busy = true;
  const app = express();
  const context = { app, store: { get: (id: string) => id === 'fixture' ? { id } : undefined, workspace: () => root }, deletingSessions: new Set<string>(), isReady: () => true, isBusy: () => busy, changed: () => {} } as unknown as FeatureContext;
  installArtifacts(context);
  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.status || 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/artifacts/fixture`;
  const list = await (await fetch(base)).json();
  assert.equal(list.busy, true);
  assert.equal(list.files.length, 3);
  const html = await fetch(`${base}/content?path=page.html`);
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-security-policy')!, /sandbox;/);
  assert.match(html.headers.get('content-security-policy')!, /script-src 'none'/);
  assert.match(html.headers.get('content-type')!, /text\/html/);
  assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await (await fetch(`${base}/preview?path=binary.txt`)).json()).kind, 'unsupported');
  const csv = await (await fetch(`${base}/preview?path=table.csv`)).json();
  assert.deepEqual(csv.sheets[0].rows, [['name', 'note'], ['one', 'two, three']]);
  const save = (version: string) => fetch(`${base}/text?path=table.csv`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': version }, body: JSON.stringify({ text: 'x,y\n5,6\n' }) });
  assert.equal((await save(csv.version)).status, 409);
  busy = false;
  assert.equal((await save(csv.version)).status, 200);
  assert.equal((await save(csv.version)).status, 412);
  assert.equal((await fetch(`${base}/content?path=binary.txt`)).status, 415);
  assert.equal((await fetch(`${base}/preview?path=..%2Fprivate`)).status, 400);
  assert.equal((await fetch(`${base.replace('fixture', 'missing')}`)).status, 404);
});

test('artifact links only accept workspace-local paths', () => {
  assert.equal(artifactPathFromHref('sandbox:/workspace/nested/report.pdf', 's'), 'nested/report.pdf');
  assert.equal(artifactPathFromHref('/api/sessions/s/file?path=a%20b.csv', 's'), 'a b.csv');
  for (const href of ['https://example.com/a', 'javascript:alert(1)', '../private', '%2e%2e/private', '/etc/passwd', 'a%5cb']) assert.equal(artifactPathFromHref(href, 's'), null);
});

async function previewServer(t: TestContext, root: string): Promise<(file: string, route?: string) => Promise<Response>> {
  const app = express();
  const context = { app, store: { get: (id: string) => id === 'fixture' ? { id } : undefined, workspace: () => root }, deletingSessions: new Set<string>(), isReady: () => true, isBusy: () => false, changed: () => {} } as unknown as FeatureContext;
  installArtifacts(context);
  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.status || 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return (file, route = 'preview') => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/artifacts/fixture/${route}?path=${encodeURIComponent(file)}`);
}

test('visual documents run scripts only in an opaque, network-less frame', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'artifact-visual-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'chart.visual.html'), '<!doctype html><html><head><title>x</title></head><body><script>fetch("/api/sessions")</script>"&</body></html>');
  await writeFile(path.join(root, 'page.html'), '<script>alert(1)</script>');
  const request = await previewServer(t, root);
  const preview = await (await request('chart.visual.html')).json();
  assert.equal(preview.kind, 'visual');
  const visual = await request('chart.visual.html', 'visual');
  assert.equal(visual.status, 200);
  const policy = visual.headers.get('content-security-policy')!;
  assert.match(policy, /^sandbox allow-scripts;/);
  assert.doesNotMatch(policy, /allow-same-origin|allow-top-navigation|allow-popups|allow-forms/);
  for (const directive of ["default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data: blob:', "connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'"]) assert.ok(policy.includes(`${directive};`) || policy.endsWith(directive), directive);
  assert.equal(visual.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(visual.headers.get('x-frame-options'), 'SAMEORIGIN', 'the app embeds it; the global default DENY would blank the frame');
  assert.ok(policy.includes("frame-ancestors 'self';"));
  assert.equal(visual.headers.get('referrer-policy'), 'no-referrer');
  const body = await visual.text();
  assert.match(body, /<iframe id="visual" title="visual document" sandbox="allow-scripts" srcdoc="/);
  assert.equal(body.includes('mybot-page-action'), false, 'only a 맞춤 화면 relay forwards button presses');
  // The untrusted document is attribute-escaped so it cannot break out into the relay page.
  assert.ok(!body.includes('<script>fetch'));
  assert.ok(body.includes('&lt;script&gt;fetch(&quot;/api/sessions&quot;)&lt;/script&gt;&quot;&amp;'));
  // Static paths stay script-free, including for visual documents.
  assert.match((await request('chart.visual.html', 'content')).headers.get('content-security-policy')!, /^sandbox; .*script-src 'none'/);
  assert.equal((await request('page.html', 'visual')).status, 415);
});

test('office previews count actually inflated bytes instead of trusting forged ZIP sizes', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'artifact-office-bomb-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = Buffer.from(zipSync({ 'word/document.xml': new Uint8Array(20 * 1024 * 1024) }, { level: 9 }));
  // Understate the uncompressed size in both the local header and the central directory.
  for (const [signature, field] of [[0x04034b50, 22], [0x02014b50, 24]] as const)
    for (let offset = archive.indexOf(Buffer.from([signature & 255, (signature >> 8) & 255, (signature >> 16) & 255, signature >>> 24])); offset >= 0; offset = archive.indexOf(Buffer.from([signature & 255, (signature >> 8) & 255, (signature >> 16) & 255, signature >>> 24]), offset + 4)) archive.writeUInt32LE(100, offset + field);
  await writeFile(path.join(root, 'forged.docx'), archive);
  const response = await (await previewServer(t, root))('forged.docx');
  assert.equal(response.status, 413);
});

test('spreadsheet previews read bounded cell values without expanding declared ranges', { timeout: 5000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'artifact-office-xlsx-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const huge = 'A1:XFD1048576';
  await writeFile(path.join(root, 'book.xlsx'), zipSync({
    'xl/workbook.xml': strToU8(`<workbook xmlns:r="r"><sheets><sheet name="Data &amp; more" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="all">Sheet1!$A$1:$XFD$1048576</definedName></definedNames></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/sharedStrings.xml': strToU8('<sst><si><t>shared</t></si><si><r><t>rich </t></r><r><t>text</t></r></si></sst>'),
    'xl/styles.xml': strToU8('<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>'),
    'xl/worksheets/sheet1.xml': strToU8(`<worksheet><cols><col min="1" max="16384"/></cols><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c><c r="CV1"><v>100</v></c><c r="CW1"><v>101</v></c></row>
      <row r="3"><c r="A3" s="1"><v>45292</v></c><c r="B3" t="b"><v>1</v></c><c r="C3" t="inlineStr"><is><t>a &lt; b</t></is></c></row>
      <row r="501"><c r="A501"><v>1</v></c></row>
    </sheetData><mergeCells count="1"><mergeCell ref="${huge}"/></mergeCells><dataValidations count="1"><dataValidation sqref="${huge}"/></dataValidations></worksheet>`),
  }));
  const preview = await (await (await previewServer(t, root))('book.xlsx')).json();
  const [sheet] = preview.sheets;
  assert.equal(sheet.name, 'Data & more');
  assert.equal(sheet.truncated, true);
  assert.equal(sheet.rows.length, 3);
  assert.deepEqual(sheet.rows[0].slice(0, 3), ['shared', '', 'rich text']);
  assert.equal(sheet.rows[0].length, 100);
  assert.equal(sheet.rows[0][99], '100');
  assert.deepEqual(sheet.rows[2].slice(0, 3), ['2024-01-01', 'TRUE', 'a < b']);
});

test('DOCX previews extract body text from validated entries', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'artifact-office-docx-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'note.docx'), zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>실제 문서 본문</w:t></w:r></w:p></w:body></w:document>'),
  }));
  const preview = await (await (await previewServer(t, root))('note.docx')).json();
  assert.equal(preview.text.trim(), '실제 문서 본문');
});

test('atomic copy preserves existing destinations and leaves no partial file on failure', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'artifact-copy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'out'));
  await writeFile(path.join(root, 'source.txt'), 'new contents');
  await writeFile(path.join(root, 'out', 'kept.txt'), 'original contents');
  await mkdir(path.join(root, 'out', 'folder'));
  const copy = (target: string, overwrite: boolean) => copyWorkspaceFileAtomic(root, 'source.txt', root, `out/${target}`, { overwrite, maxBytes: 1024 });
  assert.throws(() => copy('kept.txt', false), { code: 'EEXIST' });
  assert.equal(await readFile(path.join(root, 'out', 'kept.txt'), 'utf8'), 'original contents');
  assert.throws(() => copy('folder', true), FileAccessError);
  assert.throws(() => copyWorkspaceFileAtomic(root, 'source.txt', root, 'out/small.txt', { overwrite: false, maxBytes: 4 }), FileAccessError);
  assert.deepEqual((await readdir(path.join(root, 'out'))).sort(), ['folder', 'kept.txt']);
  assert.equal(copy('kept.txt', true), 12);
  assert.equal(copy('fresh.txt', false), 12);
  assert.equal(await readFile(path.join(root, 'out', 'kept.txt'), 'utf8'), 'new contents');
  assert.deepEqual((await readdir(path.join(root, 'out'))).sort(), ['folder', 'fresh.txt', 'kept.txt']);
});
