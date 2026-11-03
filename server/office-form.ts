// Built-in `office_inspect` / `office_fill` bot tools: fill a form someone sent (hwp, hwpx, pptx, xlsx) IN PLACE.
// Only the requested text changes; styles, fonts, cell sizes, merges, check boxes and page setup stay byte-identical, so
// the result opens the same in Hancom/PowerPoint/Excel on Mac and Windows as the form itself does. The Python engine
// (server/office-form/engine.py) verifies every fill with an independent reader, reports text that will not fit its
// cell, which fonts exist on Windows and Mac, and renders a preview with the real app (Hancom / PowerPoint / Excel).
import { spawn } from 'node:child_process';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FeatureError, requireSession, type FeatureContext, type FeatureService, type LocalTool, type ToolResult } from './feature-context.js';
import { FileAccessError, readWorkspaceFile, scratchDir } from './files.js';
import { DEFAULT_PYTHONS, pythonEnv, pythonResolver, reportFilename, saveReportFiles } from './hwp-report.js';
import { resourcePath } from './resources.js';

export const ENGINE = resourcePath('server', 'office-form', 'engine.py');
export const FORMS_DIR = 'forms';
const FORM_EXTENSIONS = ['hwp', 'hwpx', 'pptx', 'xlsx'] as const;
const MAX_FORM_BYTES = 60 * 1024 * 1024;
const MAX_EDITS = 400;
const MAX_EDIT_TEXT = 20_000;
const ENGINE_TIMEOUT_MS = 240_000;
const MAX_PREVIEWS = 6;
const MAX_OUTPUT_CHARS = 120_000;

export interface OfficeFormOptions {
  /** Goal gate (same as hwp_report): the filled text is judged against the bot's current goal before anything is written. */
  goalGate?: (sessionId: string, work: string, signal: AbortSignal) => Promise<{ ok: boolean; error?: string; goal?: unknown; check?: unknown }>;
  python?: string;
  /** Test seam: skip app renders (Hancom/PowerPoint/Excel). */
  preview?: boolean;
}

export type FormEdit =
  | { op: 'set'; id: string; text: string; plain?: boolean }
  | { op: 'insert_after'; id: string; text: string; like?: string; plain?: boolean }
  | { op: 'delete'; id: string }
  | { op: 'replace'; find: string; replace: string }
  | { op: 'check'; id: string; value: boolean; option?: string }
  | { op: 'tick'; id: string; option: string }
  | { op: 'add_slide'; like: string; after?: string; set?: Record<string, string> }
  | { op: 'delete_slide'; id: string };

const bad = (message: string): never => { throw new FeatureError(400, message); };
const str = (value: unknown, field: string, max: number, allowEmpty = false): string => {
  if (typeof value !== 'string') return bad(`${field} must be a string.`);
  const clean = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').replace(/\r\n?/g, '\n');
  if (!allowEmpty && !clean.trim()) return bad(`${field} must not be empty.`);
  if (clean.length > max) return bad(`${field} must be at most ${max} characters.`);
  return clean;
};
/** Optional `plain` (guide text → the document's black style); omitted means automatic. */
const plain = (raw: Record<string, unknown>, field: string): { plain?: boolean } => {
  if (raw.plain === undefined) return {};
  if (typeof raw.plain !== 'boolean') return bad(`${field}.plain must be true or false.`);
  return { plain: raw.plain };
};
/** Keys each op accepts; anything else is refused so a misremembered field (e.g. add_slide "text") is not silently ignored. */
const OP_KEYS: Record<FormEdit['op'], readonly string[]> = {
  set: ['id', 'text', 'plain'], insert_after: ['id', 'text', 'like', 'plain'], delete: ['id'], replace: ['find', 'replace'],
  check: ['id', 'value', 'option'], tick: ['id', 'option'], add_slide: ['like', 'after', 'set'], delete_slide: ['id'],
};

