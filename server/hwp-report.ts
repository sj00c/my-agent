// Built-in `hwp_report` bot tool: writes a Korean report (개조식 bullets, tables, 요약 box, 참고문헌) as HWPX and HWP 5.0
// files into <workspace>/reports/. Every reference is checked through the source verifier first, so a report never cites
// a page that does not exist; citation markers like [1] must point at a listed reference.
import { spawn } from 'node:child_process';
import { closeSync, constants, readdirSync, writeSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { FeatureError, requireSession, type FeatureContext, type FeatureService, type LocalTool, type ToolResult } from './feature-context.js';
import { openWorkspaceFileSync, scratchDir } from './files.js';
import { isPackagedApp, resourcePath } from './resources.js';
import { HWP_BUILDER_SCRIPT } from './hwp-report/builder.js';
import type { SourceCheck, SourceTier } from './source-check.js';

export type ReferenceVerifier = (input: { url: string; title?: string }, options?: { signal?: AbortSignal }) => Promise<SourceCheck>;
export interface HwpReportOptions {
  verify: ReferenceVerifier;
  /**
   * Goal gate: the report text is judged against the bot's current goal (goal_set) before anything else is checked;
   * `ok: false` refuses the call with `error` and the judgement.
   */
  goalGate?: (sessionId: string, work: string, signal: AbortSignal) => Promise<{ ok: boolean; error?: string; goal?: unknown; check?: unknown }>;
  /** Python with python-hwpx; otherwise the first of DEFAULT_PYTHONS that can `import hwpx`. */
  python?: string;
  /** KIST form (HWPX) supplying page setup, the title band and the table frame; DEFAULT_TEMPLATE otherwise. */
  template?: string;
  /** Style profile (JSON): fonts, sizes, spacing, level indents, citation policy; DEFAULT_STYLE otherwise. */
  style?: string;
}

/**
 * The KIST form: page setup, the title band table and the data-table frame (borders, fills) of an official KIST 개조식
 * document, placeholder text only. Text styles come from DEFAULT_STYLE, not from this file.
 */
export const DEFAULT_TEMPLATE = resourcePath('server', 'hwp-report', 'kist-report.hwpx');
/** The KIST 개조식 style profile: page margins, fonts, one entry per paragraph role, glyph advances, citation policy. */
export const DEFAULT_STYLE = resourcePath('server', 'hwp-report', 'kist-style.json');

/** The report as plain text (title, blocks, references) for the goal gate. */
export function reportPlainText(report: HwpReportInput): string {
  const bullets = (items: readonly BulletItem[], depth: number): string[] => items.flatMap(item => typeof item === 'string'
    ? [`${'  '.repeat(depth)}- ${item}`]
    : [`${'  '.repeat(depth)}- ${item.text}`, ...bullets(item.children ?? [], depth + 1)]);
  const lines = [report.title, ...(report.subtitle ? [report.subtitle] : []), ''];
  for (const block of report.blocks) {
    if (block.type === 'heading') lines.push('', `${'#'.repeat(block.level)} ${block.text}`);
    else if (block.type === 'paragraph' || block.type === 'quote') lines.push(block.text);
    else if (block.type === 'bullets' || block.type === 'numbered') lines.push(...bullets(block.items, 0));
    else if (block.type === 'table') lines.push(...(block.caption ? [block.caption] : []), block.headers.join(' | '), ...block.rows.map(row => row.join(' | ')));
    else if (block.type === 'summary_box') lines.push(`[${block.title ?? '요약'}]`, ...bullets(block.items, 0));
  }
  if (report.references.length) lines.push('', '참고문헌', ...report.references.map((reference, index) => `[${index + 1}] ${reference.title}${reference.publisher ? `, ${reference.publisher}` : ''}${reference.date ? `, ${reference.date}` : ''} ${reference.url}`));
  return lines.join('\n');
}

/** The Windows `py` launcher: probed with -3 and replaced by the interpreter it starts (sys.executable). */
export const PY_LAUNCHER = 'py';
function listDir(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}
/**
 * Interpreters tried, in order, for python-hwpx. macOS: python.org, Homebrew, the system Python. Windows: the packaged
 * app's own Python (resources python\python.exe, every engine dependency preinstalled by desktop/package.mjs), then
 * python.org per-user installs (%LOCALAPPDATA%\Programs\Python\Python3XX) and all-users installs (Program Files),
 * newest first and 64-bit before 32-bit, then the `py` launcher and `python` on PATH (incl. the Microsoft Store Python).
 */
export function defaultPythons(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, list: (dir: string) => string[] = listDir): string[] {
  if (platform !== 'win32') return ['/usr/local/bin/python3', '/opt/homebrew/bin/python3', '/usr/bin/python3'];
  const installs = (root: string | undefined) => root
    ? list(root).flatMap(name => {
      const match = /^Python3(\d+)(-32)?$/i.exec(name);
      return match ? [{ name, minor: Number(match[1]), x86: match[2] ? 1 : 0 }] : [];
    }).sort((a, b) => b.minor - a.minor || a.x86 - b.x86).map(({ name }) => path.win32.join(root, name, 'python.exe'))
    : [];
  const local = env.LOCALAPPDATA || (env.USERPROFILE ? path.win32.join(env.USERPROFILE, 'AppData', 'Local') : undefined);
  return [...new Set([
    // resourcePath('python', 'python.exe') of that environment.
    ...(isPackagedApp(env) ? [path.win32.join(path.win32.resolve(env.MYBOT_RESOURCES_DIR!), 'python', 'python.exe')] : []),
    ...installs(local && path.win32.join(local, 'Programs', 'Python')),
    ...installs(env.ProgramFiles), ...installs(env['ProgramFiles(x86)']),
    PY_LAUNCHER, 'python',
  ])];
}
export const DEFAULT_PYTHONS: readonly string[] = defaultPythons();
export const REPORTS_DIR = 'reports';
export const UNVERIFIED_TAG = '[미확인]';
export const BLOCKED_TAG = '[접근 제한·수동 확인 필요]';
const FORMATS = ['hwpx', 'hwp'] as const;
type ReportFormat = typeof FORMATS[number];
const FAILING_VERDICTS: ReadonlySet<SourceCheck['verdict']> = new Set(['not_found', 'unreachable', 'title_mismatch', 'quote_not_found']);
const VERIFY_CONCURRENCY = 4;
const BUILD_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 30_000;
const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_TEXT = 20_000;
const MAX_LINE = 500;
const MAX_BLOCKS = 500;
const MAX_ITEMS = 200;
const MAX_DEPTH = 4;
const MAX_TABLE_COLS = 20;
const MAX_TABLE_ROWS = 500;
const MAX_REFERENCES = 100;
const MAX_FILENAME = 80;

export type BulletItem = string | { text: string; children?: BulletItem[] };
export type ReportBlock =
  | { type: 'heading'; text: string; level: 1 | 2 | 3 }
  | { type: 'paragraph'; text: string }
  | { type: 'bullets'; items: BulletItem[] }
  | { type: 'numbered'; items: BulletItem[] }
  | { type: 'table'; headers: string[]; rows: string[][]; caption?: string }
  | { type: 'quote'; text: string }
  | { type: 'summary_box'; title?: string; items: string[] }
  | { type: 'page_break' };
export interface ReportReference { title: string; url: string; publisher?: string; date?: string }
export interface HwpReportInput {
  filename: string;
  title: string;
  subtitle?: string;
  organization?: string;
  author?: string;
  date: string;
  formats: ReportFormat[];
  blocks: ReportBlock[];
  references: ReportReference[];
  allowUnverified: boolean;
  /** Print [n] markers and a 참고 자료 section; KIST reports normally carry neither (sources are verified either way). */
  printReferences: boolean;
}
export interface ReferenceVerdict {
  n: number; url: string; title: string;
  verdict: SourceCheck['verdict']; status: number | null; finalUrl: string | null; pageTitle: string | null;
  tier: SourceTier; tierLabel: string; note?: string;
  /** Tag written after the reference in the document, if any. */
  tag?: string;
}

const bad = (message: string): never => { throw new FeatureError(400, message); };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function text(value: unknown, field: string, max: number, required = true): string | undefined {
  if (value === undefined || value === null || value === '') return required ? bad(`${field} is required.`) : undefined;
  if (typeof value !== 'string') return bad(`${field} must be a string.`);
  const clean = value.replace(CONTROL, '').trim();
  if (!clean) return required ? bad(`${field} is required.`) : undefined;
  if (clean.length > max) return bad(`${field} must be at most ${max} characters.`);
  return clean;
}
const line = (value: unknown, field: string, max = MAX_LINE) => text(value, field, max)!.replace(/\s*\n\s*/g, ' ');
const optionalLine = (value: unknown, field: string, max = MAX_LINE) => text(value, field, max, false)?.replace(/\s*\n\s*/g, ' ');
function list(value: unknown, field: string, max: number, min = 1): unknown[] {
  if (!Array.isArray(value)) return bad(`${field} must be an array.`);
  if (value.length < min || value.length > max) return bad(`${field} must have ${min}–${max} entries.`);
  return value;
}

/** A safe workspace file stem: letters, digits, '-', '_' and '.', at most 80 characters, no extension. */
export function reportFilename(raw: unknown): string {
  if (typeof raw !== 'string') return bad('filename must be a string.');
  const stem = raw.normalize('NFC').trim().replace(/\.(hwpx?|HWPX?)$/, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/-{2,}/g, '-').replace(/^[-._]+|[-._]+$/g, '');
  const cut = [...stem].slice(0, MAX_FILENAME).join('').replace(/[-._]+$/, '');
  return cut || bad('filename must contain letters or digits.');
}

/** Today's date in Korea, written the way Korean reports do: "2026. 11. 2.". */
export function koreanDate(now = new Date()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(now).map(part => [part.type, part.value]));
  return `${parts.year}. ${parts.month}. ${parts.day}.`;
}

