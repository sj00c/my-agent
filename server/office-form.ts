// Built-in `office_inspect` / `office_fill` bot tools: fill a form someone sent (hwp, hwpx, pptx, xlsx) IN PLACE.
// Only the requested text changes; styles, fonts, cell sizes, merges, check boxes and page setup stay byte-identical, so
// the result opens the same in Hancom/PowerPoint/Excel on Mac and Windows as the form itself does. The Python engine
// (server/office-form/engine.py) verifies every fill with an independent reader, reports text that will not fit its
// cell, which fonts exist on Windows and Mac, and renders a preview with the real app (Hancom / PowerPoint / Excel).
import { spawn } from 'node:child_process';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FeatureError, requireSession, type FeatureContext, type FeatureService, type LocalTool, type ToolResult } from './feature-context.js';
import { scratchDir } from './files.js';
import { DEFAULT_PYTHONS, pythonEnv, pythonResolver, reportFilename, type PythonResolver } from './hwp-report.js';
import { DELIVERABLE_REF } from '../shared/cabinet.js';
import { resourcePath } from './resources.js';
import { taskRegistry } from './tasks.js';

export const ENGINE = resourcePath('server', 'office-form', 'engine.py');
const FORM_EXTENSIONS = ['hwp', 'hwpx', 'pptx', 'xlsx'] as const;
const MAX_FORM_BYTES = 60 * 1024 * 1024;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_IMAGES = 30;
const MAX_IMAGE_MM = 1000;
const MAX_EDITS = 400;
const MAX_EDIT_TEXT = 20_000;
const ENGINE_TIMEOUT_MS = 240_000;
const MAX_PREVIEWS = 6;
const MAX_OUTPUT_CHARS = 40_000; // under the Claude Agent SDK's MCP result limit, which moves larger results out of reach

export interface OfficeFormOptions {
  resolver?: PythonResolver;
  python?: string;
  /** Test seam: skip app renders (Hancom/PowerPoint/Excel). */
  preview?: boolean;
}

export type FormEdit =
  | { op: 'set'; id: string; text: string; plain?: boolean; check?: boolean; note?: string }
  | { op: 'insert_after'; id: string; text: string; like?: string; plain?: boolean; check?: boolean; note?: string }
  | { op: 'delete'; id: string }
  | { op: 'replace'; find: string; replace: string }
  | { op: 'check'; id: string; value: boolean; option?: string }
  | { op: 'tick'; id: string; option: string }
  | { op: 'add_slide'; like: string; after?: string; set?: Record<string, string> }
  | { op: 'delete_slide'; id: string }
  | { op: 'image'; id: string; file: string; widthMm?: number; heightMm?: number };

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
/** HWP marks on written text: `check` colours it red (unsure, to be confirmed), `note` attaches a Hancom memo (its basis). */
const MAX_NOTE = 1000;
const marks = (raw: Record<string, unknown>, field: string): { check?: boolean; note?: string } => {
  if (raw.check !== undefined && typeof raw.check !== 'boolean') return bad(`${field}.check must be true or false.`);
  return { ...(raw.check === true ? { check: true } : {}), ...(raw.note === undefined ? {} : { note: str(raw.note, `${field}.note`, MAX_NOTE) }) };
};
/** Keys each op accepts; anything else is refused so a misremembered field (e.g. add_slide "text") is not silently ignored. */
const OP_KEYS: Record<FormEdit['op'], readonly string[]> = {
  set: ['id', 'text', 'plain', 'check', 'note'], insert_after: ['id', 'text', 'like', 'plain', 'check', 'note'], delete: ['id'], replace: ['find', 'replace'],
  check: ['id', 'value', 'option'], tick: ['id', 'option'], add_slide: ['like', 'after', 'set'], delete_slide: ['id'],
  image: ['id', 'file', 'widthMm', 'heightMm'],
};
const size = (value: unknown, field: string): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 5 || value > MAX_IMAGE_MM) return bad(`${field} must be a number of millimetres from 5 to ${MAX_IMAGE_MM}.`);
  return value;
};

