import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { deflateSync } from 'fflate';
import { archiveEntryLimit, extractArchive } from './archive-extract.js';

interface ZipItem { name: string | Uint8Array; data?: string | Uint8Array; flags?: number; mode?: number; deflate?: boolean }
function zip(items: ZipItem[]): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const name = typeof item.name === 'string' ? Buffer.from(item.name) : Buffer.from(item.name);
    const raw = Buffer.from(item.data ?? '');
    const packed = item.deflate === false ? raw : Buffer.from(deflateSync(raw));
    const method = item.deflate === false ? 0 : 8;
    const flags = item.flags ?? (typeof item.name === 'string' ? 0x800 : 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x031e, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(((item.mode ?? 0o100644) << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    locals.push(local, name, packed); centrals.push(central, name);
    offset += 30 + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(items.length, 8); end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

interface TarItem { name: string; data?: string; type?: string; link?: string }
function tar(items: TarItem[]): Buffer {
  const blocks: Buffer[] = [];
  for (const item of items) {
    const body = Buffer.from(item.data ?? '');
    const header = Buffer.alloc(512);
    header.write(item.name, 0); header.write('0000644\0', 100); header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write(item.type ?? '0', 156); if (item.link) header.write(item.link, 157);
    header.write('ustar\0', 257); header.write('00', 263);
    blocks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const text = (bytes: Uint8Array) => Buffer.from(bytes).toString();
const eucKr = (hex: string) => Buffer.from(hex, 'hex');

test('zip with UTF-8 Korean names', () => {
  const result = extractArchive('자료.zip', zip([{ name: '보고서/계획서.hwp', data: 'a' }, { name: '메모.txt', data: 'b', deflate: false }, { name: '보고서/', data: '' }]))!;
  assert.equal(result.stem, '자료');
  assert.deepEqual(result.entries.map(entry => [entry.path, text(entry.bytes)]), [['보고서/계획서.hwp', 'a'], ['메모.txt', 'b']]);
  assert.deepEqual(result.skipped, []);
});

test('zip names without the UTF-8 flag decode as EUC-KR', () => {
  // "한글.txt" in EUC-KR: C7 D1 B1 DB
  const result = extractArchive('old.zip', zip([{ name: Buffer.concat([eucKr('c7d1b1db'), Buffer.from('.txt')]), data: 'x' }]))!;
  assert.deepEqual(result.entries.map(entry => entry.path), ['한글.txt']);
});

test('tar.gz and tgz unpack by content; only archive names are unpacked', () => {
  const archive = gzipSync(tar([{ name: 'dir/', type: '5' }, { name: 'dir/a.txt', data: 'hello' }]));
  for (const name of ['pack.tar.gz', 'pack.tgz', 'PACK.TGZ']) {
    const result = extractArchive(name, archive)!;
    assert.deepEqual(result.entries.map(entry => [entry.path, text(entry.bytes)]), [['dir/a.txt', 'hello']]);
  }
  assert.equal(extractArchive('renamed.bin', archive), null);
  assert.equal(extractArchive('pack.tar.gz', archive)!.stem, 'pack');
  assert.equal(extractArchive('plain.tar', tar([{ name: 'a', data: 'z' }]))!.entries.length, 1);
});

test('zip-slip and absolute paths are skipped with a reason', () => {
  const result = extractArchive('bad.zip', zip([
    { name: '../evil.txt', data: 'x' }, { name: 'a/../../evil2.txt', data: 'x' }, { name: '/etc/passwd', data: 'x' },
    { name: 'C:\\win.txt', data: 'x' }, { name: 'ok.txt', data: 'y' },
  ]))!;
  assert.deepEqual(result.entries.map(entry => entry.path), ['ok.txt']);
  assert.equal(result.skipped.length, 4);
  const tarResult = extractArchive('bad.tar', tar([{ name: '../x', data: '1' }, { name: '/abs', data: '1' }]))!;
  assert.deepEqual(tarResult.entries, []);
  assert.equal(tarResult.skipped.length, 2);
});

test('symlinks, hardlinks and devices in tar and zip are refused', () => {
  const result = extractArchive('l.tar', tar([
    { name: 'link', type: '2', link: '/etc/passwd' }, { name: 'hard', type: '1', link: 'a' }, { name: 'dev', type: '3' }, { name: 'a', data: 'ok' },
  ]))!;
  assert.deepEqual(result.entries.map(entry => entry.path), ['a']);
  assert.deepEqual(result.skipped.map(entry => entry.path), ['link', 'hard', 'dev']);
  const zipped = extractArchive('l.zip', zip([{ name: 'sym', data: '/etc/passwd', mode: 0o120777 }, { name: 'dev', mode: 0o020644 }, { name: 'f', data: '1' }]))!;
  assert.deepEqual(zipped.entries.map(entry => entry.path), ['f']);
  assert.deepEqual(zipped.skipped.map(entry => entry.path), ['sym', 'dev']);
});

test('executables are skipped and listed, macOS metadata is dropped silently', () => {
  const names = ['a.exe', 'b.BAT', 'c.cmd', 'd.com', 'e.msi', 'f.ps1', 'g.sh', 'h.dmg', 'i.pkg', 'j.js', 'k.vbs', 'l.jar', 'm.scr', 'n.lnk',
    'o.bash', 'p.zsh', 'q.command', 'r.scpt', 's.terminal', 'Tool.app/Contents/x.txt', 'Run.workflow/Contents/document.wflow'];
  const result = extractArchive('x.zip', zip([...names.map(name => ({ name, data: '1' })), { name: '__MACOSX/._ok.txt', data: '1' }, { name: '._ok.txt', data: '1' }, { name: 'ok.txt', data: '1' }]))!;
  assert.deepEqual(result.entries.map(entry => entry.path), ['ok.txt']);
  assert.deepEqual(result.skipped.map(entry => entry.path), names);
});

test('encrypted zip yields no entries and one reason', () => {
  const result = extractArchive('secret.zip', zip([{ name: 'a.txt', data: 'x', flags: 0x801 }]))!;
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.skipped.map(entry => entry.reason), ['암호가 걸린 압축은 풀지 않습니다']);
});

test('entry count and total size limits', () => {
  const many = extractArchive('many.zip', zip(Array.from({ length: archiveEntryLimit + 1 }, (_, index) => ({ name: `f${index}.txt`, data: 'x' }))))!;
  assert.deepEqual(many.entries, []);
  assert.match(many.skipped[0]!.reason, /500/);
  assert.equal(extractArchive('ok.zip', zip(Array.from({ length: archiveEntryLimit }, (_, index) => ({ name: `f${index}.txt`, data: 'x' }))))!.entries.length, archiveEntryLimit);
  const big = Buffer.alloc(110 * 1024 * 1024, 1);
  const huge = extractArchive('big.zip', zip([{ name: 'a.bin', data: big }, { name: 'b.bin', data: big }]))!;
  assert.deepEqual(huge.entries, []);
  assert.match(huge.skipped[0]!.reason, /200MB/);
  const bomb = extractArchive('bomb.tgz', gzipSync(Buffer.alloc(260 * 1024 * 1024)))!;
  assert.deepEqual(bomb.entries, []);
  assert.match(bomb.skipped[0]!.reason, /200MB/);
});

test('nested archives are kept as entries, not unpacked', () => {
  const inner = zip([{ name: 'deep.txt', data: 'd' }]);
  const result = extractArchive('outer.zip', zip([{ name: 'inner.zip', data: inner }]))!;
  assert.deepEqual(result.entries.map(entry => entry.path), ['inner.zip']);
  assert.deepEqual(Buffer.from(result.entries[0]!.bytes), inner);
});

test('a zip whose declared size lies is an error, not silent truncation', () => {
  const archive = zip([{ name: 'a.txt', data: 'hello world' }]);
  const end = archive.lastIndexOf(Buffer.from('504b0506', 'hex'));
  const directory = archive.readUInt32LE(end + 16);
  archive.writeUInt32LE(3, directory + 24);
  assert.throws(() => extractArchive('lie.zip', archive));
});

test('zip-container documents (hwpx, docx, xlsx, pptx, odt, epub) are never unpacked', () => {
  const container = zip([{ name: 'mimetype', data: 'application/hwp+zip', deflate: false }, { name: 'Contents/section0.xml', data: '<x/>' }]);
  for (const name of ['서식.hwpx', 'a.docx', 'b.xlsx', 'c.pptx', 'd.odt', 'e.epub', 'f.hwpx.bak']) assert.equal(extractArchive(name, container), null, name);
});

test('non-archives return null', () => {
  assert.equal(extractArchive('a.txt', Buffer.from('plain text')), null);
  assert.equal(extractArchive('a.gz', gzipSync(Buffer.from('not a tar'))), null);
  assert.equal(extractArchive('empty', new Uint8Array(0)), null);
});