/** Validates the edit list; throws FeatureError(400). */
export function parseEdits(value: unknown): FormEdit[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_EDITS) return bad(`edits must be an array of 1–${MAX_EDITS} edits.`);
  return value.map((item: unknown, index): FormEdit => {
    const field = `edits[${index}]`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return bad(`${field} must be an object.`);
    const raw = item as Record<string, unknown>;
    const allowed = Object.hasOwn(OP_KEYS, String(raw.op)) ? OP_KEYS[raw.op as FormEdit['op']] : undefined;
    const unknown = allowed ? Object.keys(raw).filter(key => key !== 'op' && !allowed.includes(key)) : [];
    if (unknown.length) {
      const hint = raw.op === 'add_slide' ? ' Put the new slide\'s texts in set: {"<shape id of the like slide>": "text"} (ids from office_inspect, e.g. "sp2" title, "sp3" body).' : '';
      return bad(`${field} (${String(raw.op)}) does not take ${unknown.join(', ')}; it takes ${allowed!.join(', ')}.${hint}`);
    }
    const id = () => str(raw.id, `${field}.id`, 200);
    switch (raw.op) {
      case 'set': return { op: 'set', id: id(), text: str(raw.text, `${field}.text`, MAX_EDIT_TEXT, true), ...plain(raw, field) };
      case 'insert_after': return { op: 'insert_after', id: id(), text: str(raw.text, `${field}.text`, MAX_EDIT_TEXT), ...(raw.like === undefined ? {} : { like: str(raw.like, `${field}.like`, 200) }), ...plain(raw, field) };
      case 'delete': {
        const target = id();
        if (/^s\d+$/.test(target)) return bad(`${field}: "${target}" is a slide; remove slides with {"op":"delete_slide","id":"${target}"} (delete removes a paragraph).`);
        return { op: 'delete', id: target };
      }
      case 'replace': return { op: 'replace', find: str(raw.find, `${field}.find`, 500), replace: str(raw.replace, `${field}.replace`, MAX_EDIT_TEXT, true) };
      case 'check':
        if (typeof raw.value !== 'boolean') return bad(`${field}.value must be true or false.`);
        return { op: 'check', id: id(), value: raw.value, ...(raw.option === undefined ? {} : { option: str(raw.option, `${field}.option`, 200) }) };
      case 'tick': return { op: 'tick', id: id(), option: str(raw.option, `${field}.option`, 200) };
      case 'add_slide': {
        const set = raw.set === undefined ? undefined : typeof raw.set === 'object' && raw.set !== null && !Array.isArray(raw.set)
          ? Object.fromEntries(Object.entries(raw.set).map(([shape, text]) => [str(shape, `${field}.set key`, 100), str(text, `${field}.set.${shape}`, MAX_EDIT_TEXT, true)]))
          : bad(`${field}.set must map shape ids to text.`);
        return { op: 'add_slide', like: str(raw.like, `${field}.like`, 50), ...(raw.after === undefined ? {} : { after: str(raw.after, `${field}.after`, 50) }), ...(set ? { set } : {}) };
      }
      case 'delete_slide': return { op: 'delete_slide', id: id() };
      default: return bad(`${field}.op must be set, insert_after, delete, replace, check, tick, add_slide or delete_slide.`);
    }
  });
}

/** The text a fill puts into the document, for the goal gate. */
export function filledText(edits: readonly FormEdit[]): string {
  return edits.map(edit => {
    switch (edit.op) {
      case 'set': return `[${edit.id}] ${edit.text}`;
      case 'insert_after': return `[after ${edit.id}] ${edit.text}`;
      case 'replace': return `[replace "${edit.find}"] ${edit.replace}`;
      case 'check': return `[check ${edit.id}${edit.option ? ` ${edit.option}` : ''}] ${edit.value ? '✔' : '✘'}`;
      case 'tick': return `[tick ${edit.id}] ${edit.option}`;
      case 'delete': return `[delete ${edit.id}]`;
      case 'add_slide': return `[new slide like ${edit.like}] ${Object.values(edit.set ?? {}).join('\n')}`;
      case 'delete_slide': return `[delete slide ${edit.id}]`;
    }
  }).join('\n');
}