function bulletItems(value: unknown, field: string, depth: number): BulletItem[] {
  if (depth > MAX_DEPTH) return bad(`${field}: bullets nest at most ${MAX_DEPTH} levels.`);
  return list(value, field, MAX_ITEMS).map((item, index): BulletItem => {
    const name = `${field}[${index}]`;
    if (typeof item === 'string') return line(item, name, MAX_TEXT);
    if (!isRecord(item)) return bad(`${name} must be a string or {text, children}.`);
    const textValue = line(item.text, `${name}.text`, MAX_TEXT);
    if (item.children === undefined || (Array.isArray(item.children) && item.children.length === 0)) return textValue;
    return { text: textValue, children: bulletItems(item.children, `${name}.children`, depth + 1) };
  });
}

function block(value: unknown, index: number): ReportBlock {
  const field = `blocks[${index}]`;
  if (!isRecord(value)) return bad(`${field} must be an object.`);
  switch (value.type) {
    case 'heading': {
      const level = value.level ?? 1;
      if (level !== 1 && level !== 2 && level !== 3) return bad(`${field}.level must be 1, 2 or 3.`);
      return { type: 'heading', text: line(value.text, `${field}.text`), level };
    }
    case 'paragraph': return { type: 'paragraph', text: text(value.text, `${field}.text`, MAX_TEXT)! };
    case 'quote': return { type: 'quote', text: text(value.text, `${field}.text`, MAX_TEXT)! };
    case 'bullets': case 'numbered': return { type: value.type, items: bulletItems(value.items, `${field}.items`, 1) };
    case 'table': {
      const headers = value.headers === undefined ? [] : list(value.headers, `${field}.headers`, MAX_TABLE_COLS, 0).map((cell, c) => optionalLine(cell, `${field}.headers[${c}]`) ?? '');
      const rows = list(value.rows, `${field}.rows`, MAX_TABLE_ROWS).map((row, r) => list(row, `${field}.rows[${r}]`, MAX_TABLE_COLS)
        .map((cell, c) => typeof cell === 'number' ? String(cell) : text(cell, `${field}.rows[${r}][${c}]`, 2000, false) ?? ''));
      const caption = optionalLine(value.caption, `${field}.caption`);
      return { type: 'table', headers, rows, ...(caption ? { caption } : {}) };
    }
    case 'summary_box': {
      const title = optionalLine(value.title, `${field}.title`, 100);
      return { type: 'summary_box', ...(title ? { title } : {}), items: list(value.items, `${field}.items`, MAX_ITEMS).map((item, i) => line(item, `${field}.items[${i}]`, MAX_TEXT)) };
    }
    case 'page_break': return { type: 'page_break' };
    default: return bad(`${field}.type must be heading, paragraph, bullets, numbered, table, quote, summary_box or page_break.`);
  }
}

