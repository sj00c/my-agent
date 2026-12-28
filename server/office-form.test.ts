import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FeatureContext, LocalTool, ToolResult } from './feature-context.js';
import { Store } from './store.js';
import { BUILTIN_SKILLS } from './builtin-skills.js';
import { taskRegistry } from './tasks.js';
import { DEFAULT_PYTHONS, PYTHON_RETRY_MS, defaultPythons, findHwpPython, pythonEnv, pythonResolver } from './hwp-report.js';
import { MAX_INSPECT_CHARS, boundInspect, installOfficeForm, parseEdits, type OfficeFormOptions } from './office-form.js';

const python = await findHwpPython(DEFAULT_PYTHONS);
const skip = python ? false : 'python-hwpx is not installed';

test('/form requests automatic styling by omitting plain, not passing a string', () => {
  const guide = BUILTIN_SKILLS.find(skill => skill.name === 'form')!.instructions;
  assert.match(guide, /plain 생략/);
  assert.doesNotMatch(guide, /plain:\s*"?auto/);
  const edit = { op: 'set', id: 't1.r0.c1', text: '홍길동' };
  assert.deepEqual(parseEdits([edit]), [edit]);
  assert.throws(() => parseEdits([{ ...edit, plain: 'auto' }]), /plain must be true or false/);
});

/** A small form in every supported format: a 2x2 table "성명 | (빈칸)" / "소속 | 기관명" (xlsx: A1:B2), plus a guide line. */
const FIXTURES = String.raw`
import sys, os
from hwpx import HwpxDocument
out = sys.argv[1]
doc = HwpxDocument.new()
doc.add_paragraph("참가 신청서")
table = doc.add_table(2, 2)
for (r, c), text in {(0, 0): "성명", (0, 1): "", (1, 0): "소속", (1, 1): "기관명"}.items():
    table.set_cell_text(r, c, text)
doc.add_paragraph("※ 작성 요령: 이 줄은 제출 전에 지운다")
doc.save_to_path(os.path.join(out, "form.hwpx"))
doc.save_to_path(os.path.join(out, "form.hwp"))
from pptx import Presentation
from pptx.util import Cm
deck = Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[6])
shape = slide.shapes.add_table(2, 2, Cm(2), Cm(2), Cm(16), Cm(3))
for (r, c), text in {(0, 0): "성명", (0, 1): "", (1, 0): "소속", (1, 1): "기관명"}.items():
    shape.table.cell(r, c).text = text
deck.save(os.path.join(out, "form.pptx"))
from openpyxl import Workbook
book = Workbook()
sheet = book.active
sheet.title = "신청"
sheet["A1"], sheet["A2"], sheet["B2"] = "성명", "소속", "기관명"
book.save(os.path.join(out, "form.xlsx"))
`;
/** Every text the file shows, read with an independent reader per format. */
const READ_TEXT = String.raw`
import sys
path = sys.argv[1]
if path.endswith(".hwpx"):
    from hwpx import HwpxDocument
    print(HwpxDocument.open(path).export_text())
elif path.endswith(".hwp"):
    # hwp5txt prints tables as "<표>", so print hwp5proc's XML; the caller strips the tags.
    sys.modules["pkg_resources"] = None
    from hwp5.hwp5proc import main
    sys.argv = ["hwp5proc", "xml", path]
    main()
elif path.endswith(".pptx"):
    from pptx import Presentation
    for slide in Presentation(path).slides:
        for shape in slide.shapes:
            if shape.has_table:
                for row in shape.table.rows:
                    print(" | ".join(cell.text for cell in row.cells))
else:
    from openpyxl import load_workbook
    for row in load_workbook(path).active.iter_rows(values_only=True):
        print(" | ".join("" if value is None else str(value) for value in row))
`;
const py = (script: string, ...args: string[]) => {
  const result = spawnSync(python!, ['-c', script, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};

async function fixture(t: test.TestContext, options: OfficeFormOptions = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'office-form-'));
  const store = new Store(path.join(base, 'data'), { cabinetRoot: path.join(base, 'Documents') });
  t.after(async () => { store.close(); await rm(base, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, '양식 봇').session;
  const registry = taskRegistry(store);
  const root = store.workspace(bot.id);
  py(FIXTURES, root);
  /** Registers a Korean form in the workspace as a received original (shell- or script-made HWP is refused as a source). */
  const receive = (name: string) => registry.fileReceived(bot.id, { name, bytes: readFileSync(path.join(root, name)), source: 'test', tool: 'test', workspacePath: name, cabinet: false });
  for (const name of ['form.hwpx', 'form.hwp']) await receive(name);
  const context = { tools: new Map<string, LocalTool>(), store, deletingSessions: new Set<string>(), changed: () => {} } as unknown as FeatureContext;
  const service = installOfficeForm(context, { preview: false, ...options });
  t.after(() => service.close());
  const run = (name: string, input: Record<string, unknown>): Promise<ToolResult> =>
    context.tools.get(name)!.execute(input, { sessionId: bot.id, turnId: 'turn', signal: new AbortController().signal });
  /** The cabinet file behind a filled result. */
  const filed = (result: unknown) => {
    const { deliverable } = result as { deliverable: { fileId: string } };
    return registry.absolute(registry.file(deliverable.fileId)!.path!);
  };
  return { root, run, bot, registry, receive, filed, cabinet: store.cabinetRoot };
}
const json = (result: ToolResult) => {
  const first = result.content[0];
  return JSON.parse(first?.type === 'text' ? first.text : '{}') as Record<string, unknown>;
};
type Slot = { id: string; text: string; label: string | null };

for (const ext of ['hwpx', 'hwp', 'pptx', 'xlsx'] as const) {
  test(`fills a ${ext} form in place: cells found by label, placeholders replaced, original untouched, never overwrites`, { skip }, async t => {
    const f = await fixture(t);
    const original = await readFile(path.join(f.root, `form.${ext}`));
    const inspected = json(await f.run('office_inspect', { path: `form.${ext}` }));
    const slots = inspected.slots as Slot[];
    // The answer cell is the one labelled 성명 that is not the label itself.
    const name = slots.find(slot => slot.label?.includes('성명') && !slot.text.includes('성명'));
    assert.ok(name, `no slot labelled 성명 in ${JSON.stringify(slots.map(slot => [slot.id, slot.label, slot.text]))}`);
    const edits = [{ op: 'set', id: name.id, text: '홍길동' }, { op: 'replace', find: '기관명', replace: '한국과학기술연구원' }];
    const filled = await f.run('office_fill', { path: `form.${ext}`, edits });
    assert.notEqual(filled.isError, true, JSON.stringify(json(filled)));
    const result = json(filled) as { deliverable: { fileId: string; ref: string; name: string }; verify: { reopened: boolean; textsFound: boolean; untouchedIdentical: boolean } };
    assert.equal(result.deliverable.name, `form-작성.${ext}`);
    assert.equal(result.deliverable.ref, `deliverable:${result.deliverable.fileId}`);
    assert.equal(f.registry.file(result.deliverable.fileId)!.tool, 'office_fill');
    assert.deepEqual((await readdir(f.root)).filter(name => name.includes('작성')), [], 'nothing is written into the workspace');
    assert.deepEqual([result.verify.reopened, result.verify.textsFound, result.verify.untouchedIdentical], [true, true, true]);
    const text = py(READ_TEXT, f.filed(result)).replace(/<[^>]+>/g, ' ');
    assert.match(text, /홍길동/);
    assert.match(text, /한국과학기술연구원/);
    assert.doesNotMatch(text, /기관명/);
    assert.deepEqual(await readFile(path.join(f.root, `form.${ext}`)), original, 'the received form is never modified');
    const again = json(await f.run('office_fill', { path: `form.${ext}`, edits })) as { deliverable: { fileId: string; ref: string; name: string } };
    assert.equal(again.deliverable.name, `form-작성.${ext}`);
    assert.equal(f.registry.file(result.deliverable.fileId)!.role, 'previous', 'the earlier fill moves to the previous versions');
    // The result is the next input: by ref, even for HWP/HWPX (a registered deliverable).
    const reinspected = json(await f.run('office_inspect', { path: again.deliverable.ref }));
    assert.ok((reinspected.slots as Slot[]).some(slot => slot.text.includes('홍길동')), 'inspect accepts a deliverable ref');
  });
}

/** Rewrites an HWP so every empty paragraph carries a PARA_TEXT holding only its end mark (what Hancom rejects as damaged). */
const DAMAGE_EMPTY_PARAGRAPHS = String.raw`
import sys
sys.path.insert(0, sys.argv[1])
import hwp5_patch as H
src, out = sys.argv[2], sys.argv[3]
cont = H._Container(src)
recs, damaged = [], 0
for r in cont.sections[0]:
    recs.append(r)
    if r.tag == H._PARA_HEADER and (int.from_bytes(r.data[:4], "little") & 0x7fffffff) == 1:
        recs.append(H._Rec(H._PARA_TEXT, r.level + 1, b"\r\x00"))
        damaged += 1
assert damaged, "the fixture has no empty paragraph"
cont.write(out, {"BodyText/Section0": cont.encode_stream(b"".join(H._encode(r.tag, r.level, r.data) for r in recs))})
`;

test('an HWP that Hancom reports as damaged is refused; emptying a cell never produces one', { skip }, async t => {
  const f = await fixture(t);
  const slots = json(await f.run('office_inspect', { path: 'form.hwp' })).slots as Slot[];
  const name = slots.find(slot => slot.label?.includes('성명') && !slot.text.includes('성명'))!;
  const agency = slots.find(slot => slot.text.includes('기관명'))!;
  const filled = json(await f.run('office_fill', { path: 'form.hwp', edits: [{ op: 'set', id: name.id, text: '홍길동' }, { op: 'set', id: agency.id, text: '' }] })) as { deliverable: { ref: string } };
  const reread = await f.run('office_inspect', { path: filled.deliverable.ref });
  assert.notEqual(reread.isError, true, JSON.stringify(json(reread)));
  py(DAMAGE_EMPTY_PARAGRAPHS, path.join(import.meta.dirname, 'office-form'), path.join(f.root, 'form.hwp'), path.join(f.root, 'damaged.hwp'));
  await f.receive('damaged.hwp');
  await assert.rejects(f.run('office_inspect', { path: 'damaged.hwp' }), /Hancom reports this file as damaged/);
});

/** Puts a blank 16pt spacer paragraph above the 기관명 paragraph of the HWP fixture, as forms often pad a cell. */
const ADD_SPACER = String.raw`
import sys
sys.path.insert(0, sys.argv[1])
import hwp5_patch as H
src, out = sys.argv[2], sys.argv[3]
cont = H._Container(src)
recs = cont.sections[0]
i = next(k for k, r in enumerate(recs) if r.tag == H._PARA_TEXT and r.data.decode("utf-16le").startswith("기관명")) - 1
hdr = bytearray(recs[i].data)
hdr[0:4] = (1).to_bytes(4, "little")
hdr[4:8] = bytes(4)
hdr[12:18] = (1).to_bytes(2, "little") + bytes(4)
spacer = [H._Rec(H._PARA_HEADER, recs[i].level, bytes(hdr)), H._Rec(H._PARA_CHAR_SHAPE, recs[i].level + 1, (0).to_bytes(4, "little") + (5).to_bytes(4, "little"))]
lst = max(k for k in range(i) if recs[k].tag == 72 and recs[k].level == recs[i].level)
lh = bytearray(recs[lst].data)
lh[0:2] = (int.from_bytes(lh[0:2], "little") + 1).to_bytes(2, "little")
recs = recs[:lst] + [H._Rec(72, recs[lst].level, bytes(lh))] + recs[lst + 1:i] + spacer + recs[i:]
cont.write(out, {"BodyText/Section0": cont.encode_stream(b"".join(H._encode(r.tag, r.level, r.data) for r in recs))})
`;

test('setting a cell keeps the style of its written text, not of a blank spacer line above it', { skip }, async t => {
  const f = await fixture(t);
  py(ADD_SPACER, path.join(import.meta.dirname, 'office-form'), path.join(f.root, 'form.hwp'), path.join(f.root, 'spaced.hwp'));
  await f.receive('spaced.hwp');
  const slots = json(await f.run('office_inspect', { path: 'spaced.hwp' })).slots as (Slot & { font: { sizePt: number } })[];
  const agency = slots.find(slot => /^t\d+\.r\d+\.c\d+$/.test(slot.id) && slot.text.includes('기관명'))!;
  assert.equal(slots.find(slot => slot.id === `${agency.id}.p0`)?.font.sizePt, 16, 'the fixture cell opens with a 16pt spacer');
  const filled = json(await f.run('office_fill', { path: 'spaced.hwp', edits: [{ op: 'set', id: agency.id, text: '한국과학기술연구원\n정책실' }] })) as { applied: { font: { sizePt: number } }[]; deliverable: { ref: string } };
  assert.equal(filled.applied[0]!.font.sizePt, 10);
  const after = (json(await f.run('office_inspect', { path: filled.deliverable.ref })).slots as (Slot & { font: { sizePt: number } })[])
    .filter(slot => slot.id.startsWith(`${agency.id}.p`));
  assert.deepEqual(after.map(slot => [slot.text, slot.font.sizePt]), [['한국과학기술연구원', 10], ['정책실', 10]]);
});

/** Reads back the marks of a filled HWP: memo numbers and texts, the colour of the text of each memo-wrapped paragraph, and whether ID_MAPPINGS counts every char shape. */
const READ_MARKS = String.raw`
import sys, json, struct
sys.path.insert(0, sys.argv[1])
import hwp5_patch as H
cont = H._Container(sys.argv[2])
recs = cont.sections[0]
di = cont.docinfo_recs
counts = struct.unpack_from("<10i", next(r for r in di if r.tag == H._TAG_ID_MAPPINGS).data)
shapes = [r.data for r in di if r.tag == H._TAG_CHAR_SHAPE]
memos, wrapped, red = [], [], []
for j, r in enumerate(recs):
    if r.tag == H._MEMO_LIST:
        n = struct.unpack_from("<I", r.data)[0]
        texts, k = [], j + 1
        while k < len(recs) and recs[k].tag != H._MEMO_LIST:
            if recs[k].tag == H._PARA_TEXT:
                texts.append(recs[k].data.decode("utf-16-le").rstrip("\r"))
            k += 1
        memos.append([n, texts])
    elif r.tag == H._CTRL_HEADER and H._memo_command(r.data):
        p = j
        while recs[p].tag != H._PARA_HEADER:
            p -= 1
        para = H._Para(0, p, j, recs)
        units = [u for t in para.toks for u in t.units]
        assert units[:8] == list(H._MEMO_BEGIN), units[:8]
        wrapped.append(para.display())
        red.append(sorted({struct.unpack_from("<I", shapes[t.shape], 52)[0] & 0xFFFFFF == 0xFF for t in para.toks if t.kind == H._T}))
print(json.dumps({"memos": memos, "wrapped": wrapped, "red": red, "countsMatch": counts[9] == len(shapes)}, ensure_ascii=False))
`;

test('an HWP answer can be written in red and carry a Hancom memo with its basis; other formats refuse the marks', { skip }, async t => {
  const f = await fixture(t);
  const slots = json(await f.run('office_inspect', { path: 'form.hwp' })).slots as Slot[];
  const name = slots.find(slot => slot.label?.includes('성명') && !slot.text.includes('성명'))!;
  const filled = json(await f.run('office_fill', { path: 'form.hwp', edits: [
    { op: 'set', id: name.id, text: '홍길동', check: true, note: '근거: 요청 메일(11/5)\n확인: 담당자 이름' },
    { op: 'replace', find: '기관명', replace: '한국과학기술연구원' },
  ] })) as { applied: ({ marks?: string[] } & Record<string, unknown>)[]; fit: { id: string }[]; fontCompat?: { warning?: string }[]; deliverable: { ref: string } };
  assert.deepEqual(filled.applied[0]!.marks, ['red', 'memo']);
  // The result says what each edit did, not what the bot sent or what fit already reports, and only fonts with a problem.
  assert.deepEqual(filled.applied.map(item => [item.id, item.op, 'font' in item, 'lines' in item || 'box' in item || 'lineSpacing' in item]), [[name.id, 'set', true, false], [null, 'replace', true, false]]);
  assert.deepEqual(filled.fit.map(item => item.id), [name.id], 'fit is still measured from the written lines');
  assert.ok((filled.fontCompat ?? []).every(font => font.warning), 'fonts without a problem are not listed');
  const engine = path.join(import.meta.dirname, 'office-form');
  const read = (file: string) => JSON.parse(py(READ_MARKS, engine, file)) as { memos: [number, string[]][]; wrapped: string[]; red: boolean[][]; countsMatch: boolean };
  const first = read(f.filed(filled));
  assert.deepEqual(first.memos, [[1, ['근거: 요청 메일(11/5)', '확인: 담당자 이름']]]);
  assert.deepEqual(first.wrapped, ['홍길동']);
  assert.deepEqual(first.red, [[true]], 'every character of the unsure answer is red');
  assert.equal(first.countsMatch, true, 'ID_MAPPINGS counts the added red char shape');
  // A filled result can be filled again: the memo it has stays and a new one takes the next number, in black.
  const again = json(await f.run('office_fill', { path: filled.deliverable.ref, filename: 'again', edits: [{ op: 'replace', find: '한국과학기술연구원', replace: '한국과학기술연구원 정책실' }] }));
  const slots2 = json(await f.run('office_inspect', { path: (again as { deliverable: { ref: string } }).deliverable.ref })).slots as Slot[];
  const agency = slots2.find(slot => slot.text.includes('한국과학기술연구원 정책실'))!;
  const third = json(await f.run('office_fill', { path: (again as { deliverable: { ref: string } }).deliverable.ref, filename: 'third', edits: [{ op: 'set', id: agency.id, text: '한국과학기술연구원', note: '근거: 서명란' }] }));
  const last = read(f.filed(third));
  assert.deepEqual(last.memos.map(memo => memo[0]), [1, 2]);
  assert.deepEqual(last.red, [[true], [false]]);
  await assert.rejects(f.run('office_fill', { path: 'form.hwpx', edits: [{ op: 'set', id: name.id, text: '홍길동', note: '근거' }] }), /HWP forms only/);
});

test('a presentation form gains slides cloned from its own slides; its last slide is never deleted', { skip }, async t => {
  const f = await fixture(t);
  const slots = json(await f.run('office_inspect', { path: 'form.pptx' })).slots as Slot[];
  const shape = slots.find(slot => /^s1\.sp\d+$/.test(slot.id.split('.r')[0]!))!.id.split('.r')[0]!.split('.')[1]!;
  const filled = await f.run('office_fill', { path: 'form.pptx', edits: [
    { op: 'add_slide', like: 's1', after: 'end', set: { [`${shape}.r0.c1`]: '첫 번째 사본' } },
    { op: 'add_slide', like: 's1', after: 'end', set: { [`${shape}.r0.c1`]: '두 번째 사본' } },
  ] });
  assert.notEqual(filled.isError, true, JSON.stringify(json(filled)));
  const out = f.filed(json(filled));
  assert.deepEqual(py(READ_TEXT, out).split('\n').filter(line => line.startsWith('성명')), ['성명 | ', '성명 | 첫 번째 사본', '성명 | 두 번째 사본'], 'clones keep the template table, in order');
  const removed = await f.run('office_fill', { path: 'form.pptx', edits: [{ op: 'delete_slide', id: 's1' }] });
  assert.equal(removed.isError, true, 'the last slide is never deleted');
});

/** A heading whose label continues in a second run of another character style: "□ AI Agent" + "명 (프로그램명)". */
const SPLIT_RUNS = String.raw`
import sys, os
from hwpx import HwpxDocument
doc = HwpxDocument.new()
doc.add_paragraph("□ AI Agent").add_run("명 (프로그램명)", bold=True)
doc.add_table(1, 2).set_cell_text(0, 0, "성명")
doc.save_to_path(os.path.join(sys.argv[1], "split.hwpx"))
doc.save_to_path(os.path.join(sys.argv[1], "split.hwp"))
`;

for (const ext of ['hwpx', 'hwp'] as const) {
  test(`${ext}: replace finds text split across character styles, and a find that matches nothing fails`, { skip }, async t => {
    const f = await fixture(t);
    py(SPLIT_RUNS, f.root);
    await f.receive(`split.${ext}`);
    const filled = await f.run('office_fill', { path: `split.${ext}`, edits: [{ op: 'replace', find: 'Agent명 (프로그램명)', replace: 'Agent명: 마이봇' }] });
    assert.notEqual(filled.isError, true, JSON.stringify(json(filled)));
    const text = py(READ_TEXT, f.filed(json(filled))).replace(/<[^>]+>/g, '');
    assert.match(text, /□ AI Agent명: 마이봇/);
    assert.doesNotMatch(text, /프로그램명/);
    const missing = await f.run('office_fill', { path: `split.${ext}`, edits: [{ op: 'replace', find: '없는 문구', replace: 'x' }] });
    assert.equal(missing.isError, true, 'a replace that changes nothing is an error, not a silent success');
  });
}

test('hwp: the last body paragraph is listed even when empty, so text can be appended after a body of tables', { skip }, async t => {
  const f = await fixture(t);
  py(SPLIT_RUNS, f.root);
  await f.receive('split.hwp');
  const slots = json(await f.run('office_inspect', { path: 'split.hwp' })).slots as (Slot & { sectionEnd?: boolean })[];
  const end = slots.filter(slot => slot.sectionEnd);
  assert.equal(end.length, 1, JSON.stringify(slots.map(slot => [slot.id, slot.text])));
  const filled = await f.run('office_fill', { path: 'split.hwp', edits: [{ op: 'insert_after', id: end[0]!.id, text: '끝에 붙인 문단' }] });
  assert.notEqual(filled.isError, true, JSON.stringify(json(filled)));
  const text = py(READ_TEXT, f.filed(json(filled))).replace(/<[^>]+>/g, ' ').trim();
  assert.match(text, /성명[\s\S]*끝에 붙인 문단\s*$/, 'appended after the table');
});

test('a fill with any failing edit writes nothing', { skip }, async t => {
  const f = await fixture(t);
  const result = await f.run('office_fill', { path: 'form.hwpx', edits: [{ op: 'replace', find: '기관명', replace: 'KIST' }, { op: 'set', id: 't9.r9.c9', text: 'x' }] });
  assert.equal(result.isError, true);
  assert.deepEqual(await readdir(f.cabinet).catch(() => []), [], 'nothing is filed');
});

test('an HWPX cell takes a picture from the workspace, sized to the cell; HWP and non-pictures are refused', { skip }, async t => {
  const f = await fixture(t);
  py('import sys; from PIL import Image; Image.new("RGB", (2000, 1000), "red").save(sys.argv[1])', path.join(f.root, 'receipt.png'));
  await writeFile(path.join(f.root, 'notes.txt'), 'not a picture');
  const cell = (json(await f.run('office_inspect', { path: 'form.hwpx' })).slots as Slot[]).find(slot => slot.text === '기관명')!;
  const filled = await f.run('office_fill', { path: 'form.hwpx', edits: [{ op: 'image', id: cell.id, file: 'receipt.png', heightMm: 20 }] });
  assert.notEqual(filled.isError, true, JSON.stringify(json(filled)));
  const result = json(filled) as { applied: { image: { widthMm: number; heightMm: number } }[]; verify: { picturesFound: boolean } };
  assert.deepEqual(result.applied[0]!.image, { item: 'image1', pixels: [2000, 1000], widthMm: 40, heightMm: 20 }, 'proportions kept, capped by heightMm');
  assert.equal(result.verify.picturesFound, true);
  const package_ = py(String.raw`
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
print(z.getinfo("BinData/image1.png").compress_type, b'href="BinData/image1.png"' in z.read("Contents/content.hpf"), b'binaryItemIDRef="image1"' in z.read("Contents/section0.xml"))`, f.filed(result));
  assert.equal(package_.trim(), '0 True True', 'stored, listed in the manifest and placed');
  const outline = String(json(await f.run('office_inspect', { path: (json(filled) as { deliverable: { ref: string } }).deliverable.ref })).outline);
  assert.match(outline, new RegExp(`\\[${cell.id.replace(/\./g, '\\.')}\\].*\\{pic×1\\}`), 'Hancom-style picture the reader finds again');
  const refused = await f.run('office_fill', { path: 'form.hwpx', edits: [{ op: 'image', id: cell.id, file: 'notes.txt' }] });
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(json(refused).failed), /not a picture Hancom can embed/);
  await assert.rejects(f.run('office_fill', { path: 'form.hwp', edits: [{ op: 'image', id: 't1.r1.c1', file: 'receipt.png' }] }), /HWPX forms only/);
});

test('two pictures into the same HWPX cell both land', { skip }, async t => {
  const f = await fixture(t);
  py('import sys; from PIL import Image; Image.new("RGB", (2000, 1000), "red").save(sys.argv[1])', path.join(f.root, 'receipt.png'));
  const cell = (json(await f.run('office_inspect', { path: 'form.hwpx' })).slots as Slot[]).find(slot => slot.text === '기관명')!;
  const filled = await f.run('office_fill', { path: 'form.hwpx', edits: [
    { op: 'image', id: cell.id, file: 'receipt.png', heightMm: 20 }, { op: 'image', id: cell.id, file: 'receipt.png', heightMm: 20 }] });
  assert.notEqual(filled.isError, true, JSON.stringify(json(filled)));
  const result = json(filled) as { verify: { picturesFound: boolean } };
  assert.equal(result.verify.picturesFound, true);
  const placed = py(String.raw`
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
s = z.read("Contents/section0.xml")
print(s.count(b'binaryItemIDRef="image1"'), s.count(b'binaryItemIDRef="image2"'))`, f.filed(result));
  assert.equal(placed.trim(), '1 1', 'both pictures placed in the section');
});

test('a Korean form the bot made itself is refused as a source; a registered one or a pptx is not', { skip }, async t => {
  const f = await fixture(t);
  py(SPLIT_RUNS, f.root);
  for (const tool of ['office_inspect', 'office_fill']) {
    const made = await f.run(tool, { path: 'split.hwp', ...(tool === 'office_fill' ? { edits: [{ op: 'replace', find: '성명', replace: 'x' }] } : {}) }).then(() => 'ran', (error: Error) => error.message);
    assert.match(made, /한글 문서는 받은 원본이나/, `${tool}: ${made}`);
  }
  assert.equal((await f.run('office_inspect', { path: 'form.hwp' })).isError, undefined, 'a received original is fine');
  assert.equal((await f.run('office_inspect', { path: 'form.pptx' })).isError, undefined, 'non-Korean forms need no registration');
  await assert.rejects(f.run('office_inspect', { path: 'deliverable:00000000-0000-0000-0000-000000000000' }), /결과물이 아닙니다/);
});

/** Variants of one small HWPX report for the content checks: each differs from "base" in exactly one way. */
const VARIANTS = String.raw`
import sys, os, zipfile
from hwpx import HwpxDocument
out = sys.argv[1]
def make(name, paragraphs, table=((("성명", "홍길동"), ("소속", "KIST")),)):
    doc = HwpxDocument.new()
    for text in paragraphs[:2]:
        doc.add_paragraph(text)
    for rows in table:
        t = doc.add_table(len(rows), len(rows[0]))
        for r, row in enumerate(rows):
            for c, text in enumerate(row):
                t.set_cell_text(r, c, text)
    for text in paragraphs[2:]:
        doc.add_paragraph(text)
    doc.save_to_path(os.path.join(out, name + ".hwpx"))
body = ["1. 추진 배경", "□ 국내 AI 연구 현황 점검", "□ 연구단 입장(안)", "○ 협력 과제 발굴"]
make("base", body)
make("copy", body)
make("spaced", ["1.  추진\t배경", "□ 국내\u200b AI 연구 현황 점검 ", "□ 연구단 입장(안)", "○ 협력 과제 발굴"])
make("extra", body + ["○ 추가 문단"])
make("reordered", [body[0], body[1], body[3], body[2]])
make("changed", body[:3] + ["○ 협력 과제 확대"])
make("topology", body, ((("성명", "홍길동"), ("소속", "KIST"), ("직위", "책임")),))
make("scripted", body)
with zipfile.ZipFile(os.path.join(out, "scripted.hwpx"), "a") as archive:
    archive.writestr("Scripts/sourceScripts", "function OnDocument_New() {}")
make("default-scripts", body)
with zipfile.ZipFile(os.path.join(out, "default-scripts.hwpx"), "a") as archive:
    archive.writestr("Scripts/headerScripts", "var Documents = XHwpDocuments;\r\nvar Document = Documents.Active_XHwpDocument;\r\n".encode("utf-16"))
    archive.writestr("Scripts/sourceScripts", "")
with zipfile.ZipFile(os.path.join(out, "broken.hwpx"), "w") as archive:
    archive.writestr(zipfile.ZipInfo("mimetype"), "application/hwp+zip")
    archive.writestr("Contents/section0.xml", "<not-xml")
doc = HwpxDocument.new()
doc.add_paragraph("1. 추진 배경")
doc.save_to_path(os.path.join(out, "base.hwp"))
`;

async function variants(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'office-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  py(VARIANTS, root);
  const engine = (...args: string[]) => {
    const result = spawnSync(python!, [path.resolve('server/office-form/engine.py'), ...args.map(arg => /\.(hwpx?|txt)$/.test(arg) && !path.isAbsolute(arg) ? path.join(root, arg) : arg)], { encoding: 'utf8' });
    return { status: result.status, stderr: result.stderr, value: result.status === 0 ? JSON.parse(result.stdout) as Record<string, unknown> : undefined };
  };
  return { root, engine };
}

test('contentcheck: one reader for both files; equal text sequence, table topology and expected order, with named diffs', { skip }, async t => {
  const { engine } = await variants(t);
  const check = (other: string, expect: object = {}) => engine('contentcheck', 'base.hwpx', other, '--expect', JSON.stringify(expect)).value!;
  const same = check('copy.hwpx', { expected: ['연구단 입장(안)', '협력 과제 발굴'] });
  assert.deepEqual([same.ok, same.reader, same.sequence, same.topology], [true, 'hwpx', [], []]);
  assert.equal(check('spaced.hwpx').ok, true, 'N1 whitespace runs and N2 format characters do not count');
  const extra = check('extra.hwpx');
  assert.equal(extra.ok, false);
  assert.deepEqual((extra.sequence as { kind: string; other: string[] }[]).map(diff => [diff.kind, diff.other]), [['extra', ['○ 추가 문단']]]);
  const reordered = check('reordered.hwpx');
  assert.deepEqual([reordered.ok, reordered.reordered], [false, true]);
  const changed = check('changed.hwpx', { expected: ['협력 과제 발굴'], deleted: ['연구단 입장(안)'] });
  assert.deepEqual((changed.sequence as { kind: string; draft: string[]; other: string[] }[]).map(diff => [diff.kind, diff.draft, diff.other]), [['changed', ['○ 협력 과제 발굴'], ['○ 협력 과제 확대']]]);
  assert.deepEqual(changed.expectedMissing, ['협력 과제 발굴']);
  assert.deepEqual(changed.deletedPresent, ['연구단 입장(안)'], 'a deleted string still present is a diagnostic');
  assert.deepEqual(check('copy.hwpx', { expected: ['협력 과제 발굴', '추진 배경'] }).expectedOutOfOrder, ['추진 배경']);
  assert.equal(check('copy.hwpx', { expected: ['□ 연구단 입장(안)\n○ 협력 과제 발굴'] }).ok, true, 'a string spanning paragraphs is matched line by line');
  const topology = check('topology.hwpx');
  assert.equal(topology.ok, false);
  assert.deepEqual(topology.topology, [{ table: 't0', draft: [2, 2], other: [2, 2, 2] }]);
  const broken = check('broken.hwpx');
  assert.equal(broken.ok, false);
  assert.match(String(broken.parse_error), /\w/, 'our reader failing on the other file is a parse error, not a verdict');
  const cross = engine('contentcheck', 'base.hwpx', 'base.hwp', '--expect', '{}');
  assert.notEqual(cross.status, 0);
  assert.match(cross.stderr, /one reader: hwpx vs hwp/);
});

test('pdftext: the whole draft, untouched parts included, must appear in order in Hancom\'s PDF text', { skip }, async t => {
  const { root, engine } = await variants(t);
  const pdf = async (name: string, text: string) => { await writeFile(path.join(root, name), text); return path.join(root, name); };
  const run = async (text: string, expect: object = {}) => engine('pdftext', await pdf('page.txt', text), '--draft', path.join(root, 'base.hwpx'), '--expect', JSON.stringify(expect)).value!;
  const page = '머리말\n1. 추진 배경\n□ 국내 AI 연구 현\n황 점검\n성명 홍길동\n소속 KIST\n□ 연구단 입장(안)\n○ 협력 과제\n발굴\n- 1 -';
  const ok = await run(page, { expected: ['홍길동', '협력 과제 발굴'], deleted: ['기관명'] });
  assert.deepEqual([ok.ok, ok.contentCheck, ok.firstUnmatched], [true, 'hancom_pdf', null], 'line wraps inside a paragraph are joined');
  const untouched = await run(page.replace('□ 국내 AI 연구 현\n황 점검\n', ''), { expected: ['홍길동'] });
  assert.equal(untouched.ok, false, 'an untouched paragraph missing fails although every expected string is there');
  assert.equal((untouched.firstUnmatched as { text: string }).text, '□ 국내 AI 연구 현황 점검');
  const disorder = await run(page.replace('□ 연구단 입장(안)\n○ 협력 과제\n발굴', '○ 협력 과제 발굴\n□ 연구단 입장(안)'));
  assert.deepEqual([disorder.ok, (disorder.firstUnmatched as { foundEarlier: boolean }).foundEarlier], [false, true]);
  const missing = await run(page, { expected: ['박길동'] });
  assert.deepEqual([missing.ok, missing.expectedMissing], [false, ['박길동']]);
  assert.equal((await run(page, { expected: ['연구단 입장(안)\n○ 협력 과제 발굴'] })).ok, true);
  assert.equal((await run(page, { deleted: ['□ 연구단 입장(안)\n※ 지운 안내'] })).ok, true, 'a deleted block counts only whole: one of its lines may remain');
  const deleted = await run(page, { deleted: ['연구단 입장(안)'] });
  assert.deepEqual([deleted.ok, deleted.deletedPresent], [false, ['연구단 입장(안)']], 'a deleted string present fails the fallback');
});

test('formatinfo: HWP version, HWPX mimetype and version, extension mismatch, stored scripts', { skip }, async t => {
  const { root, engine } = await variants(t);
  const hwp = engine('formatinfo', 'base.hwp').value!;
  assert.deepEqual([hwp.format, hwp.major, hwp.mismatch, hwp.hasScripts], ['hwp', 5, false, false]);
  const hwpx = engine('formatinfo', 'base.hwpx').value!;
  assert.deepEqual([hwpx.format, hwpx.mismatch, hwpx.hasScripts], ['hwpx', false, false]);
  assert.match(String(hwpx.version), /^\d+(\.\d+)+$/);
  assert.equal(engine('formatinfo', 'scripted.hwpx').value!.hasScripts, true);
  const defaults = engine('formatinfo', 'default-scripts.hwpx').value!;
  assert.deepEqual([defaults.hasScripts, defaults.scriptStorages], [false, ['Scripts/headerScripts', 'Scripts/sourceScripts']], 'default declarations only, as Hancom writes when converting from HWP');
  // Every HWP carries Scripts/DefaultJScript; only code beyond Hancom's two default declarations is a script.
  const scripts = JSON.parse(py(String.raw`
import json, struct, sys, zlib
sys.path.insert(0, sys.argv[1])
import content_check
def stream(*texts):
    return b"".join(struct.pack("<I", len(t)) + t.encode("utf-16-le") for t in texts) + b"\xff\xff\xff\xff"
class Ole:
    def __init__(self, streams): self.streams = streams
    def listdir(self): return [name.split("/") for name in self.streams]
    def openstream(self, entry): return __import__("io").BytesIO(self.streams["/".join(entry)])
default = "var Documents = XHwpDocuments;\r\nvar Document = Documents.Active_XHwpDocument;\r\n"
deflate = lambda data: (lambda c: c.compress(data) + c.flush())(zlib.compressobj(wbits=-15))
cases = {
  "default": Ole({"Scripts/DefaultJScript": deflate(stream(default, "", "")), "Scripts/JScriptVersion": b"\x01"}),
  "plain": Ole({"Scripts/DefaultJScript": stream(default, "", "")}),
  "code": Ole({"Scripts/DefaultJScript": deflate(stream(default, "function OnDocument_Open() { Run(); }"))}),
  "other": Ole({"Scripts/Macro": b"x"}),
  "unreadable": Ole({"Scripts/DefaultJScript": b"not deflate"}),
}
print(json.dumps({name: content_check._hwp_has_scripts(ole, name != "plain") for name, ole in cases.items()}))
`, path.resolve('server/office-form')));
  assert.deepEqual(scripts, { default: false, plain: false, code: true, other: true, unreadable: true });
  await writeFile(path.join(root, 'renamed.hwp'), await readFile(path.join(root, 'base.hwpx')));
  assert.deepEqual([engine('formatinfo', 'renamed.hwp').value!.format, engine('formatinfo', 'renamed.hwp').value!.mismatch], ['hwpx', true]);
  await writeFile(path.join(root, 'fake.hwpx'), 'not a document');
  assert.deepEqual([engine('formatinfo', 'fake.hwpx').value!.format, engine('formatinfo', 'fake.hwpx').value!.hasScripts], [null, null], 'not scanned is not "no scripts"');
});

test('a filled HWP or HWPX draft reports whether it stores scripts', { skip }, async t => {
  const f = await fixture(t);
  for (const ext of ['hwpx', 'hwp']) {
    const filled = json(await f.run('office_fill', { path: `form.${ext}`, edits: [{ op: 'replace', find: '기관명', replace: 'KIST' }] }));
    assert.equal(filled.hasScripts, false, JSON.stringify(filled));
  }
});

test('a large form is read in pages that fit one result: every slot once, by part with within, then by offset', () => {
  const slots = [];
  for (let t = 0; t < 12; t++) for (let r = 0; r < 40; r++) slots.push({ id: `t${t}.r${r}.c0`, kind: 'cell', text: `표 ${t} 행 ${r} 내용 `.repeat(6), label: null, placeholder: false, box: { widthMm: 40, heightMm: 8 } });
  const outline = slots.map(slot => `[${slot.id}] ${slot.text}`).join('\n');
  const result = { format: 'hwp', fonts: ['맑은 고딕'], fontCompat: [{ name: '맑은 고딕', windows: 'system', mac: 'office' }], slots, outline };
  const size = (value: unknown) => JSON.stringify(value).length;
  assert.ok(size(result) > MAX_INSPECT_CHARS * 5);
  const first = boundInspect(result) as { truncated: boolean; parts: { within: string; slots: number }[]; nextOffset: number; outline: string; outlineCut: string; fonts: unknown; fontCompat: unknown };
  assert.equal(first.truncated, true);
  assert.deepEqual(first.parts.map(part => [part.within, part.slots]), Array.from({ length: 12 }, (_, t) => [`t${t}`, 40]), 't1 holds no t10 slots');
  assert.match(first.outlineCut, /stops before \[t\d+\.r\d+\.c0\]/);
  const seen: string[] = [];
  let page = first as Record<string, unknown>;
  for (;;) {
    assert.ok(size(page) < MAX_INSPECT_CHARS * 1.2, `page of ${size(page)} characters`);
    seen.push(...(page.slots as { id: string; label?: unknown; placeholder?: unknown }[]).map(slot => {
      assert.equal('label' in slot || 'placeholder' in slot, false, 'paged slots leave out empty fields');
      return slot.id;
    }));
    if (page.nextOffset === undefined) break;
    page = boundInspect(result, undefined, page.nextOffset as number);
    assert.equal(page.outline, undefined, 'the outline comes with the first page only');
    assert.deepEqual([page.fonts, page.fontCompat], [undefined, undefined], 'and so do the form-wide font lists');
  }
  assert.deepEqual(seen, slots.map(slot => slot.id));
  const part = boundInspect(result, 't1') as { within: string; slots: { id: string }[]; truncated?: boolean; outline: string };
  assert.equal(part.truncated, undefined);
  assert.deepEqual([first.fonts, first.fontCompat], [result.fonts, result.fontCompat]);
  assert.equal('fonts' in part || 'fontCompat' in part, false, 'a part does not repeat the font lists of the whole form');
  assert.equal(part.slots.length, 40);
  assert.ok(part.slots.every(slot => slot.id.startsWith('t1.')));
  assert.equal(part.outline.split('\n').length, 40);
  assert.throws(() => boundInspect(result, 't99'), /칸이 없습니다/);
  const small = { format: 'hwp', slots: slots.slice(0, 3), outline: 'x' };
  assert.deepEqual(boundInspect(small), small, 'a small form comes whole');
});

test('edits are validated before the engine runs', () => {
  assert.throws(() => parseEdits([]), /1–400 edits/);
  assert.throws(() => parseEdits([{ op: 'set', text: 'x' }]), /edits\[0\]\.id/);
  assert.throws(() => parseEdits([{ op: 'move', id: 'p1' }]), /op must be/);
  assert.throws(() => parseEdits([{ op: 'check', id: 'x:a' }]), /value must be true or false/);
  assert.throws(() => parseEdits([{ op: 'add_slide', like: 's2', text: '제목' }]), /does not take text.*set: \{/, 'a misremembered field is refused, not ignored');
  assert.deepEqual(parseEdits([{ op: 'replace', find: '○○', replace: '' }]), [{ op: 'replace', find: '○○', replace: '' }]);
});

test('Windows interpreters: the packaged app\'s Python, python.org per-user then all-users installs, newest and 64-bit first, then py and PATH', () => {
  const dirs: Record<string, string[]> = {
    'C:\\Users\\kim\\AppData\\Local\\Programs\\Python': ['Python39', 'Launcher', 'Python313', 'Python312-32', 'Python312'],
    'C:\\Program Files': ['Common Files', 'Python311'],
    'C:\\Program Files (x86)': ['Python313-32'],
  };
  const env = { LOCALAPPDATA: 'C:\\Users\\kim\\AppData\\Local', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' };
  assert.deepEqual(defaultPythons('win32', env, dir => dirs[dir] ?? []), [
    'C:\\Users\\kim\\AppData\\Local\\Programs\\Python\\Python313\\python.exe',
    'C:\\Users\\kim\\AppData\\Local\\Programs\\Python\\Python312\\python.exe',
    'C:\\Users\\kim\\AppData\\Local\\Programs\\Python\\Python312-32\\python.exe',
    'C:\\Users\\kim\\AppData\\Local\\Programs\\Python\\Python39\\python.exe',
    'C:\\Program Files\\Python311\\python.exe',
    'C:\\Program Files (x86)\\Python313-32\\python.exe',
    'py', 'python',
  ]);
  assert.deepEqual(defaultPythons('win32', {}, () => []), ['py', 'python']);
  assert.deepEqual(defaultPythons('win32', { MYBOT_RESOURCES_DIR: 'C:\\Apps\\My-bot\\resources\\app' }, () => []), ['C:\\Apps\\My-bot\\resources\\app\\python\\python.exe', 'py', 'python']);
  assert.deepEqual(defaultPythons('darwin'), ['/usr/local/bin/python3', '/opt/homebrew/bin/python3', '/usr/bin/python3']);
});

test('a missing interpreter is probed again: on the next call, and from availability checks at most every retry interval', async () => {
  let clock = 0, probes = 0, changes = 0, installed = false;
  const python = pythonResolver(['python'], async () => { probes++; return installed ? 'C:\\py\\python.exe' : undefined; }, () => clock, () => { changes++; });
  const available = () => python.current() !== undefined;
  const probing = () => python.current() === null;
  assert.equal(available(), true);
  assert.equal(probing(), true);
  assert.equal(await python.resolve(), undefined); // joins the start-up probe
  assert.equal(probes, 1);
  assert.equal(changes, 2, 'the initial probe start and result invalidate tool availability');
  assert.equal(available(), false);
  assert.equal(probing(), false);
  assert.equal(await python.resolve(), undefined);
  assert.equal(probes, 2);
  assert.equal(changes, 4, 'an explicit retry notifies when probing starts and finishes');
  clock += PYTHON_RETRY_MS - 1;
  assert.equal(python.current(), undefined);
  assert.equal(probes, 2);
  installed = true;
  clock += 1;
  assert.equal(available(), true);
  assert.equal(probing(), true);
  assert.equal(probes, 3);
  assert.equal(changes, 5, 'availability checks re-expose the tools as probing starts');
  assert.equal(await python.resolve(), 'C:\\py\\python.exe');
  assert.equal(available(), true);
  assert.equal(probing(), false);
  assert.equal(changes, 6, 'the discovered interpreter is published');
  assert.equal(await python.resolve(), 'C:\\py\\python.exe');
  assert.equal(probes, 3);
});

test('both form tools stay visible while probing, resolve during execution, and disappear when Python is missing', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'office-form-python-'));
  const store = new Store(path.join(base, 'data'), { cabinetRoot: path.join(base, 'Documents') });
  t.after(async () => { store.close(); await rm(base, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, '양식 봇').session;
  const changed: string[] = [];
  const context = {
    tools: new Map<string, LocalTool>(), store, deletingSessions: new Set<string>(),
    changed: (topic: string) => { changed.push(topic); },
  } as unknown as FeatureContext;
  const service = installOfficeForm(context, { python: path.join(base, 'missing-python') });
  t.after(() => service.close());
  const inspect = context.tools.get('office_inspect')!;
  const fill = context.tools.get('office_fill')!;
  const call = (tool: LocalTool, input: Record<string, unknown>) => tool.execute(input, { sessionId: bot.id, turnId: 'turn', signal: new AbortController().signal });

  for (const tool of [inspect, fill]) {
    assert.equal(tool.available?.(bot.id), true);
    assert.equal(tool.probing?.(), true);
  }
  assert.doesNotMatch(inspect.description, /skills_use/);
  await Promise.all([
    assert.rejects(call(inspect, { path: 'form.hwpx' }), /python-hwpx가 설치된 Python/),
    assert.rejects(call(fill, { path: 'form.hwpx', edits: [{ op: 'set', id: 'p0', text: '답변' }] }), /python-hwpx가 설치된 Python/),
  ]);
  for (const tool of [inspect, fill]) {
    assert.equal(tool.available?.(bot.id), false);
    assert.equal(tool.probing?.(), false);
  }
  assert.ok(changed.includes('skills'), 'Python status changes invalidate the listed tools');
});

test('the Python environment carries what Windows Python and COM need, in any variable case, and nothing else', () => {
  const windows = pythonEnv('win32', {
    Path: 'C:\\Windows\\system32', SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\kim\\AppData\\Local',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)', TEMP: 'C:\\Temp', API_TOKEN: 'secret',
  });
  assert.equal(windows.PATH, 'C:\\Windows\\system32');
  assert.equal(windows.SYSTEMROOT, 'C:\\Windows');
  assert.equal(windows.LOCALAPPDATA, 'C:\\Users\\kim\\AppData\\Local');
  assert.equal(windows['PROGRAMFILES(X86)'], 'C:\\Program Files (x86)');
  assert.equal(windows.PYTHONUTF8, '1');
  assert.equal(windows.API_TOKEN, undefined);
  assert.deepEqual(pythonEnv('darwin', { PATH: '/usr/bin', HOME: '/Users/kim', SystemRoot: 'x', API_TOKEN: 'secret' }), {
    LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1', PATH: '/usr/bin', HOME: '/Users/kim',
  });
});

test('font widths: the stored metrics table measures like the font file; Windows font folders and preview helpers', { skip }, () => {
  const out = py(String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import engine, fonts
text = "□ 추진 배경: AI 기반 업무 혁신 ① 효율화 ※ 붙임 참조 (2026. 11. 3.) ₩1,000 — “인용” ㎜·㎏"
result = {}
for name in ("휴먼명조", "맑은 고딕", "Malgun Gothic", "HCR Batang"):
    stored = fonts._table_metrics(name)
    assert stored and not stored[2], name
    fonts._FONTS[name] = (stored[1], "table")
    width = fonts.text_width_mm(text, name, 15, 95, -5)
    installed = fonts._file_metrics(name)
    if installed and sys.platform == "darwin":  # the table was generated from this Mac's font files
        fonts._FONTS[name] = (installed, name)
        assert abs(fonts.text_width_mm(text, name, 15, 95, -5) - width) < 0.1, name
    result[name] = width
fonts._FONTS.clear()
result["substitute"] = fonts._measure("한양신명조")[1]
result["dirs"] = fonts.font_dirs("win32", {"WINDIR": "C:\\Windows", "LOCALAPPDATA": "C:\\Users\\kim\\AppData\\Local",
                                           "ProgramFiles": "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)"})
result["pids"] = sorted(engine.parse_tasklist('"Hwp.exe","1234","Console","1","1 K"\r\n"POWERPNT.EXE","9","Console","1","1 K"\r\n정보: 없음\r\n', "hwp.exe"))
result["module"] = [engine.pick_security_module(names) for names in (["X", "FilePathCheckerModule", "FilePathCheckerModuleExample"], ["X"])]
print(json.dumps(result, ensure_ascii=False))
`, path.resolve('server/office-form'));
  const result = JSON.parse(out) as Record<string, unknown>;
  assert.ok((result['휴먼명조'] as number) > 50 && (result['맑은 고딕'] as number) > 50);
  assert.equal(result['Malgun Gothic'], result['맑은 고딕'], 'an English name measures as the same font');
  assert.equal(result.substitute, '바탕 (저장된 글꼴 폭 표, 한양신명조 대체)', 'an HFT font measures with the font Hancom substitutes');
  assert.deepEqual(result.dirs, [
    ['windows', ['C:\\Windows\\Fonts', 'C:\\Users\\kim\\AppData\\Local\\Microsoft\\Windows\\Fonts']],
    ['hancom', ['C:\\Program Files\\Hnc\\**\\Shared\\TTF', 'C:\\Program Files (x86)\\Hnc\\**\\Shared\\TTF']],
  ]);
  assert.deepEqual(result.pids, [1234]);
  assert.deepEqual(result.module, ['FilePathCheckerModuleExample', null]);
});