/** Validates the edit list; throws FeatureError(400). */
/**
 * Most characters of inspect JSON one result may carry. The Claude Agent SDK moves a larger MCP result into a file only
 * its own host can read, so the bot would see nothing of a big form (a 60-page RFP is ~270k characters).
 */
export const MAX_INSPECT_CHARS = 20_000;

/** Whether slot/outline id `id` is `within` or inside it (t1 holds t1.r3.c0, not t10; Sheet1 holds Sheet1!B4). */
const inside = (id: string, within: string) => id === within || (id.startsWith(within) && /^[.!:]/.test(id.slice(within.length)));

/**
 * The inspect result one call returns, within MAX_INSPECT_CHARS: only the part `within` when given; when it is still
 * too large, a page of it — the outline (reading order, ids, labels, text; first page only, cut at half the budget) and
 * the slots from `offset` that fit, with nextOffset for the rest and the form's parts for reading the outline by part.
 */
export function boundInspect(result: Record<string, unknown>, within?: string, offset = 0): Record<string, unknown> {
  const chars = (value: unknown) => JSON.stringify(value).length;
  const allSlots = Array.isArray(result.slots) ? result.slots as { id: string }[] : [];
  const lineId = (line: string) => /^\s*\[([^\]]+)\]/.exec(line)?.[1] ?? '';
  const slots = within ? allSlots.filter(slot => inside(slot.id, within)) : allSlots;
  if (within && !slots.length) throw new FeatureError(400, `within ${JSON.stringify(within)}에 해당하는 칸이 없습니다. outline의 [id]를 쓰세요.`);
  const lines = (typeof result.outline === 'string' ? result.outline.split('\n') : []).filter(line => !within || inside(lineId(line), within));
  // The form-wide font lists come with the whole form or its first page only: a part or a later page would repeat them
  // on every call (each slot carries its own font).
  const { fonts: _fonts, fontCompat: _fontCompat, ...withoutFonts } = result;
  const whole = { ...(within || offset > 0 ? withoutFonts : result), ...(within ? { within } : {}), slots, outline: lines.join('\n') };
  if (offset === 0 && chars(whole) <= MAX_INSPECT_CHARS) return whole;
  const { slots: _slots, outline: _outline, ...rest } = whole;
  const page: Record<string, unknown> = { ...rest, truncated: true };
  let size = chars(rest) + 600;
  if (offset === 0) {
    const shown: string[] = [];
    for (const line of lines) {
      if (size + line.length + 3 > MAX_INSPECT_CHARS / 2) break;
      size += line.length + 3;
      shown.push(line);
    }
    page.outline = shown.join('\n');
    if (shown.length < lines.length) {
      const parts = new Map<string, number>();
      for (const slot of slots) {
        const key = within ? within + (/^[.!:][^.]*(?:\.c\d+)?/.exec(slot.id.slice(within.length))?.[0] ?? '') : slot.id.split(/[.!]/)[0]!;
        parts.set(key, (parts.get(key) ?? 0) + 1);
      }
      page.outlineCut = `The outline stops before [${lineId(lines[shown.length]!)}]. Read the rest part by part with within (parts below).`;
      if (parts.size <= 80) page.parts = [...parts].map(([id, count]) => ({ within: id, slots: count }));
      size += chars(page.outlineCut) + chars(page.parts ?? null);
    }
  }
  // Paged slots leave out empty fields (null, false), which are most of a slot.
  const lean = (slot: object) => Object.fromEntries(Object.entries(slot).filter(([, value]) => value !== null && value !== false));
  const picked: unknown[] = [];
  let next = Math.max(0, offset);
  for (; next < slots.length; next++) {
    const slot = lean(slots[next]!);
    const cost = chars(slot) + 2;
    if (picked.length && size + cost > MAX_INSPECT_CHARS) break;
    size += cost;
    picked.push(slot);
  }
  page.slots = picked;
  page.slotRange = { from: Math.max(0, offset), to: next, of: slots.length };
  if (next < slots.length) page.nextOffset = next;
  page.note = 'Too large for one result: this is one page. Call office_inspect again with the same path'
    + (within ? ` and within "${within}"` : '') + (next < slots.length ? ` and offset ${next} for the next slots` : '')
    + '. Read every part you fill before filling it.';
  return page;
}

