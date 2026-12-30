import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FeatureContext, LocalTool, ToolResult } from './feature-context.js';
import type { SourceCheck } from './source-check.js';
import { Store } from './store.js';
import { taskRegistry } from './tasks.js';
import {
  BLOCKED_TAG, DEFAULT_PYTHONS, UNVERIFIED_TAG, builderSpec, citedNumbers, findHwpPython, installHwpReport, koreanDate, parseHwpReportInput,
  reportFilename, verifyReferences, type ReferenceVerifier,
} from './hwp-report.js';

const check = (url: string, verdict: SourceCheck['verdict'], extra: Partial<SourceCheck> = {}): SourceCheck => ({
  url, finalUrl: url, status: verdict === 'not_found' ? 404 : verdict === 'blocked' ? 403 : 200, verdict, title: 'Page', siteName: null, publishedAt: null,
  tier: 'official', tierLabel: '정부·공공기관', ...extra,
});
/** Verdict by URL marker: …/missing → not_found, …/blocked → blocked, …/throws → verifier error, anything else verified. */
const fakeVerify = (calls: string[] = []): ReferenceVerifier => async ({ url }) => {
  calls.push(url);
  if (url.includes('/throws')) throw new Error('boom');
  return check(url, url.includes('/missing') ? 'not_found' : url.includes('/blocked') ? 'blocked' : 'verified');
};

async function fixture(t: test.TestContext, verify: ReferenceVerifier, python?: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'hwp-report-'));
  const store = new Store(path.join(root, 'data'), { cabinetRoot: path.join(root, 'Documents') });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, '보고서 봇').session;
  const registry = taskRegistry(store);
  const changed: string[] = [];
  const context = {
    tools: new Map<string, LocalTool>(), store, deletingSessions: new Set<string>(),
    changed: (topic: string) => { changed.push(topic); },
  } as unknown as FeatureContext;
  const service = installHwpReport(context, { verify, ...(python ? { python } : {}) });
  t.after(() => service.close());
  const tool = context.tools.get('hwp_report')!;
  const call = (input: Record<string, unknown>): Promise<ToolResult> => tool.execute(input, { sessionId: bot.id, turnId: 'turn', signal: new AbortController().signal });
  return { root, store, registry, cabinet: store.cabinetRoot, bot, tool, call, changed };
}
const body = (result: ToolResult): Record<string, unknown> => {
  const first = result.content[0];
  assert.equal(first?.type, 'text');
  return JSON.parse(first.type === 'text' ? first.text : '') as Record<string, unknown>;
};
const report = (references: { title: string; url: string }[], extra: Record<string, unknown> = {}) => ({
  filename: 'report', title: '보고서', blocks: [{ type: 'paragraph', text: references.map((_, index) => `근거[${index + 1}]`).join(' ') || '본문' }], references, ...extra,
});

test('hwp_report checks supplied quote evidence even with hidden citations', async t => {
  const reference = { title: 'Study', url: 'https://example.gov/study', quote: 'Unsubstantiated statement' };
  const f = await fixture(t, async input => {
    assert.deepEqual(input, reference);
    return check(input.url, 'quote_not_found');
  });
  const result = await f.call(report([reference]));
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(body(result).failed), /quote_not_found/);
  assert.deepEqual(await readdir(f.cabinet).catch(() => []), []);
});

test('refuses references that do not exist and writes nothing', async t => {
  const calls: string[] = [];
  const f = await fixture(t, fakeVerify(calls), '/nonexistent/python3');
  const result = await f.call(report([{ title: 'Real', url: 'https://example.gov/real' }, { title: 'Fake', url: 'https://example.gov/missing' }, { title: 'Down', url: 'https://example.gov/throws' }]));
  assert.equal(result.isError, true);
  const parsed = body(result);
  assert.match(String(parsed.error), /Refused: 2 reference/);
  assert.deepEqual((parsed.failed as string[]).map(line => line.split(' ')[0]), ['[2]', '[3]']);
  assert.match((parsed.failed as string[])[1]!, /unreachable \(verifier failed: boom\)/);
  assert.deepEqual((parsed.references as { verdict: string }[]).map(item => item.verdict), ['verified', 'not_found', 'unreachable']);
  assert.equal(calls.length, 3);
  assert.deepEqual(await readdir(f.cabinet).catch(() => []), [], 'nothing is filed in the cabinet');
});