function reference(value: unknown, index: number): ReportReference {
  const field = `references[${index}]`;
  if (!isRecord(value)) return bad(`${field} must be an object.`);
  const url = line(value.url, `${field}.url`, 2000);
  let parsed: URL;
  try { parsed = new URL(url); } catch { return bad(`${field}.url is not a valid URL.`); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return bad(`${field}.url must be http(s).`);
  if (parsed.username || parsed.password) return bad(`${field}.url must not contain credentials.`);
  const publisher = optionalLine(value.publisher, `${field}.publisher`, 200);
  const date = optionalLine(value.date, `${field}.date`, 50);
  return { title: line(value.title, `${field}.title`), url: parsed.href, ...(publisher ? { publisher } : {}), ...(date ? { date } : {}) };
}

/** Validates raw tool input; throws FeatureError(400) on bad input. */
export function parseHwpReportInput(input: Record<string, unknown>, now = new Date()): HwpReportInput {
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES) bad('Report input must be at most 1 MB.');
  const formats = input.formats === undefined ? [...FORMATS] : list(input.formats, 'formats', 2).map(format =>
    FORMATS.find(item => item === format) ?? bad('formats may only contain "hwpx" and "hwp".'));
  if (input.allowUnverified !== undefined && typeof input.allowUnverified !== 'boolean') bad('allowUnverified must be a boolean.');
  const optional = (key: string, max = 200) => { const value = optionalLine(input[key], key, max); return value ? { [key]: value } : {}; };
  return {
    filename: reportFilename(input.filename),
    title: line(input.title, 'title', 200),
    ...optional('subtitle', 300), ...optional('organization'), ...optional('author'),
    date: optionalLine(input.date, 'date', 50) ?? koreanDate(now),
    formats: [...new Set(formats)],
    blocks: input.blocks === undefined ? [] : list(input.blocks, 'blocks', MAX_BLOCKS, 0).map(block),
    references: input.references === undefined ? [] : list(input.references, 'references', MAX_REFERENCES, 0).map(reference),
    allowUnverified: input.allowUnverified === true,
    printReferences: input.printReferences === true,
  };
}