export function parseEdits(value: unknown): FormEdit[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_EDITS) return bad(`edits must be an array of 1–${MAX_EDITS} edits.`);
  const edits = value.map((item: unknown, index): FormEdit => {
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
      case 'set': return { op: 'set', id: id(), text: str(raw.text, `${field}.text`, MAX_EDIT_TEXT, true), ...plain(raw, field), ...marks(raw, field) };
      case 'insert_after': return { op: 'insert_after', id: id(), text: str(raw.text, `${field}.text`, MAX_EDIT_TEXT), ...(raw.like === undefined ? {} : { like: str(raw.like, `${field}.like`, 200) }), ...plain(raw, field), ...marks(raw, field) };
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
      case 'image': {
        const widthMm = size(raw.widthMm, `${field}.widthMm`), heightMm = size(raw.heightMm, `${field}.heightMm`);
        return { op: 'image', id: id(), file: str(raw.file, `${field}.file`, 500), ...(widthMm === undefined ? {} : { widthMm }), ...(heightMm === undefined ? {} : { heightMm }) };
      }
      default: return bad(`${field}.op must be set, insert_after, delete, replace, check, tick, add_slide, delete_slide or image.`);
    }
  });
  if (edits.filter(edit => edit.op === 'image').length > MAX_IMAGES) return bad(`At most ${MAX_IMAGES} image edits per fill; put the rest in a second fill of the result.`);
  return edits;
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

/**
 * What each edit did, without what the bot already has or gets elsewhere: the text it sent (`lines`) and the cell
 * geometry and line spacing the engine reports for `fit`, whose result is returned on its own.
 */
const appliedSummary = (applied: unknown): unknown => Array.isArray(applied)
  ? applied.map(item => item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).filter(([key]) => !['lines', 'box', 'lineSpacing', 'charStyleId'].includes(key))) : item)
  : applied;
const text = (value: unknown): ToolResult['content'][number] => {
  // One line: the reader is a model, and indenting a slot list adds about a third to its size (fewer slots per page).
  const body = JSON.stringify(value);
  return { type: 'text', text: body.length > MAX_OUTPUT_CHARS ? `${body.slice(0, MAX_OUTPUT_CHARS)}\n…(truncated; use office_inspect ids/outline)` : body };
};

async function previewImages(dir: string): Promise<ToolResult['content']> {
  let names: string[] = [];
  try { names = (await readdir(dir)).filter(name => name.endsWith('.png')).sort().slice(0, MAX_PREVIEWS); } catch { return []; }
  return Promise.all(names.map(async name => ({ type: 'image' as const, data: (await readFile(path.join(dir, name))).toString('base64'), mimeType: 'image/png' })));
}