function extensionOf(relative: string): typeof FORM_EXTENSIONS[number] {
  const ext = path.extname(relative).slice(1).toLowerCase();
  return FORM_EXTENSIONS.find(item => item === ext) ?? bad(`Only ${FORM_EXTENSIONS.map(item => `.${item}`).join(', ')} forms are supported.`);
}

function runEngine(python: string, args: string[], input: string | null, signal: AbortSignal): Promise<Record<string, unknown>> {
  const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
  const child = spawn(python, [ENGINE, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: pythonEnv(), timeout: ENGINE_TIMEOUT_MS, signal, windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < 16_384) stderr += chunk; });
  child.on('error', reject);
  child.on('close', code => {
    if (code !== 0) { reject(new FeatureError(422, `양식 처리 실패: ${stderr.trim().split('\n').slice(-3).join(' ').slice(0, 800) || `exit ${code}`}`)); return; }
    try { resolve(JSON.parse(stdout) as Record<string, unknown>); } catch { reject(new FeatureError(502, '양식 엔진이 올바른 결과를 돌려주지 않았습니다.')); }
  });
  child.stdin.end(input ?? '');
  return promise;
}

const text = (value: unknown): ToolResult['content'][number] => {
  const body = JSON.stringify(value, null, 1);
  return { type: 'text', text: body.length > MAX_OUTPUT_CHARS ? `${body.slice(0, MAX_OUTPUT_CHARS)}\n…(truncated; use office_inspect ids/outline)` : body };
};

async function previewImages(dir: string): Promise<ToolResult['content']> {
  let names: string[] = [];
  try { names = (await readdir(dir)).filter(name => name.endsWith('.png')).sort().slice(0, MAX_PREVIEWS); } catch { return []; }
  return Promise.all(names.map(async name => ({ type: 'image' as const, data: (await readFile(path.join(dir, name))).toString('base64'), mimeType: 'image/png' })));
}

