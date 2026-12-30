import assert from 'node:assert/strict';
import { chmodSync, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock, type TestContext } from 'node:test';
import { zipSync } from 'fflate';
import { formatDeadline, outputDay } from '../shared/cabinet.js';
import { cleanFileName, cleanTitle, previousName, removeStalePartials, requestFolder, setCabinetRuntime, sha256 } from './cabinet.js';
import { FeatureError } from './feature-context.js';
import { saveHostSettings } from './host-policy.js';
import { Store } from './store.js';
import { taskRegistry } from './tasks.js';

async function fixture(t: TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), 'mybot-tasks-'));
  const store = new Store(path.join(base, 'data'), { cabinetRoot: path.join(base, 'Documents', 'My-bot') });
  // One hook closes the store before the folder goes: Windows cannot delete an open database.
  t.after(async () => { store.close(); await rm(base, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, '두레이 봇').session;
  const registry = taskRegistry(store);
  registry.setTimeZone(() => 'Asia/Seoul');
  return { base, store, bot, registry, cabinet: store.cabinetRoot };
}

const HWP = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(504)]);
const forbidden = (status: number) => (error: unknown) => error instanceof FeatureError && error.status === status;

test('folder names: YYYY-MM/MM-DD title, prefixes and tags stripped, never a sender, Windows-safe', () => {
  const dated = new Date('2026-11-08T16:30:00Z'); // 11-09 01:30 in Seoul
  assert.equal(requestFolder(dated, 'RE: Fwd: [외부] 공성형 FW 신청서 제출', 'Asia/Seoul'), path.join('2026-11', '11-09 공성형 FW 신청서 제출'));
  assert.equal(cleanTitle('답장: 전달: a/b:c*d?"e"<f>|g'), 'a b c d e f g');
  assert.equal(cleanTitle('   '), '제목 없음');
  assert.equal(cleanTitle('CON'), '제목 없음');
  assert.equal(cleanTitle('가'.repeat(80)).length, 60);
  assert.equal(cleanFileName('../../evil/서식.hwp'), '서식.hwp');
  assert.equal(cleanFileName('nul.txt'), '파일 nul.txt');
  assert.equal(previousName('보고서.hwp', new Date('2026-11-09T05:07:00Z'), 'Asia/Seoul'), '보고서 (2026-11-09 1407).hwp');
  assert.equal(formatDeadline('2026-11-12T09:00:00Z', 'Asia/Seoul'), '11월 12일(목) 18:00');
});