export function installOfficeForm(context: FeatureContext, options: OfficeFormOptions = {}): FeatureService {
  const python = options.resolver ?? pythonResolver(options.python ? [options.python] : DEFAULT_PYTHONS, undefined, undefined, () => context.changed('skills'));
  const interpreter = async () => {
    const found = await python.resolve();
    if (!found) throw new FeatureError(503, `양식 채우기에는 python-hwpx가 설치된 Python이 필요합니다 (확인한 경로: ${(options.python ? [options.python] : DEFAULT_PYTHONS).join(', ')}).`);
    return found;
  };
  /** Copies the form (workspace file or `deliverable:` ref) into a private temp dir (no symlink or path tricks reach the engine). */
  const stage = async (sessionId: string, relative: unknown) => {
    const input = str(relative, 'path', 500);
    const registry = taskRegistry(context.store);
    const { bytes, filename: name } = await registry.resolveOutgoing(sessionId, input, MAX_FORM_BYTES);
    const ext = extensionOf(name);
    if (ext === 'hwp' || ext === 'hwpx') registry.assertKoreanSource(sessionId, name, bytes);
    const work = await scratchDir('mybot-form-');
    const file = path.join(work, `form.${ext}`);
    await writeFile(file, bytes, { mode: 0o600 });
    return { work, file, ext, name, input, size: bytes.byteLength };
  };

  const inspectTool: LocalTool = {
    name: 'office_inspect',
    title: '양식 구조 보기',
    risk: 'read', opensFiles: true,
    available: () => python.current() !== undefined,
    probing: () => python.current() === null,
    description: 'Read a form someone sent (hwp, hwpx, pptx or xlsx: a workspace path such as a received attachment under in/…, or a `deliverable:<id>` ref) before filling it with office_fill. '
      + 'Returns every fillable slot with a stable id (body paragraphs pN, table cells tK.rR.cC and their paragraphs, 누름틀 fields f:name, check boxes x:name, pptx shapes s2.sp5…, xlsx cells Sheet!B4), its current text, the label next to it, the cell size, the font, and whether it looks like a placeholder (○○, 기관명, (예시) …); '
      + 'an outline in reading order — [hdr] header cells and [deco] decorative/spacer cells are not answer cells, (caption) is a table title (tK.caption), [box] marks text-box paragraphs (bN.pK), {pic×n}/{rect×n} mark objects, and the parenthesised label is the row label / column header path; and fontCompat: whether each font of the form exists on Windows (system / Microsoft Office / Hancom) and on a Mac (with the whole form or its first page, not repeated for a part or a later page). '
      + 'Read the guidance text in the form (※ 작성 요령, (예시) …); it is part of the request and governs how to fill the form. preview:true also renders the first page(s) with the real app (Hancom / PowerPoint / Excel) so you can see the layout.',
    inputSchema: {
      type: 'object', required: ['path'], additionalProperties: false, properties: {
        path: { type: 'string', description: 'Workspace-relative path of the form, or a `deliverable:<id>` ref.' },
        preview: { type: 'boolean', description: 'Also render the original with the real app (slower).' },
        within: { type: 'string', description: 'Only this part: a table, cell or slide id from the outline (e.g. "t1", "t1.r3.c0", "s2", "Sheet1"). A large form returns truncated:true with its parts; read each part you fill this way.' },
        offset: { type: 'integer', minimum: 0, description: 'Slot index to continue from, given as nextOffset by a truncated result.' },
      },
    },
    async execute(raw, call) {
      requireSession(context, call.sessionId);
      const python = await interpreter();
      const staged = await stage(call.sessionId, raw.path);
      try {
        const within = typeof raw.within === 'string' && raw.within.trim() ? raw.within.trim() : undefined;
        const offset = Number.isInteger(raw.offset) && Number(raw.offset) > 0 ? Number(raw.offset) : 0;
        const result = await runEngine(python, ['inspect', staged.file], null, call.signal);
        const content: ToolResult['content'] = [text({ path: staged.input, ...boundInspect(result, within, offset) })];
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
    risk: 'read', opensFiles: true, writesDeliverable: true,
    available: () => python.current() !== undefined,
    probing: () => python.current() === null,
    description: 'Fill a received form IN PLACE and file the result in the user\'s 서류함 output/<date>/ folder, linked to this request (the original is never changed; a same-named earlier result moves to its previous versions). Call office_inspect first and use its ids. '
      + 'Edits (ids refer to the original inspect): {op:"set", id, text} replaces a paragraph/cell/field/shape text keeping its style ("\\n" = more paragraphs of the same style); '
      + '{op:"insert_after", id, text, like?} adds paragraph(s) styled like `like` (use the form\'s own example lines to keep its □/○/- levels; to append at the end of the body use the paragraph marked sectionEnd, listed even when empty or after the last table); {op:"delete", id} removes a guide/example line; '
      + '{op:"replace", find, replace} for placeholders such as 기관명/○○○ everywhere — also the right op when only part of a line changes (e.g. a heading "□ Agent명" whose glyph and label have different styles: replace "Agent명", keep the rest); find may span character styles (the replacement takes the first one\'s), and a find that matches nothing fails the call; {op:"check", id:"x:…", value} ticks a check-box control; {op:"tick", id, option} turns the □ before an option into ■; '
      + 'HWPX forms: {op:"image", id, file, widthMm?, heightMm?} inserts a picture (a workspace path such as a received photo under in/…, or a `deliverable:<id>` ref; PNG, JPEG, GIF, BMP, and WebP/TIFF/HEIC converted, phone photos turned upright) like a character at the end of paragraph id, or in a new paragraph at the end of cell id; it is as wide as the cell allows (never enlarged) — give heightMm to keep a row from growing, inserting into a paragraph id keeps that paragraph, so to replace a placeholder line ("(영수증 등 삽입)") insert with the cell id and delete the placeholder line. '
      + 'Presentations (pptx): {op:"add_slide", like:"s2", after?:"s2"|"end", set?:{"sp3":"제목","sp4":"첫 항목\\n\\t하위 항목"}} clones a slide of the form (same layout and design; shape ids are those of `like`; a leading tab = one bullet level deeper), {op:"delete_slide", id} removes one; inspect lists each slide\'s layout and placeholders. Spreadsheets (xlsx): never put words into number/amount/date cells — leave them empty and list them, or formulas break. '
      + 'Guide text in blue/red/italic is replaced by the document\'s own black style of the same font (omit plain for automatic styling; plain:false keeps the guide style). One call writes one file; for several copies of a form (e.g. one per item), call once per copy with its own filename. '
      + 'Only text (and pictures you insert) changes: fonts, sizes, cell sizes, merges, borders and page setup stay exactly as in the form, which keeps Mac/Windows compatibility identical to the original. Do not add references, notes or sections the form does not have; remove (예시)/작성 요령 lines the form says to delete. '
      + 'HWP marks (outside the body): check:true writes the text in red, for your own judgment the user must confirm; note:"근거: …" attaches a Hancom memo beside it with the source it rests on (and "확인: …" for red text). Never write [확인 필요] or source notes into the body itself. '
      + 'The result is verified with an independent reader (nothing is written if any edit fails). It reports fit: text that needs more lines than its cell holds (the row would grow and push the layout) — shorten it and fill again; fontCompat, only when a font of the text you wrote is missing on Windows or on this computer; for HWP/HWPX hasScripts (the form stores a document script beyond the default Hancom declarations, which Hancom may ask to run); and a preview image rendered by Hancom / PowerPoint / Excel — look at it before you report. '
      + 'Never sends anything; the user reviews the file. The result is returned as deliverable.ref (`deliverable:<id>`): pass that ref to a send tool as the attachment, or to office_inspect/office_fill to continue from the result; the user finds the file in 서류함.',
    inputSchema: {
      type: 'object', required: ['path', 'edits'], additionalProperties: false, properties: {
        path: { type: 'string', description: 'Workspace-relative path of the form (hwp, hwpx, pptx, xlsx) or a `deliverable:<id>` ref.' },
        filename: { type: 'string', description: 'Output file name without extension (default: the form name + "-작성"). The extension stays the form\'s.' },
        edits: {
          type: 'array', minItems: 1, maxItems: MAX_EDITS, items: {
            type: 'object', required: ['op'], properties: {
              op: { type: 'string', enum: ['set', 'insert_after', 'delete', 'replace', 'check', 'tick', 'add_slide', 'delete_slide', 'image'] },
              after: { type: 'string' }, set: { type: 'object', additionalProperties: { type: 'string' }, description: 'add_slide: shape id in the `like` slide → text.' },
              id: { type: 'string' }, text: { type: 'string' }, like: { type: 'string' },
              find: { type: 'string' }, replace: { type: 'string' }, value: { type: 'boolean' }, option: { type: 'string' },
              file: { type: 'string', description: 'image: workspace path of the picture or a `deliverable:<id>` ref.' },
              widthMm: { type: 'number', description: 'image: width in mm (default: the cell or text width, at most the picture\'s own size).' },
              heightMm: { type: 'number', description: 'image: largest height in mm; the picture shrinks (keeping its proportions) to fit.' },
              plain: { type: 'boolean', description: 'set/insert_after over blue/red/italic guide text: true forces the document\'s black style, false keeps the guide style; omit for automatic.' },
              check: { type: 'boolean', description: 'HWP set/insert_after: write this text in red because it is your judgment, not a fact a source states; the user confirms it.' },
              note: { type: 'string', description: 'HWP set/insert_after: a Hancom memo beside the text with its basis ("근거: <file, page or mail and date>") and, for red text, what to confirm ("확인: …"). Not part of the body.' },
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
      const staged = await stage(call.sessionId, raw.path);
      if (staged.ext !== 'hwp' && edits.some(edit => 'check' in edit || 'note' in edit)) {
        await rm(staged.work, { recursive: true, force: true });
        return bad(`check and note (red text, memos) are made for HWP forms only; this form is ${staged.ext}. Fill without them and list each spot written on your own judgment, with its basis and what to confirm, for your user (dooray_messenger_to_me when Dooray is connected, and your report).`);
      }
      if (staged.ext !== 'hwpx' && edits.some(edit => edit.op === 'image')) {
        await rm(staged.work, { recursive: true, force: true });
        return bad(`image inserts pictures into HWPX forms only; this form is ${staged.ext}. Tell your user the pictures could not be placed and list them so they can be added in the app.`);
      }
      try {
        const out = path.join(staged.work, `filled.${staged.ext}`);
        const dir = path.join(staged.work, 'preview');
        const wantPreview = raw.preview !== false && options.preview !== false;
        const registry = taskRegistry(context.store);
        // Pictures are read here (a workspace path or a deliverable ref, like the form) and passed to the engine as bytes.
        let imageBytes = 0;
        const engineEdits = await Promise.all(edits.map(async edit => {
          if (edit.op !== 'image') return edit;
          const { bytes } = await registry.resolveOutgoing(call.sessionId, edit.file, MAX_IMAGE_BYTES);
          imageBytes += bytes.byteLength;
          // `file` stays so a failed edit can be identified; the engine ignores unknown keys and its failures omit `data`.
          return { ...edit, data: Buffer.from(bytes).toString('base64') };
        }));
        if (staged.size + imageBytes > MAX_FORM_BYTES) return bad(`The form and its pictures together are ${Math.ceil((staged.size + imageBytes) / 1024 / 1024)} MB, over the ${MAX_FORM_BYTES / 1024 / 1024} MB limit; use fewer or smaller pictures, or split them across several fills of the result.`);
        const result = await runEngine(python, ['fill', staged.file, out, ...(wantPreview ? ['--preview', dir] : [])], JSON.stringify({ edits: engineEdits }), call.signal);
        if (result.ok !== true) return { content: [text({ error: 'Nothing was written: fix the failed edits and fill again.', ...result })], isError: true };
        const stem = raw.filename === undefined ? reportFilename(`${path.basename(staged.name, path.extname(staged.name)).replace(/^mail-\d+-/, '')}-작성`) : reportFilename(raw.filename);
        call.signal.throwIfAborted();
        const saved = await registry.saveDeliverable(call.sessionId, { turnId: call.turnId, name: `${stem}.${staged.ext}`, bytes: await readFile(out), tool: 'office_fill', source: 'office_fill' });
        const folder = saved.path ? path.dirname(saved.path) : '';
        context.changed('artifacts', call.sessionId);
        const fit = Array.isArray(result.fit) ? result.fit as { overflow?: string }[] : [];
        const overflow = fit.filter(item => item.overflow);
        const preview = typeof result.preview === 'object' && result.preview !== null ? result.preview as { note?: string } : undefined;
        const fontCompat = Array.isArray(result.fontCompat) ? result.fontCompat : [];
        const summary = {
          deliverable: { fileId: saved.id, ref: `${DELIVERABLE_REF}${saved.id}`, name: saved.name, folder, ...(saved.workFolderPath ? { workFolderPath: saved.workFolderPath } : {}), ...(saved.workFolderError ? { workFolderError: saved.workFolderError } : {}) }, applied: appliedSummary(result.applied), verify: result.verify, fit,
          ...(fontCompat.length ? { fontCompat } : {}),
          ...(typeof result.hasScripts === 'boolean' ? { hasScripts: result.hasScripts } : {}),
          ...(overflow.length ? { warning: `${overflow.length} slot(s) need more lines than their cell holds; shorten them (or confirm the layout change with the user) and fill again from the ORIGINAL form.` } : {}),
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
