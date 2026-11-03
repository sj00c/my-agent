import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FeatureContext, LocalTool, ToolResult } from './feature-context.js';
import { DEFAULT_PYTHONS, PYTHON_RETRY_MS, defaultPythons, findHwpPython, pythonEnv, pythonResolver } from './hwp-report.js';
import { installOfficeForm, parseEdits, type OfficeFormOptions } from './office-form.js';

const python = await findHwpPython(DEFAULT_PYTHONS);
const skip = python ? false : 'python-hwpx is not installed';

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
  const root = await mkdtemp(path.join(tmpdir(), 'office-form-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  py(FIXTURES, root);
  const context = {
    tools: new Map<string, LocalTool>(),
    store: { get: (id: string) => id === 'bot' ? { id } : undefined, workspace: () => root },
    deletingSessions: new Set<string>(),
    changed: () => {},
  } as unknown as FeatureContext;
  const service = installOfficeForm(context, { preview: false, ...options });
  t.after(() => service.close());
  const run = (name: string, input: Record<string, unknown>): Promise<ToolResult> =>
    context.tools.get(name)!.execute(input, { sessionId: 'bot', turnId: 'turn', signal: new AbortController().signal });
  return { root, run };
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
    const result = json(filled) as { file: { path: string }; verify: { reopened: boolean; textsFound: boolean; untouchedIdentical: boolean } };
    assert.equal(result.file.path, `forms/form-작성.${ext}`);
    assert.deepEqual([result.verify.reopened, result.verify.textsFound, result.verify.untouchedIdentical], [true, true, true]);
    const text = py(READ_TEXT, path.join(f.root, result.file.path)).replace(/<[^>]+>/g, ' ');
    assert.match(text, /홍길동/);
    assert.match(text, /한국과학기술연구원/);
    assert.doesNotMatch(text, /기관명/);
    assert.deepEqual(await readFile(path.join(f.root, `form.${ext}`)), original, 'the received form is never modified');
    const again = json(await f.run('office_fill', { path: `form.${ext}`, edits })) as { file: { path: string } };
    assert.equal(again.file.path, `forms/form-작성-2.${ext}`);
  });
}

test('a presentation form gains slides cloned from its own slides; its last slide is never deleted', { skip }, async t => {
  const f = await fixture(t);
  const slots = json(await f.run('office_inspect', { path: 'form.pptx' })).slots as Slot[];
  const shape = slots.find(slot => /^s1\.sp\d+$/.test(slot.id.split('.r')[0]!))!.id.split('.r')[0]!.split('.')[1]!;
  const filled = await f.run('office_fill', { path: 'form.pptx', edits: [
    { op: 'add_slide', like: 's1', after: 'end', set: { [`${shape}.r0.c1`]: '첫 번째 사본' } },
    { op: 'add_slide', like: 's1', after: 'end', set: { [`${shape}.r0.c1`]: '두 번째 사본' } },
  ] });
  assert.notEqual(filled.isError, true, JSON.stringify(json(filled)));
  const out = path.join(f.root, (json(filled) as { file: { path: string } }).file.path);
  assert.deepEqual(py(READ_TEXT, out).split('\n').filter(line => line.startsWith('성명')), ['성명 | ', '성명 | 첫 번째 사본', '성명 | 두 번째 사본'], 'clones keep the template table, in order');
  const removed = await f.run('office_fill', { path: 'form.pptx', edits: [{ op: 'delete_slide', id: 's1' }] });
  assert.equal(removed.isError, true, 'the last slide is never deleted');
});

test('a fill with any failing edit writes nothing', { skip }, async t => {
  const f = await fixture(t);
  const result = await f.run('office_fill', { path: 'form.hwpx', edits: [{ op: 'replace', find: '기관명', replace: 'KIST' }, { op: 'set', id: 't9.r9.c9', text: 'x' }] });
  assert.equal(result.isError, true);
  assert.deepEqual((await readdir(f.root)).filter(name => name === 'forms'), []);
});

test('the goal gate sees the filled text and refuses before anything is written', { skip }, async t => {
  const seen: string[] = [];
  const f = await fixture(t, { goalGate: async (_sessionId, work) => { seen.push(work); return { ok: false, error: 'off goal' }; } });
  const result = await f.run('office_fill', { path: 'form.xlsx', edits: [{ op: 'set', id: '신청!B1', text: '임의 내용' }] });
  assert.equal(result.isError, true);
  assert.match(seen[0]!, /임의 내용/);
  assert.deepEqual((await readdir(f.root)).filter(name => name === 'forms'), []);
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
  let clock = 0, probes = 0, installed = false;
  const python = pythonResolver(['python'], async () => { probes++; return installed ? 'C:\\py\\python.exe' : undefined; }, () => clock);
  assert.equal(python.current(), null);
  assert.equal(await python.resolve(), undefined); // joins the start-up probe
  assert.equal(probes, 1);
  assert.equal(await python.resolve(), undefined);
  assert.equal(probes, 2);
  clock += PYTHON_RETRY_MS - 1;
  assert.equal(python.current(), undefined);
  assert.equal(probes, 2);
  installed = true;
  clock += 1;
  assert.equal(python.current(), null);
  assert.equal(probes, 3);
  assert.equal(await python.resolve(), 'C:\\py\\python.exe');
  assert.equal(python.current(), 'C:\\py\\python.exe');
  assert.equal(await python.resolve(), 'C:\\py\\python.exe');
  assert.equal(probes, 3);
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