function reportTexts(report: HwpReportInput): string[] {
  const texts = [report.title, report.subtitle ?? ''];
  const items = (values: BulletItem[]): void => { for (const item of values) if (typeof item === 'string') texts.push(item); else { texts.push(item.text); items(item.children ?? []); } };
  for (const entry of report.blocks) {
    if (entry.type === 'heading' || entry.type === 'paragraph' || entry.type === 'quote') texts.push(entry.text);
    else if (entry.type === 'bullets' || entry.type === 'numbered') items(entry.items);
    else if (entry.type === 'table') texts.push(entry.caption ?? '', ...entry.headers, ...entry.rows.flat());
    else if (entry.type === 'summary_box') texts.push(entry.title ?? '', ...entry.items);
  }
  return texts;
}

/** Reference numbers cited as [1], [1, 3] or [2-4] anywhere in the report text. */
export function citedNumbers(report: HwpReportInput): Set<number> {
  const cited = new Set<number>();
  for (const value of reportTexts(report)) {
    for (const match of value.matchAll(/\[(\d{1,3}(?:\s*[,\-–]\s*\d{1,3})*)\]/g)) {
      for (const part of match[1]!.split(/\s*,\s*/)) {
        const [from, to = from] = part.split(/\s*[-–]\s*/).map(Number) as [number, number?];
        for (let n = from; n <= Math.min(to, from + MAX_REFERENCES); n++) cited.add(n);
      }
    }
  }
  return cited;
}