test('a mail request files attachments in 받은 파일 and gives the bot a read copy under in/', async t => {
  const { bot, registry, cabinet, store } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:1', title: 'RE: RFP 서식 작성 요청', dated: new Date('2026-11-05T01:00:00Z') });
  assert.equal(task.folder, path.join('2026-11', '11-05 RFP 서식 작성 요청'));
  assert.equal(registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:1', title: '다른 제목' }).id, task.id, 'same key, same request');
  registry.bindTurn('turn-1', task.id, bot.id);
  const file = await registry.fileReceived(bot.id, { turnId: 'turn-1', name: 'RFP 서식.hwp', bytes: HWP, source: '두레이 메일 1', tool: 'dooray_mail_read' });
  assert.equal(file.path, path.join(task.folder, '받은 파일', 'RFP 서식.hwp'));
  assert.equal(file.workspacePath, 'in/11-05 RFP 서식 작성 요청/RFP 서식.hwp');
  assert.deepEqual(await readFile(path.join(cabinet, file.path!)), HWP);
  assert.deepEqual(await readFile(path.join(store.workspace(bot.id), file.workspacePath!)), HWP);
  assert.equal((await registry.fileReceived(bot.id, { turnId: 'turn-1', name: 'RFP 서식.hwp', bytes: HWP, source: '두레이 메일 1', tool: 'dooray_mail_read' })).id, file.id, 'reading the mail again does not duplicate');
  const other = await registry.fileReceived(bot.id, { turnId: 'turn-1', name: 'RFP 서식.hwp', bytes: Buffer.from('other'), source: '두레이 메일 1', tool: 'dooray_mail_read' });
  assert.equal(path.basename(other.path!), 'RFP 서식 (2).hwp');
  assert.equal(registry.assertSendable(bot.id, file.workspacePath!, HWP), '받은 원본(두레이 메일 1)');
});

test('files without a request go to output/<날짜> and move when the turn becomes a request', async t => {
  const { bot, registry, cabinet } = await fixture(t);
  const file = await registry.fileReceived(bot.id, { turnId: 'turn-2', name: 'memo.txt', bytes: Buffer.from('m'), source: '사용자 업로드', tool: 'upload', workspacePath: 'memo.txt' });
  assert.equal(file.path, path.join('output', outputDay(new Date(), 'Asia/Seoul'), '받은 파일', 'memo.txt'));
  const task = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:turn-2', title: '견적서 정리' });
  assert.equal(await registry.refileTurn(bot.id, 'turn-2', task), 1);
  const moved = registry.file(file.id)!;
  assert.equal(moved.taskId, task.id);
  assert.ok(existsSync(path.join(cabinet, moved.path!)));
  assert.equal(moved.workspacePath, 'memo.txt');
});

test('deliverables: only registered results are sendable; a re-save keeps the old one in .이전 판', async t => {
  const { bot, registry, cabinet } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:2', title: '보고서' });
  const first = await registry.saveDeliverable(bot.id, { task, name: '보고서.hwp', bytes: HWP, tool: 'office_fill', source: 'office_fill' });
  // A request's result goes to the cabinet's output/<day>/, not into the request folder.
  assert.match(first.path!, /^output[\\/]\d{4}-\d{2}-\d{2}[\\/]보고서\.hwp$/);
  const second = Buffer.concat([HWP, Buffer.from('v2')]);
  const replaced = await registry.saveDeliverable(bot.id, { task, name: '보고서.hwp', bytes: second, tool: 'office_fill', source: 'office_fill' });
  assert.equal(replaced.path, first.path);
  const old = registry.file(first.id)!;
  assert.equal(old.role, 'previous');
  assert.equal(old.path, path.join(path.dirname(first.path!), '.이전 판', path.basename(old.path!)));
  assert.deepEqual(await readFile(path.join(cabinet, old.path!)), HWP);
  assert.equal(registry.task(task.id)!.status, 'in_progress');

  const sent = await registry.resolveOutgoing(bot.id, `deliverable:${replaced.id}`, 1e6);
  assert.deepEqual(sent.bytes, second);
  assert.equal(sent.filename, '보고서.hwp');
  assert.match(sent.source, /등록된 결과물/);
  await assert.rejects(registry.resolveOutgoing(bot.id, `deliverable:${first.id}`, 1e6), (error: unknown) => forbidden(409)(error) && (error as Error).message.includes(`최신 판: deliverable:${replaced.id}`), 'a previous version is not sendable and names the version that replaced it');
  assert.throws(() => registry.assertSendable(bot.id, 'x.hwp', HWP), forbidden(403), 'previous bytes are no longer registered as sendable');

  await writeFile(path.join(cabinet, replaced.path!), Buffer.concat([second, Buffer.from('edited by hand')]));
  await assert.rejects(registry.resolveOutgoing(bot.id, `deliverable:${replaced.id}`, 1e6), forbidden(403));
  assert.equal(registry.file(replaced.id)!.state, 'changed');
  const confirmed = await registry.reregister(replaced.id);
  assert.equal(confirmed.tool, 'user-confirmed');
  assert.ok((await registry.resolveOutgoing(bot.id, `deliverable:${confirmed.id}`, 1e6)).bytes.length);
});

test('Korean documents made in the workspace are neither sendable nor a valid fill source; refs are per bot', async t => {
  const { bot, registry, store } = await fixture(t);
  const other = store.create('codex').session;
  assert.throws(() => registry.assertKoreanSource(bot.id, 'made.hwp', HWP), forbidden(403));
  assert.doesNotThrow(() => registry.assertKoreanSource(bot.id, 'notes.txt', Buffer.from('x')));
  assert.equal(registry.assertSendable(bot.id, 'notes.txt', Buffer.from('x')), '일반 파일');
  await writeFile(path.join(store.workspace(bot.id), 'made.hwp'), HWP);
  await assert.rejects(registry.resolveOutgoing(bot.id, '/workspace/made.hwp', 1e6), forbidden(403));
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:3', title: 't' });
  const result = await registry.saveDeliverable(bot.id, { task, name: 'r.hwp', bytes: HWP, tool: 'hwp_report', source: 'hwp_report' });
  assert.equal((await registry.resolveOutgoing(bot.id, '/workspace/made.hwp', 1e6)).source, '등록된 결과물(hwp_report)', 'the same bytes are now registered');
  await assert.rejects(registry.resolveOutgoing(other.id, `deliverable:${result.id}`, 1e6), forbidden(404));
});

test('reconcile marks hand-edited and missing files; stale partials are removed', async t => {
  const { bot, registry, cabinet } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:4', title: 't' });
  const a = await registry.saveDeliverable(bot.id, { task, name: 'a.txt', bytes: Buffer.from('a'), tool: 'deliver', source: 'deliver' });
  const b = await registry.saveDeliverable(bot.id, { task, name: 'b.txt', bytes: Buffer.from('b'), tool: 'deliver', source: 'deliver' });
  await writeFile(path.join(cabinet, a.path!), 'changed');
  await unlink(path.join(cabinet, b.path!));
  const out = path.join(cabinet, path.dirname(a.path!));
  await writeFile(path.join(out, '.c.txt.partial'), 'x');
  assert.deepEqual(await registry.reconcile(), { checked: 2, changed: 1, missing: 1, evicted: 0, conflict: 0 });
  const c = await registry.saveDeliverable(bot.id, { task, name: 'c.hwp', bytes: Buffer.from('c'), tool: 'office_fill', source: 'office_fill' });
  await writeFile(path.join(out, 'c 2.hwp'), 'other side');
  assert.equal((await registry.reconcile()).conflict, 1);
  assert.equal(registry.file(c.id)!.state, 'conflict');
  await unlink(path.join(out, 'c 2.hwp'));
  assert.equal(await removeStalePartials(cabinet), 1);
  assert.deepEqual((await readdir(out)).sort(), ['a.txt', 'c.hwp']);
});

test('the request note lists the request, its proposed values and what to confirm', async t => {
  const { bot, registry, cabinet } = await fixture(t);
  const task = registry.updateTask(registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:5', title: '공문' }).id, { summary: '서식 작성', proposed: ['예산 400백만원'], confirm: ['담당자 연락처'], deadline: '2026-11-12T09:00:00Z' });
  await registry.writeRequestNote(task);
  const note = await readFile(path.join(cabinet, task.folder, '요청.md'), 'utf8');
  assert.ok(note.startsWith('자동 생성 — 직접 고치지 마세요\n'));
  assert.match(note, /# 공문/);
  assert.match(note, /마감: 11월 12일\(목\) 18:00/);
  assert.match(note, /예산 400백만원/);
});

test('reconcile is stat-only: it hashes only when size or mtime changed, never reads evicted files, and recovers missing ones', async t => {
  const { bot, registry, cabinet } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:6', title: 't' });
  const a = await registry.saveDeliverable(bot.id, { task, name: 'a.txt', bytes: Buffer.from('aaaa'), tool: 'deliver', source: 'deliver' });
  const full = path.join(cabinet, a.path!);
  const stamp = new Date('2026-11-01T00:00:00Z');
  await utimes(full, stamp, stamp);
  await registry.reconcile(); // one hash records the new stat
  await writeFile(full, 'bbbb'); // same size...
  await utimes(full, stamp, stamp); // ...and same mtime: invisible to a stat-only check
  assert.equal((await registry.reconcile()).changed, 0, 'unchanged metadata is not hashed');
  assert.equal(registry.file(a.id)!.state, 'ok');
  await utimes(full, stamp, new Date(stamp.getTime() + 5000));
  assert.equal((await registry.reconcile()).changed, 1, 'a new mtime triggers one hash');
  await writeFile(full, 'aaaa');
  assert.equal((await registry.reconcile()).changed, 0, 'same bytes again: ok, stat refreshed');
  assert.equal(registry.file(a.id)!.state, 'ok');

  await unlink(full);
  assert.equal((await registry.reconcile()).missing, 1);
  await writeFile(full, 'aaaa');
  await registry.reconcile();
  assert.equal(registry.file(a.id)!.state, 'ok', 'a restored file recovers from missing');

  const probes: string[][] = [];
  const restore = setCabinetRuntime({ platform: 'darwin', exec: async (_file, args) => { probes.push(args); return { stdout: args.slice(3).map(file => `40000000 ${file}\n`).join(''), stderr: '' }; } });
  try {
    await writeFile(full, 'zzzzzzzz');
    assert.equal((await registry.reconcile()).evicted, 1, 'a placeholder is reported without reading it');
  } finally { restore(); }
  assert.equal(probes.length, 1);
  assert.equal(registry.file(a.id)!.state, 'evicted');
});

test('a failed re-save leaves the last good deliverable in place and its row ok', async t => {
  const { bot, registry, cabinet, store } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:7', title: 't' });
  const first = await registry.saveDeliverable(bot.id, { task, name: 'r.txt', bytes: Buffer.from('v1'), tool: 'deliver', source: 'deliver' });
  const folder = path.join(cabinet, path.dirname(first.path!));
  const previous = path.join(folder, '.이전 판');
  const visible = async () => (await readdir(folder)).filter(name => name !== '.이전 판');
  store.db.exec("CREATE TRIGGER boom BEFORE INSERT ON cabinet_files WHEN NEW.role = 'deliverable' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  await assert.rejects(registry.saveDeliverable(bot.id, { task, name: 'r.txt', bytes: Buffer.from('v2'), tool: 'deliver', source: 'deliver' }), /boom/);
  store.db.exec('DROP TRIGGER boom');
  assert.deepEqual(await visible(), ['r.txt'], 'no partial, no extra copy');
  assert.equal(await readFile(path.join(folder, 'r.txt'), 'utf8'), 'v1');
  assert.equal(registry.file(first.id)!.role, 'deliverable');
  assert.equal(registry.file(first.id)!.state, 'ok');
  assert.equal(existsSync(previous) ? (await readdir(previous)).length : 0, 0, 'the moved version went back');

  // A blocked .이전 판 stops the save before anything moved; the staged file is removed.
  await rm(previous, { recursive: true, force: true });
  await writeFile(previous, 'not a folder');
  await assert.rejects(registry.saveDeliverable(bot.id, { task, name: 'r.txt', bytes: Buffer.from('v3'), tool: 'deliver', source: 'deliver' }), (error: unknown) => error instanceof FeatureError && /실제 폴더가 아닙니다/.test(error.message));
  assert.deepEqual(await visible(), ['r.txt']);
  assert.equal(await readFile(path.join(folder, 'r.txt'), 'utf8'), 'v1');
});

test('a hand-edited deliverable moved by 수정본 등록 keeps the hash of the bytes that moved', async t => {
  const { bot, registry, cabinet } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:8', title: 't' });
  const first = await registry.saveDeliverable(bot.id, { task, name: 'r.txt', bytes: Buffer.from('v1'), tool: 'deliver', source: 'deliver' });
  await writeFile(path.join(cabinet, first.path!), 'edited');
  await registry.reregister(first.id);
  const old = registry.file(first.id)!;
  assert.equal(old.role, 'previous');
  assert.equal(old.sha256, sha256(Buffer.from('edited')));
  assert.equal(old.size, 6);
});

test('registry paths must resolve inside the cabinet', async t => {
  const { bot, registry, cabinet, store } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:9', title: 't' });
  const file = await registry.saveDeliverable(bot.id, { task, name: 'r.txt', bytes: Buffer.from('v1'), tool: 'deliver', source: 'deliver' });
  await writeFile(path.join(path.dirname(cabinet), 'outside.txt'), 'secret');
  assert.throws(() => registry.absolute('../outside.txt'), forbidden(409));
  assert.throws(() => registry.absolute(path.join(cabinet, 'x')), forbidden(409));
  assert.equal(registry.absolute('a/b.txt'), path.join(cabinet, 'a', 'b.txt'));
  store.db.prepare('UPDATE cabinet_files SET path = ? WHERE id = ?').run(path.join('..', 'outside.txt'), file.id);
  await assert.rejects(registry.resolveOutgoing(bot.id, `deliverable:${file.id}`, 1e6), forbidden(409));
  await assert.rejects(registry.reregister(file.id), forbidden(409));
  const warnings: string[] = [];
  const restore = setCabinetRuntime({ warn: message => warnings.push(message) });
  try { await registry.reconcile(); } finally { restore(); }
  assert.equal(warnings.length, 1, 'a bad row is logged and skipped, not followed');
  assert.match(warnings[0]!, /outside\.txt/);
  store.db.prepare('UPDATE cabinet_files SET path = ? WHERE id = ?').run(file.path, file.id);
  // A request folder (received files) and a chat day folder (its results) outside the cabinet are refused.
  store.db.prepare('UPDATE cabinet_tasks SET folder = ? WHERE id = ?').run(path.join('..', 'elsewhere'), task.id);
  await assert.rejects(registry.fileReceived(bot.id, { task: registry.task(task.id)!, name: 'x.txt', bytes: Buffer.from('x'), tool: 'upload', source: 'upload' }), forbidden(409));
  const chat = registry.ensureTask(bot.id, { kind: 'chat', key: 'chat:2026-12-02' });
  store.db.prepare('UPDATE cabinet_tasks SET folder = ? WHERE id = ?').run(path.join('..', 'elsewhere-chat'), chat.id);
  await assert.rejects(registry.saveDeliverable(bot.id, { task: registry.task(chat.id)!, name: 'x.txt', bytes: Buffer.from('x'), tool: 'deliver', source: 'deliver' }), forbidden(409));
  assert.equal(existsSync(path.join(path.dirname(cabinet), 'elsewhere')), false);
  assert.equal(existsSync(path.join(path.dirname(cabinet), 'elsewhere-chat')), false);
});

test('uploads that came in without a turn are claimed by the next user message and refiled at goal_set', async t => {
  const { bot, registry, cabinet, store } = await fixture(t);
  const other = store.create('codex').session;
  const upload = await registry.fileReceived(bot.id, { name: 'memo.txt', bytes: Buffer.from('m'), source: '사용자 업로드', tool: 'upload', workspacePath: 'memo.txt' });
  const mail = await registry.fileReceived(bot.id, { name: 'dl.txt', bytes: Buffer.from('d'), source: '브라우저', tool: 'computer', workspacePath: 'dl.txt' });
  await registry.fileReceived(other.id, { name: 'o.txt', bytes: Buffer.from('o'), source: '사용자 업로드', tool: 'upload', workspacePath: 'o.txt' });
  assert.equal(registry.claimUnboundUploads(bot.id, 'turn-9'), 1, 'only this bot\'s unbound upload');
  assert.equal(registry.claimUnboundUploads(bot.id, 'turn-10'), 0);
  assert.equal(registry.file(upload.id)!.turnId, 'turn-9');
  assert.equal(registry.file(mail.id)!.turnId, null);
  const task = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:turn-9', title: '견적서 정리' });
  assert.equal(await registry.refileTurn(bot.id, 'turn-9', task), 1);
  assert.equal(registry.file(upload.id)!.taskId, task.id);
  assert.ok(existsSync(path.join(cabinet, registry.file(upload.id)!.path!)));
  assert.match(registry.file(upload.id)!.path!, /견적서 정리/);
});

test('a zip is filed whole and every file in it is filed as a received original of its own', async t => {
  const { bot, registry, cabinet, store } = await fixture(t);
  const zip = Buffer.from(zipSync({ '서식/a.txt': Buffer.from('A'), 'b.hwp': HWP, '../evil.txt': Buffer.from('E') }));
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:10', title: '압축 요청', dated: new Date('2026-11-05T01:00:00Z') });
  const filed = await registry.fileReceived(bot.id, { task, name: '자료.zip', bytes: zip, source: '두레이 메일 10', tool: 'dooray_mail_read' });
  assert.equal(filed.path, path.join(task.folder, '받은 파일', '자료.zip'));
  assert.equal(filed.archive?.files, 2);
  assert.ok(filed.archive!.skipped.some(item => item.path.includes('evil')), 'the unsafe entry is listed as skipped');
  const detail = registry.detail(task.id)!.files;
  assert.equal(detail.length, 3);
  const inner = detail.find(file => file.name === 'a.txt')!;
  assert.equal(inner.path, path.join(task.folder, '받은 파일', '자료', '서식', 'a.txt'));
  assert.equal(inner.source, '자료.zip 안의 파일');
  assert.equal(inner.role, 'received');
  assert.equal(inner.workspacePath, 'in/11-05 압축 요청/자료/서식/a.txt');
  assert.equal(await readFile(path.join(cabinet, inner.path!), 'utf8'), 'A');
  assert.equal(await readFile(path.join(store.workspace(bot.id), inner.workspacePath!), 'utf8'), 'A');
  assert.equal(registry.assertSendable(bot.id, 'x.hwp', HWP), '받은 원본(자료.zip 안의 파일)');
  assert.equal(existsSync(path.join(path.dirname(cabinet), 'evil.txt')), false);
  assert.equal((await registry.fileReceived(bot.id, { task, name: '자료.zip', bytes: zip, source: '두레이 메일 10', tool: 'dooray_mail_read' })).id, filed.id, 'reading again files nothing twice');
  assert.equal(registry.detail(task.id)!.files.length, 3);

  // The same archive arriving before its request exists keeps its folders when the request is recognised.
  const chatZip = Buffer.from(zipSync({ 'x/y.txt': Buffer.from('Y') }));
  await registry.fileReceived(bot.id, { turnId: 'turn-z', name: 'p.zip', bytes: chatZip, source: '사용자 업로드', tool: 'upload', workspacePath: 'p.zip' });
  const request = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:turn-z', title: '압축 정리' });
  assert.equal(await registry.refileTurn(bot.id, 'turn-z', request), 2);
  const y = registry.detail(request.id)!.files.find(file => file.name === 'y.txt')!;
  assert.equal(y.path, path.join(request.folder, '받은 파일', 'p', 'x', 'y.txt'));
  assert.equal(await readFile(path.join(cabinet, y.path!), 'utf8'), 'Y');
});

test('received HWPX and DOCX forms are filed as one document each, never unpacked into their parts', async t => {
  const { bot, registry, cabinet, store } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:11', title: '서식 요청', dated: new Date('2026-11-05T01:00:00Z') });
  const hwpx = Buffer.from(zipSync({ mimetype: [Buffer.from('application/hwp+zip'), { level: 0 }], 'Contents/section0.xml': Buffer.from('<hs:sec/>'), 'BinData/image1.png': Buffer.from('png') }));
  const docx = Buffer.from(zipSync({ '[Content_Types].xml': Buffer.from('<Types/>'), 'word/document.xml': Buffer.from('<w:document/>') }));
  for (const [name, bytes] of [['신청서.hwpx', hwpx], ['안내.docx', docx]] as const) {
    const filed = await registry.fileReceived(bot.id, { task, name, bytes, source: '두레이 메일 11', tool: 'dooray_mail_read' });
    assert.equal(filed.archive, undefined, name);
  }
  assert.deepEqual(registry.detail(task.id)!.files.map(file => file.name).sort(), ['신청서.hwpx', '안내.docx']);
  assert.deepEqual((await readdir(path.join(cabinet, task.folder, '받은 파일'))).sort(), ['신청서.hwpx', '안내.docx']);
  assert.deepEqual((await readdir(path.join(store.workspace(bot.id), 'in', '11-05 서식 요청'))).sort(), ['신청서.hwpx', '안내.docx']);
});

test('a corrupt archive is still filed whole, with the reason it was not unpacked', async t => {
  const { bot, registry, cabinet } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:12', title: '깨진 압축', dated: new Date('2026-11-05T01:00:00Z') });
  const good = Buffer.from(zipSync({ 'a.txt': Buffer.from('hello world hello world') }));
  const broken = Buffer.from(good);
  const directory = broken.readUInt32LE(broken.lastIndexOf(Buffer.from('504b0506', 'hex')) + 16);
  broken.writeUInt32LE(3, directory + 24); // the declared uncompressed size no longer matches the data
  const filed = await registry.fileReceived(bot.id, { task, name: '자료.zip', bytes: broken, source: '두레이 메일 12', tool: 'dooray_mail_read' });
  assert.equal(filed.archive?.files, 0);
  assert.match(filed.archive!.skipped[0].reason, /압축을 풀 수 없어 파일 그대로 보관했습니다/);
  assert.deepEqual(await readFile(path.join(cabinet, filed.path!)), broken);
  assert.equal(registry.detail(task.id)!.files.length, 1);
});

test('reconcile reports progress up to the number of filed files', async t => {
  const { bot, registry } = await fixture(t);
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await registry.fileReceived(bot.id, { turnId: 'turn-p', name, bytes: Buffer.from(name), source: '사용자 업로드', tool: 'upload' });
  const seen: [number, number][] = [];
  await registry.reconcile((done, total) => seen.push([done, total]));
  assert.deepEqual(seen, [[0, 3], [1, 3], [2, 3], [3, 3]]);
});

test('ownedTask: 400 for a bad id, 404 when unknown, 403 for another bot, the request otherwise', async t => {
  const { bot, registry, store } = await fixture(t);
  const other = store.create('claude', undefined, '다른 봇').session;
  const mine = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:o1', title: '내 요청' });
  const theirs = registry.ensureTask(other.id, { kind: 'message', key: 'turn:o2', title: '남의 요청' });
  assert.equal(registry.ownedTask(bot.id, undefined), undefined);
  assert.throws(() => registry.ownedTask(bot.id, ' '), forbidden(400));
  assert.throws(() => registry.ownedTask(bot.id, 42), forbidden(400));
  assert.throws(() => registry.ownedTask(bot.id, 'nope'), forbidden(404));
  assert.throws(() => registry.ownedTask(bot.id, theirs.id), forbidden(403));
  assert.equal(registry.ownedTask(bot.id, ` ${mine.id} `)?.id, mine.id);
});

test('Windows reconcile finds OneDrive placeholders with one PowerShell walk, whatever the number of files', async t => {
  const { bot, registry, cabinet } = await fixture(t);
  const files = [];
  for (let index = 0; index < 25; index++) files.push(await registry.fileReceived(bot.id, { turnId: 'turn-w', name: `f${index}.txt`, bytes: Buffer.from(`x${index}`), source: '사용자 업로드', tool: 'upload' }));
  const evicted = path.join(cabinet, files[3].path!);
  const calls: string[][] = [];
  const restore = setCabinetRuntime({ platform: 'win32', exec: async (command, args) => {
    calls.push([command, ...args]);
    return { stdout: `${evicted.toUpperCase()}\r\n`, stderr: '' };
  } });
  try {
    const counts = await registry.reconcile();
    assert.equal(calls.length, 1, 'one PowerShell call for 25 files');
    assert.equal(counts.evicted, 1);
    assert.equal(registry.file(files[3].id)!.state, 'evicted');
    assert.equal(registry.file(files[4].id)!.state, 'ok');
  } finally { restore(); }

  const warnings: string[] = [];
  const failing = setCabinetRuntime({ platform: 'win32', exec: async () => { throw new Error('powershell blocked'); }, warn: message => warnings.push(message) });
  try {
    const seen: [number, number][] = [];
    const counts = await registry.reconcile((done, total) => seen.push([done, total]));
    assert.equal(counts.checked, 0);
    assert.deepEqual(seen.at(-1), [25, 25]);
    assert.equal(registry.file(files[3].id)!.state, 'evicted', 'a failed walk leaves every row as it was');
    assert.ok(warnings.some(message => message.includes('자리표시 목록 실패')));
  } finally { failing(); }
});

test('two bots saving on the same day share one output/<날짜> row; names collide with (2), files keep their own owner', async t => {
  const { store, bot, registry, cabinet } = await fixture(t);
  const second = store.create('claude', undefined, '둘째 봇').session;
  const day = outputDay(new Date(), 'Asia/Seoul');
  const first = await registry.saveDeliverable(bot.id, { turnId: 't1', name: '보고서.txt', bytes: Buffer.from('a'), tool: 'deliver', source: 'deliver' });
  const other = await registry.saveDeliverable(second.id, { turnId: 't2', name: '보고서.txt', bytes: Buffer.from('b'), tool: 'deliver', source: 'deliver' });
  assert.equal(first.path, path.join('output', day, '보고서.txt'));
  assert.equal(other.path, path.join('output', day, '보고서 (2).txt'));
  assert.equal(first.taskId, other.taskId, 'one row for the day');
  assert.deepEqual([first.owner, other.owner], [bot.id, second.id]);
  assert.equal(registry.file(first.id)!.role, 'deliverable', "the other bot's same-named file does not replace it");
  assert.deepEqual(await readFile(path.join(cabinet, first.path!)), Buffer.from('a'));
  assert.equal(registry.listTasks().filter(task => task.kind === 'chat').length, 1);
  const task = registry.task(first.taskId)!;
  assert.deepEqual([task.folder, task.title, task.owner], [path.join('output', day), `${day} 결과물`, bot.id]);
  const again = await registry.saveDeliverable(bot.id, { turnId: 't3', name: '보고서.txt', bytes: Buffer.from('a2'), tool: 'deliver', source: 'deliver' });
  assert.equal(registry.file(first.id)!.role, 'previous', 'the same bot replacing its own file keeps the old one');
  assert.equal(again.path, first.path);
  await registry.writeRequestNote(task);
  assert.equal(existsSync(path.join(cabinet, task.folder, '요청.md')), false, 'a chat day folder gets no 요청.md');
});

test('a turn stays bound to the day it started on; uploads from before midnight are claimed by the next message', async t => {
  const { bot, registry, cabinet } = await fixture(t);
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-10T14:59:00Z') }); // 23:59 in Seoul
  t.after(() => mock.timers.reset());
  const upload = await registry.fileReceived(bot.id, { name: 'late.txt', bytes: Buffer.from('l'), source: '사용자 업로드', tool: 'upload', workspacePath: 'late.txt' });
  assert.equal(upload.path, path.join('output', '2026-12-10', '받은 파일', 'late.txt'));
  mock.timers.setTime(new Date('2026-12-10T15:01:00Z').getTime()); // 00:01 on the 11th
  assert.equal(registry.claimUnboundUploads(bot.id, 'turn-m'), 1);
  assert.equal(registry.file(upload.id)!.turnId, 'turn-m');
  const started = registry.taskFor(bot.id, 'turn-m');
  assert.equal(started.folder, path.join('output', '2026-12-11'));
  mock.timers.setTime(new Date('2026-12-11T15:01:00Z').getTime()); // the 12th
  assert.equal(registry.taskFor(bot.id, 'turn-m').id, started.id, 'the turn keeps the day it started on');
  const saved = await registry.saveDeliverable(bot.id, { turnId: 'turn-m', name: 'r.txt', bytes: Buffer.from('r'), tool: 'deliver', source: 'deliver' });
  assert.equal(saved.path, path.join('output', '2026-12-11', 'r.txt'));
  assert.ok(existsSync(path.join(cabinet, saved.path!)));
  assert.equal(registry.taskFor(bot.id, 'turn-new').folder, path.join('output', '2026-12-12'));
});

test('refileTurn finds a turn\'s uploads by turn id, including rows of the old per-bot chat folder', async t => {
  const { store, bot, registry, cabinet } = await fixture(t);
  const old = registry.ensureTask(bot.id, { kind: 'legacy', key: 'legacy:x' });
  store.db.prepare("UPDATE cabinet_tasks SET kind = 'chat', key = ?, folder = ? WHERE id = ?").run(`chat:${bot.id}`, path.join('채팅', '두레이 봇'), old.id);
  const oldFile = await registry.fileReceived(bot.id, { turnId: 'turn-o', task: registry.task(old.id)!, name: 'old.txt', bytes: Buffer.from('o'), source: '사용자 업로드', tool: 'upload', workspacePath: 'old.txt' });
  const todayFile = await registry.fileReceived(bot.id, { turnId: 'turn-o', name: 'new.txt', bytes: Buffer.from('n'), source: '사용자 업로드', tool: 'upload', workspacePath: 'new.txt' });
  const task = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:turn-o', title: '정리' });
  assert.equal(await registry.refileTurn(bot.id, 'turn-o', task), 2);
  for (const file of [oldFile, todayFile]) {
    const moved = registry.file(file.id)!;
    assert.equal(moved.taskId, task.id);
    assert.equal(path.dirname(moved.path!), path.join(task.folder, '받은 파일'));
    assert.ok(existsSync(path.join(cabinet, moved.path!)));
  }
});

test('shared requests: a second bot takes part through its turn or files; a bot that never took part gets 403', async t => {
  const { store, bot, registry } = await fixture(t);
  const second = store.create('claude', undefined, '둘째 봇').session;
  const outsider = store.create('claude', undefined, '바깥 봇').session;
  const mail = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:9', title: 'RFP' });
  assert.equal(registry.ensureTask(second.id, { kind: 'mail', key: 'mail:9', title: 'RFP' }).id, mail.id, 'the same mail is one request');
  assert.equal(registry.taskByKey(second.id, 'mail:9')!.id, mail.id);
  assert.throws(() => registry.ownedTask(second.id, mail.id), forbidden(403));
  registry.bindTurn('turn-b', mail.id, second.id);
  assert.equal(registry.ownedTask(second.id, mail.id)!.id, mail.id, 'a bound turn is taking part');
  assert.equal(registry.boundTask(second.id, 'turn-b')!.id, mail.id);
  assert.equal(registry.boundTask(bot.id, 'turn-b'), undefined, 'a turn belongs to the bot it was bound for');
  assert.throws(() => registry.ownedTask(outsider.id, mail.id), forbidden(403));
  await registry.fileReceived(outsider.id, { task: mail, name: 'a.txt', bytes: Buffer.from('a'), source: 's', tool: 't' });
  assert.equal(registry.ownedTask(outsider.id, mail.id)!.id, mail.id, 'a filed file is taking part');
  const message = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:1', title: 'x' });
  assert.notEqual(registry.ensureTask(second.id, { kind: 'message', key: 'turn:1', title: 'x' }).id, message.id, 'message requests stay per bot');
  assert.equal(registry.taskByKey(second.id, 'turn:1')!.owner, second.id);
});

test('two bots on one mail: one folder and row, the attachment filed once, each bot its own sandbox copy, one 요청.md', async t => {
  const { store, bot, registry, cabinet } = await fixture(t);
  const second = store.create('claude', undefined, '둘째 봇').session;
  const dated = new Date('2026-11-05T01:00:00Z');
  const first = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:42', title: 'AI Co-Scientist 검토', dated });
  registry.bindTurn('turn-a', first.id, bot.id);
  const a = await registry.fileReceived(bot.id, { turnId: 'turn-a', task: first, name: '서식.hwp', bytes: HWP, source: '두레이 메일', tool: 'dooray_mail_read' });
  const task = registry.ensureTask(second.id, { kind: 'mail', key: 'mail:42', title: 'AI Co-Scientist 검토', dated });
  assert.equal(task.id, first.id);
  registry.bindTurn('turn-b', task.id, second.id);
  const b = await registry.fileReceived(second.id, { turnId: 'turn-b', task, name: '서식.hwp', bytes: HWP, source: '두레이 메일', tool: 'dooray_mail_read' });
  assert.equal(b.owner, second.id);
  assert.equal(b.path, null, 'no second copy in the request folder');
  assert.ok(b.workspacePath);
  assert.equal((await readFile(path.join(store.workspace(second.id), b.workspacePath!))).equals(HWP), true, 'the second bot reads its own copy');
  assert.equal(a.path, path.join(task.folder, '받은 파일', '서식.hwp'));
  assert.deepEqual(await readdir(path.join(cabinet, task.folder, '받은 파일')), ['서식.hwp']);
  assert.deepEqual(await readdir(path.join(cabinet, '2026-11')), ['11-05 AI Co-Scientist 검토'], 'no (2) folder');
  assert.equal((await registry.fileReceived(second.id, { turnId: 'turn-b', task, name: '서식.hwp', bytes: HWP, source: '두레이 메일', tool: 'dooray_mail_read' })).id, b.id, 'reading again is the same row');
  await registry.saveDeliverable(second.id, { task, turnId: 'turn-b', name: '검토의견.txt', bytes: Buffer.from('의견'), tool: 'deliver', source: '봇 작성' });
  await registry.writeRequestNote(registry.task(task.id)!);
  const note = await readFile(path.join(cabinet, task.folder, '요청.md'), 'utf8');
  assert.match(note, /- 봇: 두레이 봇, 둘째 봇/);
  assert.match(note, /- 서식\.hwp \(두레이 봇\)/);
  assert.match(note, /## 결과물\n\n- output\/\d{4}-\d{2}-\d{2}\/검토의견\.txt \(둘째 봇\)/, 'results are listed by their path from the cabinet root');
  assert.equal(note.match(/서식\.hwp/g)!.length, 1, 'the attachment is listed once');
});

test('the same zip on one mail for a second bot: entries go only to its sandbox', async t => {
  const { store, bot, registry, cabinet } = await fixture(t);
  const second = store.create('claude', undefined, '둘째 봇').session;
  const zip = Buffer.from(zipSync({ 'docs/a.txt': Buffer.from('a') }));
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:44', title: '묶음', dated: new Date('2026-11-05T01:00:00Z') });
  await registry.fileReceived(bot.id, { task, name: '묶음.zip', bytes: zip, source: 's', tool: 't' });
  const before = (await readdir(path.join(cabinet, task.folder, '받은 파일'))).sort();
  const other = await registry.fileReceived(second.id, { task, name: '묶음.zip', bytes: zip, source: 's', tool: 't' });
  assert.equal(other.archive?.files, 1);
  assert.deepEqual((await readdir(path.join(cabinet, task.folder, '받은 파일'))).sort(), before, 'nothing new in the request folder');
  const entry = registry.detail(task.id)!.files.find(file => file.owner === second.id && file.name === 'a.txt')!;
  assert.equal(entry.path, null);
  assert.equal((await readFile(path.join(store.workspace(second.id), entry.workspacePath!), 'utf8')), 'a');
});

test('a mail whose folder belongs to a deleted bot reuses that folder', async t => {
  const { store, registry } = await fixture(t);
  const gone = store.create('claude', undefined, '지운 봇').session;
  const task = registry.ensureTask(gone.id, { kind: 'mail', key: 'mail:43', title: '평가자료', dated: new Date('2026-11-05T01:00:00Z') });
  await registry.fileReceived(gone.id, { task, name: 'a.txt', bytes: Buffer.from('a'), source: 's', tool: 't' });
  store.deleteIdle(gone.id);
  const next = store.create('claude', undefined, '받은 요청').session;
  const again = registry.ensureTask(next.id, { kind: 'mail', key: 'mail:43', title: '평가자료' });
  assert.equal(again.id, task.id);
  assert.equal(again.folder, task.folder);
  const file = await registry.fileReceived(next.id, { task: again, name: 'a.txt', bytes: Buffer.from('a'), source: 's', tool: 't' });
  assert.equal(file.path, null);
  assert.equal(registry.ownedTask(next.id, again.id)!.id, again.id);
});

test('with several rows on one shared key (old data) the oldest row is used', async t => {
  const { store, bot, registry } = await fixture(t);
  const second = store.create('claude', undefined, '둘째 봇').session;
  const early = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:z', title: '옛 요청' });
  store.db.prepare("UPDATE cabinet_tasks SET kind = 'mail', key = 'mail:77', created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(early.id);
  const late = registry.ensureTask(second.id, { kind: 'message', key: 'turn:y', title: '나중 요청' });
  store.db.prepare("UPDATE cabinet_tasks SET kind = 'mail', key = 'mail:77' WHERE id = ?").run(late.id);
  assert.equal(registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:77' }).id, early.id);
  assert.equal(registry.taskByKey(second.id, 'mail:77')!.id, early.id);
});

test('a non-first bot whose file was suffixed (2) replaces its own file on a second save instead of creating (3)', async t => {
  const { store, bot, registry, cabinet } = await fixture(t);
  const second = store.create('claude', undefined, '둘째 봇').session;
  const save = (owner: string, turnId: string, text: string) => registry.saveDeliverable(owner, { turnId, name: '보고서.txt', bytes: Buffer.from(text), tool: 'deliver', source: 'deliver' });
  const first = await save(bot.id, 't1', 'a');
  const mine = await save(second.id, 't2', 'b');
  assert.equal(path.basename(mine.path!), '보고서 (2).txt');
  const again = await save(second.id, 't3', 'b2');
  assert.equal(path.basename(again.path!), '보고서 (2).txt', 'no (3)');
  assert.equal(registry.file(mine.id)!.role, 'previous');
  assert.equal(registry.file(first.id)!.role, 'deliverable', "the first bot's file is untouched");
  assert.deepEqual(await readFile(path.join(cabinet, again.path!)), Buffer.from('b2'));
});

test('two bots filing the same attachment concurrently leave one copy in the cabinet', async t => {
  const { store, bot, registry, cabinet } = await fixture(t);
  const second = store.create('claude', undefined, '둘째 봇').session;
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:77', title: '동시 첨부', dated: new Date('2026-11-05T01:00:00Z') });
  const [a, b] = await Promise.all([bot.id, second.id].map(owner => registry.fileReceived(owner, { task, name: '서식.hwp', bytes: HWP, source: 's', tool: 't' })));
  assert.deepEqual(await readdir(path.join(cabinet, task.folder, '받은 파일')), ['서식.hwp']);
  assert.equal([a, b].filter(file => file.path).length, 1);
});

const DAY = 86_400_000;
const NOW = new Date('2026-12-15T03:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
/** Sets the stored times and status of a request directly (tests the sweep, not the writers). */
function stamp(store: Store, id: string, fields: { updated?: string; created?: string; deadline?: string; status?: string }) {
  if (fields.updated) store.db.prepare('UPDATE cabinet_tasks SET updated_at = ? WHERE id = ?').run(fields.updated, id);
  if (fields.created) store.db.prepare('UPDATE cabinet_tasks SET created_at = ? WHERE id = ?').run(fields.created, id);
  if (fields.deadline) store.db.prepare('UPDATE cabinet_tasks SET deadline = ? WHERE id = ?').run(fields.deadline, id);
  if (fields.status) store.db.prepare('UPDATE cabinet_tasks SET status = ? WHERE id = ?').run(fields.status, id);
}

test('history: creation, every status change with its actor and reason, deliverable start; unchanged status adds nothing', async t => {
  const { bot, registry } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:h', title: '이력' });
  registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:h' });
  const message = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:h', title: '요청' });
  assert.equal(registry.detail(message.id)!.history[0]!.reason, '요청 등록');
  await registry.saveDeliverable(bot.id, { task, name: 'a.txt', bytes: Buffer.from('a'), tool: 'deliver', source: 'deliver' });
  registry.updateTask(task.id, { status: 'in_progress', summary: '그대로' }, { actor: 'user', reason: '직접 변경' });
  registry.updateTask(task.id, { status: 'delivered' }, { actor: `bot:${bot.id}`, reason: '회신 보냄' });
  assert.throws(() => registry.updateTask(task.id, { status: 'done' } as never), /변경한 쪽과 이유/);
  assert.equal(registry.task(task.id)!.status, 'delivered', 'a refused status write changes nothing');
  assert.deepEqual(registry.detail(task.id)!.history.map(h => [h.action, h.actorName, h.from, h.to, h.reason]), [
    ['created', '두레이 봇', null, 'received', '메일 받음'],
    ['status', '두레이 봇', 'received', 'in_progress', '결과물 저장'],
    ['status', '두레이 봇', 'in_progress', 'delivered', '회신 보냄'],
  ]);
});

test('sweep closes open requests whose deadline passed more than a day ago, boundary included', async t => {
  const { bot, registry, store } = await fixture(t);
  const past = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:a', title: '행사 안내' });
  const edge = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:b', title: '마감 하루 전' });
  const delivered = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:c', title: '이미 전달' });
  const chat = registry.ensureTask(bot.id, { kind: 'chat', key: 'chat:2026-12-01', title: '결과물' });
  stamp(store, past.id, { deadline: '2026-12-03T10:00:00Z', updated: ago(1) });
  stamp(store, edge.id, { deadline: ago(1), updated: ago(1) });
  stamp(store, delivered.id, { deadline: '2026-12-01T10:00:00Z', status: 'delivered', updated: ago(1) });
  stamp(store, chat.id, { deadline: '2026-12-01T10:00:00Z', updated: ago(30) });
  const record = registry.sweep(NOW)!;
  assert.deepEqual(record.closed, [{ taskId: past.id, title: '행사 안내', ownerTitle: '두레이 봇', reason: '마감 12/3 지남' }]);
  assert.equal(registry.task(edge.id)!.status, 'received', 'exactly one day past is not yet more than a day');
  assert.equal(registry.task(delivered.id)!.status, 'delivered');
  assert.equal(registry.task(chat.id)!.status, 'received', 'chat folders are never swept');
  const entry = registry.detail(past.id)!.history.at(-1)!;
  assert.deepEqual([entry.actor, entry.actorName, entry.action, entry.from, entry.to, entry.reason, entry.at], ['auto', '자동 정리', 'status', 'received', 'done', '마감 12/3 지남', NOW.toISOString()]);
  assert.equal(registry.sweep(NOW), null, 'nothing left to close, nothing recorded');
});

test('sweep: delivered requests close after 3 idle days, open ones after 14; exactly at the limit stays; done and legacy stay', async t => {
  const { bot, registry, store } = await fixture(t);
  const make = (key: string, kind: 'mail' | 'message' | 'imap' | 'legacy', status: string, days: number) => {
    const task = registry.ensureTask(bot.id, { kind, key, title: key });
    stamp(store, task.id, { status, updated: ago(days) });
    return task.id;
  };
  const d3 = make('mail:d3', 'mail', 'delivered', 3), d4 = make('mail:d4', 'mail', 'delivered', 3.01);
  const o14 = make('turn:o14', 'message', 'in_progress', 14), o15 = make('turn:o15', 'message', 'in_progress', 14.01);
  const future = make('mail:future', 'mail', 'received', 30);
  stamp(store, future, { deadline: ago(-5) });
  const active = make('mail:active', 'mail', 'in_progress', 30);
  registry.updateTask(active, { goalId: 'active-goal' });
  stamp(store, active, { updated: ago(30) });
  const imap = make('imap:1', 'imap', 'received', 20), done = make('mail:done', 'mail', 'done', 40), legacy = make('legacy', 'legacy', 'received', 90);
  const record = registry.sweep(NOW)!;
  const reasons = Object.fromEntries(record.closed.map(item => [item.taskId, item.reason]));
  assert.deepEqual(reasons, { [d4]: '회신 전달 후 3일 동안 변화 없음', [o15]: '14일 동안 변화 없음', [imap]: '14일 동안 변화 없음' });
  for (const id of [d3, o14, future, active]) assert.notEqual(registry.task(id)!.status, 'done', id);
  assert.equal(registry.task(done)!.status, 'done');
  assert.equal(registry.task(legacy)!.status, 'received');
  assert.equal(registry.detail(done)!.history.length, 1, 'a request already done is not touched');
});

test('sweep merges later duplicates (RE:/전달: prefixes, spaces) into the earliest within 7 days; files stay; the earliest stays open', async t => {
  const { bot, registry, store, cabinet } = await fixture(t);
  const other = store.create('claude', undefined, '다른 봇').session;
  const first = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:1', title: '2차 평가 일정 안내', dated: new Date(ago(6)) });
  const second = registry.ensureTask(other.id, { kind: 'gmail', key: 'gmail:2', title: 'RE:  2차 평가   일정 안내' });
  const third = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:3', title: '전달: RE: 2차 평가 일정 안내' });
  const late = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:4', title: '2차 평가 일정 안내' });
  const unrelated = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:5', title: '다른 메일' });
  const msg = registry.ensureTask(bot.id, { kind: 'message', key: 'turn:6', title: '2차 평가 일정 안내' });
  const file = await registry.saveDeliverable(bot.id, { task: second, name: 'r.txt', bytes: Buffer.from('r'), tool: 'deliver', source: 'deliver' });
  for (const task of [first, third, late]) await registry.fileReceived(bot.id, { task, name: 'notice.pdf', bytes: Buffer.from('same'), source: '두레이 메일', tool: 'dooray_mail_read' });
  const distinct = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:7', title: first.title });
  stamp(store, distinct.id, { created: ago(2), updated: ago(1) });
  stamp(store, first.id, { created: ago(6), updated: ago(1) });
  stamp(store, second.id, { created: ago(4), updated: ago(1) });
  stamp(store, third.id, { created: ago(0.5), updated: ago(1) });
  stamp(store, late.id, { created: ago(-2), updated: ago(1) });
  stamp(store, unrelated.id, { created: ago(2), updated: ago(1) });
  stamp(store, msg.id, { created: ago(1), updated: ago(1) });
  stamp(store, second.id, { status: 'in_progress' });
  const record = registry.sweep(NOW)!;
  assert.deepEqual(record.closed.map(item => item.taskId), [third.id]);
  assert.equal(registry.task(second.id)!.status, 'in_progress');
  assert.equal(registry.task(distinct.id)!.status, 'received', 'same subject without matching evidence');
  assert.ok(record.closed.every(item => item.reason === '같은 요청과 중복: 2차 평가 일정 안내 (12/9)'), record.closed.map(item => item.reason).join());
  assert.equal(registry.task(first.id)!.status, 'received');
  assert.equal(registry.task(late.id)!.status, 'received', 'created more than 7 days after the earliest: its own request');
  assert.equal(registry.task(unrelated.id)!.status, 'received');
  assert.equal(registry.task(msg.id)!.status, 'received', 'message requests are not merged by title');
  const entry = registry.detail(third.id)!.history.at(-1)!;
  assert.deepEqual([entry.action, entry.actor, entry.from, entry.to], ['merged', 'auto', 'received', 'done']);
  assert.ok(existsSync(path.join(cabinet, file.path!)), 'active requests keep their files');
});

test('sweep keeps a same-titled later request that brings a new received file or has its own goal; a resend of the same file is merged', async t => {
  const { bot, registry, store } = await fixture(t);
  const first = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:a', title: '성과공유회 참석 안내' });
  const withForm = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:b', title: '성과공유회 참석 안내' });
  const resent = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:c', title: '성과공유회 참석 안내' });
  const worked = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:d', title: '성과공유회 참석 안내' });
  await registry.fileReceived(bot.id, { task: first, name: '안내.pdf', bytes: Buffer.from('notice'), source: '두레이 메일', tool: 'dooray_mail_read' });
  await registry.fileReceived(bot.id, { task: withForm, name: '참석자 조사 양식.xlsx', bytes: Buffer.from('form'), source: '두레이 메일', tool: 'dooray_mail_read' });
  await registry.fileReceived(bot.id, { task: resent, name: '안내 (재발송).pdf', bytes: Buffer.from('notice'), source: '두레이 메일', tool: 'dooray_mail_read' });
  registry.updateTask(worked.id, { goalId: 'goal-1' });
  stamp(store, first.id, { created: ago(3), updated: ago(1) });
  for (const [task, days] of [[withForm, 2], [resent, 1.5], [worked, 1]] as const) stamp(store, task.id, { created: ago(days), updated: ago(1) });
  const record = registry.sweep(NOW)!;
  assert.deepEqual(record.closed.map(item => item.taskId), [resent.id], 'only the resend without anything new is a duplicate');
  assert.equal(registry.task(withForm.id)!.status, 'received', 'a new attached form makes it a request of its own');
  assert.equal(registry.task(worked.id)!.status, 'received', 'a request a bot already set a goal on stays');
});

test('sweeps are stored (the last 20 stay) and the latest is the newest', async t => {
  const { bot, registry, store } = await fixture(t);
  assert.equal(registry.latestSweep(), null);
  for (let n = 0; n < 22; n++) {
    const task = registry.ensureTask(bot.id, { kind: 'mail', key: `mail:s${n}`, title: `메일 ${n}` });
    registry.updateTask(task.id, { deadline: '2026-12-01T00:00:00Z' });
    registry.sweep(new Date(NOW.getTime() + n * 1000));
  }
  assert.equal(registry.latestSweep()!.closed[0]!.title, '메일 21');
  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM cabinet_sweeps').get() as { n: number }).n, 20);
});

test('quiet mail turn closes only an open mail request bound to the turn', async t => {
  const { bot, registry } = await fixture(t);
  const mail = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:q', title: '광고' });
  const doneMail = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:r', title: '끝난 메일' });
  registry.updateTask(doneMail.id, { status: 'done' }, { actor: 'user', reason: '직접 변경' });
  registry.bindTurn('t-mail', mail.id, bot.id);
  registry.bindTurn('t-done', doneMail.id, bot.id);
  assert.equal(registry.closeQuietTurn('t-unbound'), null);
  assert.equal(registry.closeQuietTurn('t-done'), null);
  assert.equal(registry.closeQuietTurn('t-mail', NOW)!.closed[0]!.reason, '할 일 없는 메일(봇 판단)');
  assert.equal(registry.task(mail.id)!.status, 'done');
  assert.equal(registry.latestSweep()!.at, NOW.toISOString());
});

test('results filed under a request or a chat bot folder move to output/<the day they were saved>/, and the request says so', async t => {
  const { bot, registry, cabinet, store } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:old', title: '옛 요청' });
  const saved = await registry.saveDeliverable(bot.id, { task, name: '보고서.txt', bytes: Buffer.from('v1'), tool: 'deliver', source: 'deliver' });
  await registry.saveDeliverable(bot.id, { task, name: '보고서.txt', bytes: Buffer.from('v2'), tool: 'deliver', source: 'deliver' });
  const current = registry.detail(task.id)!.files.find(file => file.role === 'deliverable')!;
  // Put both versions where older builds kept them: <request>/결과물/ and <request>/.이전 판/, saved on 11/26 (KST).
  const oldResult = path.join(task.folder, '결과물', '보고서.txt'), oldPrevious = path.join(task.folder, '.이전 판', '보고서 (2026-11-26 0900).txt');
  for (const [file, rel, bytes] of [[current, oldResult, 'v2'], [registry.file(saved.id)!, oldPrevious, 'v1']] as const) {
    await rm(path.join(cabinet, file.path!));
    await mkdir(path.join(cabinet, path.dirname(rel)), { recursive: true });
    await writeFile(path.join(cabinet, rel), bytes);
    store.db.prepare('UPDATE cabinet_files SET path = ?, created_at = ? WHERE id = ?').run(rel, '2026-11-26T00:30:00.000Z', file.id);
  }
  // A file the user put in the old results folder keeps that folder.
  await writeFile(path.join(cabinet, task.folder, '.이전 판', '내 메모.txt'), 'mine');

  assert.deepEqual(await registry.relocateResults(), { moved: 2, failed: [] });
  assert.equal(registry.file(current.id)!.path, path.join('output', '2026-11-26', '보고서.txt'));
  assert.equal(registry.file(saved.id)!.path, path.join('output', '2026-11-26', '.이전 판', '보고서 (2026-11-26 0900).txt'));
  assert.equal(await readFile(path.join(cabinet, 'output', '2026-11-26', '보고서.txt'), 'utf8'), 'v2');
  assert.equal(existsSync(path.join(cabinet, task.folder, '결과물')), false, 'the emptied results folder is gone');
  assert.deepEqual(await readdir(path.join(cabinet, task.folder, '.이전 판')), ['내 메모.txt']);
  const moved = registry.detail(task.id)!.history.filter(entry => entry.action === 'moved');
  assert.deepEqual(moved.map(entry => [entry.actorName, entry.reason]), [['자동 정리', 'output/2026-11-26/보고서.txt']]);
  assert.deepEqual(await registry.relocateResults(), { moved: 0, failed: [] }, 'nothing left to move on the next start');
});

test('a result that cannot be moved stays where it is and the others still move; it moves on a later start', { skip: process.platform === 'win32' && 'POSIX folder permissions' }, async t => {
  const { bot, registry, cabinet, store } = await fixture(t);
  const files: { id: string; rel: string }[] = [];
  for (const key of ['locked', 'free']) {
    const task = registry.ensureTask(bot.id, { kind: 'mail', key: `mail:${key}`, title: key });
    const saved = await registry.saveDeliverable(bot.id, { task, name: `${key}.txt`, bytes: Buffer.from(key), tool: 'deliver', source: 'deliver' });
    const rel = path.join(task.folder, '결과물', `${key}.txt`);
    await rm(path.join(cabinet, registry.file(saved.id)!.path!));
    await mkdir(path.join(cabinet, path.dirname(rel)), { recursive: true });
    await writeFile(path.join(cabinet, rel), key);
    store.db.prepare('UPDATE cabinet_files SET path = ?, created_at = ? WHERE id = ?').run(rel, '2026-11-26T00:30:00.000Z', saved.id);
    files.push({ id: saved.id, rel });
  }
  const [locked, free] = files as [{ id: string; rel: string }, { id: string; rel: string }];
  // A folder the app cannot change (in use, no permission): renaming out of it fails.
  const lockedDir = path.join(cabinet, path.dirname(locked.rel));
  await chmod(lockedDir, 0o555);
  t.after(() => chmod(lockedDir, 0o755).catch(() => undefined));

  // A move whose record cannot be written (a full disk) is undone: file and record stay together.
  store.db.exec(`CREATE TRIGGER zz_refuse BEFORE UPDATE OF path ON cabinet_files WHEN new.id = '${free.id}' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  const warnings: { message: string; cause: unknown }[] = [];
  const restore = setCabinetRuntime({ warn: (message, cause) => warnings.push({ message, cause }) });
  try {
    assert.deepEqual(await registry.relocateResults(), { moved: 0, failed: [locked.rel, free.rel] });
  } finally { restore(); }
  assert.equal(await readFile(path.join(cabinet, free.rel), 'utf8'), 'free');
  assert.equal(existsSync(path.join(cabinet, 'output', '2026-11-26', 'free.txt')), false);
  assert.equal(existsSync(path.join(cabinet, 'output', '2026-11-26')), false, 'a day folder this run created for a failed move is removed again');
  const cause = warnings.find(entry => entry.message.includes(free.rel));
  assert.match(String((cause?.cause as Error | undefined)?.message), /disk full/, 'the warning carries why the move failed');
  assert.ok(warnings.some(entry => entry.message.includes(locked.rel) && /EACCES|EPERM/.test(String((entry.cause as NodeJS.ErrnoException | undefined)?.code))));
  store.db.exec('DROP TRIGGER zz_refuse');

  assert.deepEqual(await registry.relocateResults(), { moved: 1, failed: [locked.rel] });
  assert.equal(registry.file(locked.id)!.path, locked.rel, 'the record still points at the file that stayed');
  assert.equal(await readFile(path.join(cabinet, locked.rel), 'utf8'), 'locked');
  assert.equal(registry.file(free.id)!.path, path.join('output', '2026-11-26', 'free.txt'));

  // A record whose path points outside the cabinet is reported too, not thrown.
  store.db.prepare('UPDATE cabinet_files SET path = ? WHERE id = ?').run(path.join('..', 'outside.txt'), free.id);
  assert.deepEqual(await registry.relocateResults(), { moved: 0, failed: [locked.rel, path.join('..', 'outside.txt')] });
  store.db.prepare('UPDATE cabinet_files SET path = ? WHERE id = ?').run(path.join('output', '2026-11-26', 'free.txt'), free.id);

  await chmod(lockedDir, 0o755);
  assert.deepEqual(await registry.relocateResults(), { moved: 1, failed: [] });
  assert.equal(registry.file(locked.id)!.path, path.join('output', '2026-11-26', 'locked.txt'));
});

test('a move whose record cannot follow and whose undo also fails is reported, with the file at its new place', { skip: process.platform === 'win32' && 'POSIX folder permissions' }, async t => {
  const { bot, registry, cabinet, store } = await fixture(t);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:undo', title: 'undo' });
  const saved = await registry.saveDeliverable(bot.id, { task, name: 'undo.txt', bytes: Buffer.from('undo'), tool: 'deliver', source: 'deliver' });
  const rel = path.join(task.folder, '결과물', 'undo.txt');
  await rm(path.join(cabinet, registry.file(saved.id)!.path!));
  await mkdir(path.join(cabinet, path.dirname(rel)), { recursive: true });
  await writeFile(path.join(cabinet, rel), 'undo');
  store.db.prepare('UPDATE cabinet_files SET path = ?, created_at = ? WHERE id = ?').run(rel, '2026-11-26T00:30:00.000Z', saved.id);
  const originDir = path.join(cabinet, path.dirname(rel));
  t.after(() => chmod(originDir, 0o755).catch(() => undefined));
  // The record update fails after the folder the file came from became read-only: putting the file back is refused too.
  store.db.function('zz_lock', () => { chmodSync(originDir, 0o555); return 1; });
  store.db.exec(`CREATE TRIGGER zz_refuse BEFORE UPDATE OF path ON cabinet_files WHEN new.id = '${saved.id}' BEGIN SELECT zz_lock(); SELECT RAISE(ABORT, 'disk full'); END`);

  const warnings: { message: string; cause: unknown }[] = [];
  const restore = setCabinetRuntime({ warn: (message, cause) => warnings.push({ message, cause }) });
  try {
    assert.deepEqual(await registry.relocateResults(), { moved: 0, failed: [rel] });
  } finally { restore(); }
  const movedTo = path.join(cabinet, 'output', '2026-11-26', 'undo.txt');
  assert.equal(await readFile(movedTo, 'utf8'), 'undo', 'the file stays at the new place');
  assert.equal(existsSync(path.join(cabinet, rel)), false);
  assert.equal(registry.file(saved.id)!.path, rel, 'the record was not changed');
  assert.ok(warnings.some(entry => entry.message.includes('되돌리지 못했습니다') && entry.message.includes(movedTo)), 'the failed undo is logged');
  assert.ok(warnings.some(entry => /disk full/.test(String((entry.cause as Error | undefined)?.message))), 'and so is the cause of the move failing');
});

test('every saved result is also copied into the first connected folder; a failed copy keeps the cabinet save', async t => {
  const { base, store, bot, registry, cabinet } = await fixture(t);
  const save = (name: string, tool: string) => registry.saveDeliverable(bot.id, { turnId: 'turn-copy', name, bytes: Buffer.from(name), tool, source: tool });
  const none = await save('a.txt', 'office_fill');
  assert.deepEqual([none.workFolderPath, none.workFolderError], [undefined, undefined], 'no connected folder: only the cabinet');
  assert.equal(registry.file(none.id)!.workFolderPath, undefined, 'the copy fields are never stored');

  const project = path.join(base, 'project');
  await mkdir(project);
  saveHostSettings(store.db, bot.id, { mode: 'sandbox', folders: [project] });
  const saved = await save('b.txt', 'page_save');
  assert.equal(saved.workFolderPath, path.join(await realpath(project), path.dirname(saved.path!), 'b.txt'));
  assert.match(path.dirname(saved.path!), /^output[\\/]\d{4}-\d{2}-\d{2}$|^output[\\/]/);
  assert.equal(await readFile(saved.workFolderPath!, 'utf8'), 'b.txt');
  assert.equal(await readFile(path.join(cabinet, saved.path!), 'utf8'), 'b.txt', 'the 서류함 keeps its copy');

  await rm(project, { recursive: true, force: true });
  const failed = await save('c.txt', 'kordoc:patch_document');
  assert.equal(failed.workFolderPath, undefined);
  assert.ok(failed.workFolderError, 'the missing folder is reported');
  assert.equal(await readFile(path.join(cabinet, failed.path!), 'utf8'), 'c.txt', 'the save itself succeeded');
  assert.equal(registry.file(failed.id)!.path, failed.path);
});