test('hwp_report is exposed while Python is probing, resolves on execution, and is hidden when Python is missing', async t => {
  const f = await fixture(t, fakeVerify(), '/nonexistent/python3');
  assert.equal(f.tool.available?.(f.bot.id), true);
  assert.equal(f.tool.probing?.(), true);
  await assert.rejects(f.call(report([])), /python-hwpx가 설치된 Python/);
  assert.equal(f.tool.available?.(f.bot.id), false);
  assert.equal(f.tool.probing?.(), false);
  assert.ok(f.changed.includes('skills'), 'Python status changes invalidate the listed tools');
});

test('when references are printed, dangling [n] citations are rejected before any verification', async t => {
  const calls: string[] = [];
  const f = await fixture(t, fakeVerify(calls), '/nonexistent/python3');
  const result = await f.call({ filename: 'x', title: '제목', printReferences: true, blocks: [{ type: 'bullets', items: [{ text: '항목', children: ['근거 [2]'] }] }, { type: 'table', headers: ['a'], rows: [['셀 [1, 3-4]']] }], references: [{ title: 'Only', url: 'https://example.org/a' }] });
  assert.equal(result.isError, true);
  assert.match(String(body(result).error), /\[2\], \[3\], \[4\]/);
  assert.equal(calls.length, 0);
});

test('verification tags blocked and allowed-unverified references, at most four at once', async () => {
  let active = 0; let peak = 0;
  const verify: ReferenceVerifier = async input => {
    active++; peak = Math.max(peak, active);
    await null; // every worker has called verify before the first one resumes
    active--;
    return fakeVerify()(input);
  };
  const refs = [
    { title: 'Blocked', url: 'https://example.org/blocked' },
    { title: 'Missing', url: 'https://example.org/missing' },
    ...Array.from({ length: 8 }, (_, index) => ({ title: `Ok ${index}`, url: `https://example.org/ok/${index}` })),
  ];
  const strict = await verifyReferences(refs, verify, false);
  assert.equal(peak, 4);
  assert.equal(strict[0]!.tag, BLOCKED_TAG);
  assert.equal(strict[1]!.tag, undefined, 'a refused reference is not tagged');
  const lenient = await verifyReferences(refs, verify, true);
  assert.equal(lenient[1]!.tag, UNVERIFIED_TAG);
  assert.equal(lenient[2]!.tag, undefined);
  const spec = builderSpec(parseHwpReportInput(report(refs)), lenient);
  assert.deepEqual((spec.references as { n: number; tag?: string }[]).slice(0, 3).map(ref => [ref.n, ref.tag]), [[1, BLOCKED_TAG], [2, UNVERIFIED_TAG], [3, undefined]]);
});

test('input parsing: filename sanitizing, KST date, citation forms, validation', () => {
  assert.equal(reportFilename(' Physical AI 대응/방안..hwpx '), 'Physical-AI-대응-방안');
  assert.equal(reportFilename('../../etc/passwd'), 'etc-passwd');
  assert.equal(reportFilename('a'.repeat(120)).length, 80);
  assert.throws(() => reportFilename('///'), /letters or digits/);
  assert.equal(koreanDate(new Date('2026-11-01T16:30:00Z')), '2026. 11. 2.');
  const parsed = parseHwpReportInput({ filename: 'r', title: 't', blocks: [{ type: 'heading', text: 'h', level: 2 }] }, new Date('2026-01-05T00:00:00Z'));
  assert.deepEqual(parsed.formats, ['hwpx', 'hwp']);
  assert.equal(parsed.date, '2026. 1. 5.');
  assert.deepEqual([...citedNumbers(parseHwpReportInput({ filename: 'r', title: '제목 [1]', blocks: [{ type: 'summary_box', items: ['[2-3] 그리고 [5, 6]', '연도 [2026년]'] }] }))].sort(), [1, 2, 3, 5, 6]);
  assert.throws(() => parseHwpReportInput({ filename: 'r', title: 't', blocks: [{ type: 'bullets', items: [{ text: '1', children: [{ text: '2', children: [{ text: '3', children: [{ text: '4', children: ['5'] }] }] }] }] }] }), /at most 4 levels/);
  assert.throws(() => parseHwpReportInput({ filename: 'r', title: 't', blocks: [], references: [{ title: 'x', url: 'file:///etc/passwd' }] }), /http\(s\)/);
  assert.throws(() => parseHwpReportInput({ filename: 'r', title: 't', blocks: [], formats: ['docx'] }), /formats/);
});