/** Runs the verifier for every reference (at most 4 at once); a verifier failure counts as unreachable. */
export async function verifyReferences(references: readonly ReportReference[], verify: ReferenceVerifier, allowUnverified: boolean, signal?: AbortSignal): Promise<ReferenceVerdict[]> {
  const results: ReferenceVerdict[] = new Array(references.length);
  let next = 0;
  const worker = async () => {
    while (next < references.length) {
      const index = next++;
      const ref = references[index]!;
      signal?.throwIfAborted();
      let check: SourceCheck;
      try { check = await verify({ url: ref.url, title: ref.title }, { signal }); } catch (error) {
        signal?.throwIfAborted();
        check = { url: ref.url, finalUrl: null, status: null, verdict: 'unreachable', title: null, siteName: null, publishedAt: null, tier: 'other', tierLabel: '기타', note: `verifier failed: ${error instanceof Error ? error.message : String(error)}` };
      }
      const tag = check.verdict === 'blocked' ? BLOCKED_TAG : FAILING_VERDICTS.has(check.verdict) && allowUnverified ? UNVERIFIED_TAG : undefined;
      results[index] = {
        n: index + 1, url: ref.url, title: ref.title, verdict: check.verdict, status: check.status, finalUrl: check.finalUrl, pageTitle: check.title,
        tier: check.tier, tierLabel: check.tierLabel, ...(check.note ? { note: check.note } : {}), ...(tag ? { tag } : {}),
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(VERIFY_CONCURRENCY, references.length) }, worker));
  return results;
}

/** The interpreter to use when `python` can import python-hwpx (the `py` launcher resolves to its python.exe). */
function probePython(python: string): Promise<string | undefined> {
  const { promise, resolve } = Promise.withResolvers<string | undefined>();
  const launcher = python === PY_LAUNCHER;
  const args = launcher ? ['-3', '-c', 'import hwpx.document, sys; print(sys.executable)'] : ['-c', 'import hwpx.document'];
  const child = spawn(python, args, { stdio: ['ignore', launcher ? 'pipe' : 'ignore', 'ignore'], env: pythonEnv(), timeout: PROBE_TIMEOUT_MS, windowsHide: true });
  let out = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
  child.on('error', () => resolve(undefined));
  child.on('close', code => resolve(code !== 0 ? undefined : launcher ? out.trim() || undefined : python));
  return promise;
}
export async function findHwpPython(candidates: readonly string[]): Promise<string | undefined> {
  for (const python of candidates) {
    const found = await probePython(python);
    if (found) return found;
  }
  return undefined;
}

/** How often availability checks re-probe after no interpreter was found. */
export const PYTHON_RETRY_MS = 30_000;
export interface PythonResolver {
  /** The interpreter; probes again when the last probe found none (a setup step may have installed Python since). */
  resolve(): Promise<string | undefined>;
  /** Without waiting: the interpreter, null while probing, undefined when none was found (re-probes in the background at most every PYTHON_RETRY_MS). */
  current(): string | undefined | null;
}
/** A feature's python-hwpx interpreter, probed from creation on; a found interpreter is kept. */
export function pythonResolver(candidates: readonly string[], find: (candidates: readonly string[]) => Promise<string | undefined> = findHwpPython, now: () => number = Date.now): PythonResolver {
  let found: string | undefined;
  let probing: Promise<string | undefined> | undefined;
  let failedAt = -Infinity;
  const probe = () => probing ??= find(candidates).catch(() => undefined).then(result => {
    found = result;
    probing = undefined;
    if (!result) failedAt = now();
    return result;
  });
  void probe();
  return {
    resolve: async () => found ?? probe(),
    current: () => {
      if (found) return found;
      if (!probing && now() - failedAt >= PYTHON_RETRY_MS) void probe();
      return probing ? null : undefined;
    },
  };
}

/** What Python (and COM, for previews) needs on Windows: start-up, %LOCALAPPDATA% caches, Program Files font folders. */
const WINDOWS_ENV = [
  'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
] as const;

export function pythonEnv(platform: NodeJS.Platform = process.platform, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' };
  for (const key of ['PATH', 'HOME', 'TMPDIR'] as const) if (source[key]) env[key] = source[key];
  if (platform === 'win32') {
    // Windows variable names are case-insensitive ("Path", "ProgramFiles(x86)").
    const upper = new Map(Object.entries(source).map(([key, value]) => [key.toUpperCase(), value]));
    for (const key of ['PATH', ...WINDOWS_ENV]) if (upper.get(key)) env[key] = upper.get(key);
    env.PYTHONUTF8 = '1';
  }
  return env;
}