export function installOfficeForm(context: FeatureContext, options: OfficeFormOptions = {}): FeatureService {
  const python = pythonResolver(options.python ? [options.python] : DEFAULT_PYTHONS);
  const interpreter = async () => {
    const found = await python.resolve();
    if (!found) throw new FeatureError(503, `양식 채우기에는 python-hwpx가 설치된 Python이 필요합니다 (확인한 경로: ${(options.python ? [options.python] : DEFAULT_PYTHONS).join(', ')}).`);
    return found;
  };
  /** Copies the workspace form into a private temp dir (no symlink or path tricks reach the engine). */
  const stage = async (sessionId: string, relative: unknown) => {
    const name = str(relative, 'path', 500);
    const ext = extensionOf(name);
    let bytes: Buffer;
    try { bytes = readWorkspaceFile(context.store.workspace(sessionId), name, MAX_FORM_BYTES).bytes; }
    catch (error) { throw new FeatureError(404, error instanceof FileAccessError ? error.message : `작업 폴더에서 ${name}을(를) 찾지 못했습니다.`); }
    const work = await scratchDir('mybot-form-');
    const file = path.join(work, `form.${ext}`);
    await writeFile(file, bytes, { mode: 0o600 });
    return { work, file, ext, name };
  };

  const inspectTool: LocalTool = {
    name: 'office_inspect',
    title: '양식 구조 보기',
    risk: 'read',
    description: 'Read a form someone sent (hwp, hwpx, pptx or xlsx file in your workspace, e.g. a mail attachment saved by dooray_mail_read saveAttachments) before filling it with office_fill. '
      + 'Returns every fillable slot with a stable id (body paragraphs pN, table cells tK.rR.cC and their paragraphs, 누름틀 fields f:name, check boxes x:name, pptx shapes s2.sp5…, xlsx cells Sheet!B4), its current text, the label next to it, the cell size, the font, and whether it looks like a placeholder (○○, 기관명, (예시) …); '
      + 'an outline in reading order — [hdr] header cells and [deco] decorative/spacer cells are not answer cells, (caption) is a table title (tK.caption), [box] marks text-box paragraphs (bN.pK), {pic×n}/{rect×n} mark objects, and the parenthesised label is the row label / column header path; and fontCompat: whether each font of the form exists on Windows (system / Microsoft Office / Hancom) and on a Mac. '
      + 'Read the guidance text in the form (※ 작성 요령, (예시) …) — it is part of the request — and the /form skill (skills_use "form") for how forms are built and filled. preview:true also renders the first page(s) with the real app (Hancom / PowerPoint / Excel) so you can see the layout.',
    inputSchema: {
      type: 'object', required: ['path'], additionalProperties: false, properties: {
        path: { type: 'string', description: 'Workspace-relative path of the form.' },
        preview: { type: 'boolean', description: 'Also render the original with the real app (slower).' },
      },
    },
    async execute(raw, call) {
      requireSession(context, call.sessionId);
      const python = await interpreter();
      const staged = await stage(call.sessionId, raw.path);
      try {
        const result = await runEngine(python, ['inspect', staged.file], null, call.signal);
        const content: ToolResult['content'] = [text({ path: staged.name, ...result })];
        if (raw.preview === true && options.preview !== false) {
          const dir = path.join(staged.work, 'preview');
          const shown = await runEngine(python, ['preview', staged.file, dir], null, call.signal);
          content.push({ type: 'text', text: `미리보기: ${String(shown.note ?? '')}` }, ...await previewImages(dir));
        }
        return { content };
      } finally { await rm(staged.work, { recursive: true, force: true }); }
    },
  };

  const fillTool: LocalTool = {
    name: 'office_fill',
    title: '양식 채우기',
    risk: 'read',
    description: 'Fill a received form IN PLACE and save the result as a new file in forms/ (the original is never changed; existing names get -2, -3…). Call office_inspect first and use its ids. '
      + 'Edits (ids refer to the original inspect): {op:"set", id, text} replaces a paragraph/cell/field/shape text keeping its style ("\\n" = more paragraphs of the same style); '
      + '{op:"insert_after", id, text, like?} adds paragraph(s) styled like `like` (use the form\'s own example lines to keep its □/○/- levels); {op:"delete", id} removes a guide/example line; '
      + '{op:"replace", find, replace} for placeholders such as 기관명/○○○ everywhere — also the right op when only part of a line changes (e.g. a heading "□ Agent명" whose glyph and label have different styles: replace "Agent명", keep the rest); {op:"check", id:"x:…", value} ticks a check-box control; {op:"tick", id, option} turns the □ before an option into ■. '
      + 'Presentations (pptx): {op:"add_slide", like:"s2", after?:"s2"|"end", set?:{"sp3":"제목","sp4":"첫 항목\\n\\t하위 항목"}} clones a slide of the form (same layout and design; shape ids are those of `like`; a leading tab = one bullet level deeper), {op:"delete_slide", id} removes one; inspect lists each slide\'s layout and placeholders. Spreadsheets (xlsx): never put words (including [확인 필요]) into number/amount/date cells — leave them empty and list them, or formulas break. '
      + 'Guide text in blue/red/italic is replaced by the document\'s own black style of the same font (plain:"auto"; plain:false keeps it). One call writes one file; for several copies of a form (e.g. one per item), call once per copy with its own filename. '
      + 'Only text changes: fonts, sizes, cell sizes, merges, borders and page setup stay exactly as in the form, which keeps Mac/Windows compatibility identical to the original. Do not add references, notes or sections the form does not have; remove (예시)/작성 요령 lines the form says to delete. '
      + 'The result is verified with an independent reader (nothing is written if any edit fails). It reports fit: text that needs more lines than its cell holds (the row would grow and push the layout) — shorten it and fill again; fontCompat; and a preview image rendered by Hancom / PowerPoint / Excel — look at it before you report. '
      + 'Goal gate: in a goal-set turn the filled text is judged against the goal first. Never sends anything; the user reviews the file.',
    inputSchema: {
      type: 'object', required: ['path', 'edits'], additionalProperties: false, properties: {
        path: { type: 'string', description: 'Workspace-relative path of the form (hwp, hwpx, pptx, xlsx).' },
        filename: { type: 'string', description: 'Output file name without extension (default: the form name + "-작성"). The extension stays the form\'s.' },
        edits: {
          type: 'array', minItems: 1, maxItems: MAX_EDITS, items: {
            type: 'object', required: ['op'], properties: {
              op: { type: 'string', enum: ['set', 'insert_after', 'delete', 'replace', 'check', 'tick', 'add_slide', 'delete_slide'] },
              after: { type: 'string' }, set: { type: 'object', additionalProperties: { type: 'string' }, description: 'add_slide: shape id in the `like` slide → text.' },
              id: { type: 'string' }, text: { type: 'string' }, like: { type: 'string' },
              find: { type: 'string' }, replace: { type: 'string' }, value: { type: 'boolean' }, option: { type: 'string' },
              plain: { type: 'boolean', description: 'set/insert_after over blue/red/italic guide text: true forces the document\'s black style, false keeps the guide style; omit for automatic.' },
            },
          },
        },
        preview: { type: 'boolean', description: 'Render the filled file with the real app (default true, about 10 s). When filling several copies of one form, preview the first copy and pass false for the rest.' },
      },
    },
    async execute(raw, call) {
      requireSession(context, call.sessionId);
      const edits = parseEdits(raw.edits);
      const python = await interpreter();
      const goal = options.goalGate ? await options.goalGate(call.sessionId, filledText(edits), call.signal) : undefined;
      if (goal && !goal.ok) return { content: [text({ error: goal.error, goal: goal.goal, goalCheck: goal.check })], isError: true };
      const staged = await stage(call.sessionId, raw.path);
      try {
        const out = path.join(staged.work, `filled.${staged.ext}`);
        const dir = path.join(staged.work, 'preview');
        const wantPreview = raw.preview !== false && options.preview !== false;
        const result = await runEngine(python, ['fill', staged.file, out, ...(wantPreview ? ['--preview', dir] : [])], JSON.stringify({ edits }), call.signal);
        if (result.ok !== true) return { content: [text({ error: 'Nothing was written: fix the failed edits and fill again.', ...result })], isError: true };
        const stem = raw.filename === undefined ? reportFilename(`${path.basename(staged.name, path.extname(staged.name)).replace(/^mail-\d+-/, '')}-작성`) : reportFilename(raw.filename);
        call.signal.throwIfAborted();
        const [saved] = await saveReportFiles(context.store.workspace(call.sessionId), stem, [{ format: staged.ext, bytes: await readFile(out) }], FORMS_DIR);
        context.changed('artifacts', call.sessionId);
        const fit = Array.isArray(result.fit) ? result.fit as { overflow?: string }[] : [];
        const overflow = fit.filter(item => item.overflow);
        const preview = typeof result.preview === 'object' && result.preview !== null ? result.preview as { note?: string } : undefined;
        const summary = {
          file: saved, applied: result.applied, verify: result.verify, fit, fontCompat: result.fontCompat,
          ...(overflow.length ? { warning: `${overflow.length} slot(s) need more lines than their cell holds; shorten them (or confirm the layout change with the user) and fill again from the ORIGINAL form.` } : {}),
          ...(goal?.check ? { goalCheck: goal.check } : {}),
          ...(preview ? { preview: preview.note } : {}),
        };
        return { content: [text(summary), ...(wantPreview ? await previewImages(dir) : [])] };
      } finally { await rm(staged.work, { recursive: true, force: true }); }
    },
  };

  for (const tool of [inspectTool, fillTool]) {
    if (context.tools.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`);
    context.tools.set(tool.name, tool);
  }
  return { close() { context.tools.delete(inspectTool.name); context.tools.delete(fillTool.name); } };
}