const hwpPython = await findHwpPython(DEFAULT_PYTHONS);
test('a second format save failure reports the first usable deliverable', { skip: !hwpPython }, async t => {
  const f = await fixture(t, fakeVerify(), hwpPython);
  const save = t.mock.method(f.registry, 'saveDeliverable');
  save.mock.mockImplementationOnce(async () => { throw new Error('disk full'); }, 1);
  const result = await f.call(report([]));
  assert.equal(result.isError, true);
  const data = body(result);
  assert.match(String(data.error), /hwp: disk full/);
  const files = data.deliverables as { ref: string }[];
  assert.equal(files.length, 1);
  assert.equal((await f.registry.resolveOutgoing(f.bot.id, files[0]!.ref, 10_000_000)).filename, 'report.hwpx');
  assert.equal(f.changed.at(-1), 'artifacts');
});
const run = (python: string, code: string, ...args: string[]) => {
  const result = spawnSync(python, ['-c', code, ...args], { encoding: 'utf8', env: { ...process.env, PYTHONWARNINGS: 'ignore' } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};

test('builds HWPX and HWP that round-trip the title, 개조식 bullets, table cells and references', { skip: hwpPython ? false : 'python-hwpx is not installed' }, async t => {
  const f = await fixture(t, fakeVerify(), hwpPython);
  const input = {
    filename: 'physical-ai 대응', title: '미국 Physical AI 정책 동향과 대응 방향', subtitle: '검토 보고', organization: 'KIST', author: '홍길동',
    blocks: [
      { type: 'summary_box', items: ['대규모 투자 예고[1]', '선제 대응 필요'] },
      { type: 'heading', text: '1. 주요 내용', level: 1 },
      { type: 'bullets', items: [{ text: '정책 개요', children: [{ text: '투자 규모 확대', children: ['세부 예산 미정'] }] }] },
      { type: 'numbered', items: ['공동연구 제안'] },
      { type: 'table', caption: '< 표 1 > 비교', headers: ['구분', '미국', '한국'], rows: [['투자', '연방 투자', '기관 고유사업 중심'], ['강점', '기초모델', '휴머노이드']] },
      { type: 'quote', text: '핵심 기술이다[2].' },
      { type: 'page_break' },
      { type: 'paragraph', text: '끝.' },
    ],
    references: [{ title: 'Fact Sheet', url: 'https://www.example.gov/fact-sheet', publisher: 'The White House' }, { title: '동향 보고서', url: 'https://www.example.or.kr/blocked/report' }],
  };
  const result = await f.call(input);
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const parsed = body(result) as { deliverables: { fileId: string; ref: string; name: string; format: string; size: number }[]; references: { verdict: string; tag?: string }[] };
  assert.deepEqual(parsed.deliverables.map(file => file.name), ['physical-ai-대응.hwpx', 'physical-ai-대응.hwp']);
  assert.deepEqual(parsed.deliverables.map(file => file.ref), parsed.deliverables.map(file => `deliverable:${file.fileId}`));
  const filed = (id: string) => f.registry.absolute(f.registry.file(id)!.path!);
  for (const file of parsed.deliverables) {
    const entry = f.registry.file(file.fileId)!;
    assert.equal(entry.role, 'deliverable');
    assert.equal(entry.tool, 'hwp_report');
    assert.match(entry.path!, /^output\/\d{4}-\d{2}-\d{2}\/physical-ai-대응\.hwpx?$/);
    assert.equal(f.registry.lookup(f.bot.id, entry.sha256)?.id, file.fileId, 'registered, so it can be sent');
    assert.equal((await f.registry.resolveOutgoing(f.bot.id, file.ref, 10_000_000)).filename, file.name);
  }
  assert.deepEqual(await readdir(f.store.workspace(f.bot.id)), [], 'nothing is written into the bot workspace');
  assert.deepEqual(parsed.references.map(ref => [ref.verdict, ref.tag]), [['verified', undefined], ['blocked', BLOCKED_TAG]]);
  assert.deepEqual(f.changed, ['skills', 'skills', 'artifacts'], 'probe started, probe settled, documents registered');
  for (const file of parsed.deliverables) assert.equal((await stat(filed(file.fileId))).size, file.size);

  const hwpxPath = filed(parsed.deliverables[0]!.fileId);
  const plain = (file: string) => run(hwpPython!, 'import sys\nfrom hwpx.document import HwpxDocument\nprint(HwpxDocument.open(sys.argv[1]).text.plain())', file);
  const hwpx = plain(hwpxPath);
  // KIST 개조식: "1." section headings, □ / ○ / - levels, circled numbers, date-first info line.
  for (const expected of [input.title, '(2026.', 'KIST, 홍길동)', '1. 주요 내용', '□ 정책 개요', '○ 투자 규모 확대', '- 세부 예산 미정', '① 공동연구 제안', '기관 고유사업 중심']) assert.ok(hwpx.includes(expected), `HWPX text lacks ${expected}`);
  // Official KIST reports carry no citation markers or reference lists: [n] is removed and no list is printed.
  assert.ok(!/\[\d\]/.test(hwpx) && !hwpx.includes('Fact Sheet'), 'no citations unless printReferences');

  const hwpFile = filed(parsed.deliverables[1]!.fileId);
  // pyhwp's hwp5txt looks up its XSL through pkg_resources, which current setuptools no longer provides; hiding it selects pyhwp's own fallback.
  const hwpText = run(hwpPython!, "import sys\nsys.modules['pkg_resources'] = None\nfrom hwp5.hwp5txt import main\nsys.argv = ['hwp5txt', sys.argv[1]]\nmain()", hwpFile);
  for (const expected of ['□ 정책 개요', '- 세부 예산 미정']) assert.ok(hwpText.includes(expected), `hwp5txt output lacks ${expected}`);
  const hwpXml = run(hwpPython!, "import sys\nfrom hwp5.hwp5proc import main\nsys.argv = ['hwp5proc', 'xml', sys.argv[1]]\nmain()", hwpFile);
  // hwp5proc splits text runs by script (ko/en), so check the Hangul part of the title.
  assert.ok(hwpXml.includes('정책 동향과 대응 방향'), 'HWP title (in the title band)');
  assert.ok(hwpXml.includes('기관 고유사업 중심'), 'HWP table cell text');

  const printed = body(await f.call({ ...input, printReferences: true })) as { deliverables: { fileId: string; name: string }[] };
  assert.deepEqual(printed.deliverables.map(file => file.name), ['physical-ai-대응.hwpx', 'physical-ai-대응.hwp'], 'same name again');
  assert.equal(f.registry.file(parsed.deliverables[0]!.fileId)!.role, 'previous', 'the earlier version moves to the previous versions');
  const withRefs = filed(printed.deliverables[0]!.fileId);
  for (const expected of ['대규모 투자 예고[1]', '참고 자료', '“Fact Sheet”', BLOCKED_TAG]) assert.ok(plain(withRefs).includes(expected), `printed references lack ${expected}`);
  const section = run(hwpPython!, "import sys, zipfile\nprint(zipfile.ZipFile(sys.argv[1]).read('Contents/section0.xml').decode())", withRefs);
  assert.ok(section.includes('<hp:stringParam name="Path">https://www.example.gov/fact-sheet</hp:stringParam>'), 'reference hyperlink target');
});