/** The document spec the Python builder reads (references carry their number and verification tag). */
export function builderSpec(report: HwpReportInput, verdicts: readonly ReferenceVerdict[]): Record<string, unknown> {
  return {
    title: report.title, subtitle: report.subtitle, organization: report.organization, author: report.author, date: report.date,
    blocks: report.blocks, printReferences: report.printReferences,
    references: report.references.map((ref, index) => ({ n: index + 1, ...ref, ...(verdicts[index]?.tag ? { tag: verdicts[index]!.tag } : {}) })),
  };
}

/** Runs the embedded builder on `template` (KIST HWPX form) with `style` (JSON profile); `outputs` are absolute .hwpx/.hwp paths. */
export function buildHwpDocuments(python: string, template: string, style: string, spec: Record<string, unknown>, outputs: readonly string[], signal?: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const child = spawn(python, ['-c', HWP_BUILDER_SCRIPT, template, style, ...outputs], { stdio: ['pipe', 'pipe', 'pipe'], env: pythonEnv(), timeout: BUILD_TIMEOUT_MS, signal, windowsHide: true });
  let stderr = '';
  child.stdout.resume();
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < 16_384) stderr += chunk; });
  child.on('error', error => reject(signal?.aborted ? signal.reason : new FeatureError(500, `HWP builder could not start: ${error.message}`)));
  child.on('close', (code, killed) => {
    if (code === 0) return resolve();
    if (signal?.aborted) return reject(signal.reason);
    const message = stderr.trim().split('\n').filter(Boolean).slice(-3).join(' ') || (killed ? `stopped (${killed})` : `exit code ${code}`);
    reject(new FeatureError(500, `HWP 문서 생성에 실패했습니다: ${message}`));
  });
  child.stdin.on('error', () => { /* reported through close */ });
  child.stdin.end(JSON.stringify(spec));
  return promise;
}

export interface SavedReportFile { path: string; format: string; size: number }

/**
 * Writes the built files to <root>/<dir>/<stem>[-N].<ext> with one shared suffix, never replacing an existing file
 * (exclusive create) and never following a symlinked folder out of the workspace.
 */
export async function saveReportFiles(root: string, stem: string, files: readonly { format: string; bytes: Buffer }[], folder = REPORTS_DIR): Promise<SavedReportFile[]> {
  const base = await realpath(root);
  const dir = path.join(base, folder);
  try { await mkdir(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  if (!(await lstat(dir)).isDirectory()) throw new FeatureError(409, `${folder} in the workspace is not a folder.`);
  const exists = async (name: string) => { try { await lstat(path.join(dir, name)); return true; } catch { return false; } };
  for (let attempt = 1; attempt <= 1000; attempt++) {
    const name = attempt === 1 ? stem : `${stem}-${attempt}`;
    const targets = files.map(file => ({ ...file, relative: `${folder}/${name}.${file.format}` }));
    if ((await Promise.all(targets.map(target => exists(path.basename(target.relative))))).some(Boolean)) continue;
    const opened: { fd: number; relative: string }[] = [];
    try {
      for (const target of targets) opened.push({ fd: openWorkspaceFileSync(base, target.relative, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644), relative: target.relative });
    } catch (error) {
      for (const { fd, relative } of opened) { closeSync(fd); await rm(path.join(base, relative), { force: true }); }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw new FeatureError(409, `Could not create ${folder}/${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const [index, { fd }] of opened.entries()) {
      try {
        const bytes = targets[index]!.bytes;
        let offset = 0;
        while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset, offset);
      } finally { closeSync(fd); }
    }
    return targets.map(target => ({ path: target.relative, format: target.format, size: target.bytes.length }));
  }
  throw new FeatureError(409, `Too many reports named ${stem}.`);
}

const json = (value: unknown, isError = false): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

export function installHwpReport(context: FeatureContext, options: HwpReportOptions): FeatureService {
  const python = pythonResolver(options.python ? [options.python] : DEFAULT_PYTHONS);
  const tool: LocalTool = {
    name: 'hwp_report',
    title: '한글(HWP) 보고서 작성',
    risk: 'read',
    available: () => python.current() !== undefined,
    description: 'Write a Korean report document (한글 HWPX and HWP files) into the workspace folder reports/ — use it when the user wants a report/검토 보고서/동향 보고 as a 한글 file. '
      + 'Research first (web_search, then read the actual pages), and cite ONLY pages you actually opened: every reference URL is fetched and checked before writing; references that do not exist, cannot be reached or whose title does not match the page make the call fail with the list to fix or drop (allowUnverified:true writes them tagged [미확인] instead — avoid). '
      + 'Prefer authoritative sources (government/official, research institutes, papers, major news) and give each reference the real page title. Pass every source you relied on in references: they are verified even when not printed. '
      + 'Layout is the KIST 개조식 style (profile kist-style.json; you only supply text): title band with "(날짜, 부서)" under it; level-1 headings are numbered "1. / 2." automatically (give heading text without numbers); level-2 headings render as a bold □ line; bullets render □ → ○ → - → · by nesting, with wrapped lines aligned under the text; numbered items render ①②③; notes go in a paragraph starting with "※", remarks with "*"; table first column is the label column. '
      + 'Write concise 개조식 noun-ending phrases (…함, …임, …필요), one idea per item. Citations: official KIST reports carry no [n] markers or reference lists, so by default [n] markers are removed and no list is printed; set printReferences:true only when the requester asks for sources in the document (then [n] must match the references, listed under "참고 자료" with links). If a fact needs attribution in the text, write it plainly (e.g. "※ 출처: 기관명(날짜)"). '
      + 'Goal gate: set the goal first with goal_set; the report is judged against it and refused (nothing written) if it drifts from the request or leaves an acceptance criterion unmet. '
      + 'Never overwrites: an existing name gets -2, -3…. Returns the file paths, sizes, the goal check and each reference\'s verification verdict and source tier.',
    inputSchema: {
      type: 'object', required: ['filename', 'title', 'blocks'], additionalProperties: false, properties: {
        filename: { type: 'string', maxLength: MAX_FILENAME, description: 'File name without extension; letters, digits, - _ . only (e.g. "2026-업무개선-계획").' },
        title: { type: 'string', maxLength: 200, description: '보고서 제목.' },
        subtitle: { type: 'string', maxLength: 300 },
        organization: { type: 'string', maxLength: 200, description: '작성 부서/기관.' },
        author: { type: 'string', maxLength: 200 },
        date: { type: 'string', maxLength: 50, description: 'Default: today in Korea as "YYYY. M. D.".' },
        formats: { type: 'array', items: { type: 'string', enum: [...FORMATS] }, minItems: 1, maxItems: 2, description: 'Default ["hwpx","hwp"].' },
        blocks: {
          type: 'array', maxItems: MAX_BLOCKS, description: 'Document body in order.',
          items: {
            type: 'object', required: ['type'], properties: {
              type: { type: 'string', enum: ['heading', 'paragraph', 'bullets', 'numbered', 'table', 'quote', 'summary_box', 'page_break'] },
              text: { type: 'string', description: 'heading / paragraph / quote text.' },
              level: { type: 'integer', minimum: 1, maximum: 3, description: 'heading level.' },
              items: {
                type: 'array', maxItems: MAX_ITEMS,
                description: 'bullets/numbered: strings or {text, children:[…]} nested up to 4 levels (□ ○ - · / 1. 가. 1) 가)). summary_box: strings.',
                items: { anyOf: [{ type: 'string' }, { type: 'object', required: ['text'], properties: { text: { type: 'string' }, children: { type: 'array', items: {} } } }] },
              },
              headers: { type: 'array', items: { type: 'string' }, maxItems: MAX_TABLE_COLS, description: 'table header row (shaded).' },
              rows: { type: 'array', items: { type: 'array', items: { type: 'string' }, maxItems: MAX_TABLE_COLS }, maxItems: MAX_TABLE_ROWS, description: 'table body rows.' },
              caption: { type: 'string', description: 'table caption shown above it, e.g. "< 표 1 > 분야별 비교".' },
              title: { type: 'string', description: 'summary_box title (default 요약).' },
            },
          },
        },
        references: {
          type: 'array', maxItems: MAX_REFERENCES, description: '참고문헌, numbered [1], [2]… in this order; each is verified before writing.',
          items: { type: 'object', required: ['title', 'url'], additionalProperties: false, properties: {
            title: { type: 'string', description: 'The page/document title as published.' },
            url: { type: 'string', description: 'The exact URL you opened.' },
            publisher: { type: 'string', description: 'Publishing organization or outlet.' },
            date: { type: 'string', description: 'Publication date.' },
          } },
        },
        allowUnverified: { type: 'boolean', description: 'Write references that failed verification, tagged [미확인]. Default false.' },
        printReferences: { type: 'boolean', description: 'Print inline [n] markers and a 참고 자료 list in the document. Default false: official KIST reports carry neither, so [n] markers are removed from the text (references are still verified and returned to you for your answer).' },
      },
    },
    async execute(raw, call) {
      requireSession(context, call.sessionId);
      const report = parseHwpReportInput(raw);
      const cited = citedNumbers(report);
      const dangling = [...cited].filter(n => n < 1 || n > report.references.length).sort((a, b) => a - b);
      if (report.printReferences && dangling.length) return json({ error: `Citation markers without a matching reference: ${dangling.map(n => `[${n}]`).join(', ')}. There are ${report.references.length} references; add the missing references or remove the markers. Nothing was written.` }, true);
      const goal = options.goalGate ? await options.goalGate(call.sessionId, reportPlainText(report), call.signal) : undefined;
      if (goal && !goal.ok) return json({ error: goal.error, goal: goal.goal, goalCheck: goal.check }, true);
      const verdicts = await verifyReferences(report.references, options.verify, report.allowUnverified, call.signal);
      const failed = verdicts.filter(item => FAILING_VERDICTS.has(item.verdict));
      if (failed.length && !report.allowUnverified) {
        return json({
          error: `Refused: ${failed.length} reference(s) could not be verified — fix the URL/title from the page you actually read, or drop them (and their [n] markers). Nothing was written.`,
          failed: failed.map(item => `[${item.n}] ${item.url} — ${item.verdict}${item.note ? ` (${item.note})` : ''}${item.pageTitle ? ` · page title: ${item.pageTitle}` : ''}`),
          references: verdicts,
        }, true);
      }
      const interpreter = await python.resolve();
      if (!interpreter) throw new FeatureError(503, `HWP 보고서를 만들려면 python-hwpx가 설치된 Python이 필요합니다 (확인한 경로: ${(options.python ? [options.python] : DEFAULT_PYTHONS).join(', ')}). 설치: python3 -m pip install python-hwpx`);
      const work = await scratchDir('mybot-hwp-');
      try {
        const outputs = report.formats.map(format => path.join(work, `report.${format}`));
        await buildHwpDocuments(interpreter, options.template ?? DEFAULT_TEMPLATE, options.style ?? DEFAULT_STYLE, builderSpec(report, verdicts), outputs, call.signal);
        const files = await Promise.all(report.formats.map(async (format, index) => ({ format, bytes: await readFile(outputs[index]!) })));
        call.signal.throwIfAborted();
        const saved = await saveReportFiles(context.store.workspace(call.sessionId), report.filename, files);
        context.changed('artifacts', call.sessionId);
        const uncited = verdicts.filter(item => !cited.has(item.n)).map(item => item.n);
        return json({
          files: saved,
          references: verdicts,
          ...(goal?.check ? { goalCheck: goal.check } : {}),
          ...(uncited.length ? { uncitedReferences: uncited } : {}),
          ...(failed.length ? { warning: `${failed.length} unverified reference(s) were written tagged ${UNVERIFIED_TAG}; tell the user.` } : {}),
          ...(verdicts.some(item => item.verdict === 'blocked') ? { blockedNote: `Pages that refused automated access are tagged ${BLOCKED_TAG}; the user should check them by hand.` } : {}),
        });
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  };
  if (context.tools.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`);
  context.tools.set(tool.name, tool);
  return { close() { context.tools.delete(tool.name); } };
}
