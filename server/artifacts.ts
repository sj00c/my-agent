import express from 'express';
import type { Request, Response } from 'express';
import path from 'node:path';
import mammoth from 'mammoth';
import { Unzip, UnzipInflate, UnzipPassThrough, zipSync } from 'fflate';
import { visualResizeMessage, visualThemeMessage, type ArtifactKind, type ArtifactPreview, type ArtifactSheet } from '../shared/artifacts.js';
import { PAGE_ACTION_MESSAGE, PAGE_COMMENT_MODE_MESSAGE, PAGE_EXCERPT_MAX, PAGE_PART_MESSAGE } from '../shared/pages.js';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { decodeWorkspaceText, editWorkspaceText, FileAccessError, listFiles, readWorkspaceFile, type WorkspaceSnapshot } from './files.js';

const editLimit = 2 * 1024 * 1024;
const previewLimit = 32 * 1024 * 1024;
const consistency = '실행 중에도 읽기 전용으로 확인할 수 있습니다. 목록은 시점별 스냅샷이며, 쓰는 중인 파일은 다시 시도해야 합니다. 안정된 스냅샷도 작업의 최종 결과를 의미하지 않습니다.';
const codeExtensions: Record<string, true> = { '.ts': true, '.tsx': true, '.js': true, '.jsx': true, '.mjs': true, '.cjs': true, '.py': true, '.rs': true, '.go': true, '.c': true, '.h': true, '.cpp': true, '.java': true, '.sh': true, '.css': true, '.scss': true, '.sql': true, '.yaml': true, '.yml': true, '.toml': true, '.xml': true, '.ini': true, '.env': true, '.rb': true, '.swift': true, '.kt': true };

function classify(bytes: Buffer, name: string): { kind: ArtifactKind; mime: string; text?: string } {
  const extension = path.extname(name).toLowerCase();
  if (bytes.subarray(0, 5).toString('ascii') === '%PDF-') return { kind: 'pdf', mime: 'application/pdf' };
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { kind: 'image', mime: 'image/png' };
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { kind: 'image', mime: 'image/jpeg' };
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) return { kind: 'image', mime: 'image/gif' };
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return { kind: 'image', mime: 'image/webp' };
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    if (extension === '.docx') return { kind: 'document', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
    if (extension === '.xlsx') return { kind: 'spreadsheet', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  }
  const text = decodeWorkspaceText(bytes);
  if (text === null) return { kind: 'unsupported', mime: 'application/octet-stream' };
  const kind: ArtifactKind = name.toLowerCase().endsWith('.visual.html') ? 'visual' : ['.html', '.htm'].includes(extension) ? 'html' : extension === '.svg' ? 'svg' : ['.md', '.markdown', '.mdx'].includes(extension) ? 'markdown' : extension === '.json' ? 'json' : ['.csv', '.tsv'].includes(extension) ? 'csv' : codeExtensions[extension] ? 'code' : 'text';
  return { kind, mime: kind === 'html' || kind === 'visual' ? 'text/html; charset=utf-8' : kind === 'svg' ? 'image/svg+xml' : 'text/plain; charset=utf-8', text };
}

/** Static previews: no script, no network, no forms, no plugins, even on direct navigation. */
const staticPolicy = "sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";
/**
 * Visual documents run scripts in an opaque origin with no network access. The
 * frame-src restriction also stops the inner document from navigating itself to
 * a remote URL, a channel the connect/img directives alone do not cover. Only this app may frame it: every other response
 * is `X-Frame-Options: DENY`, which `frameVisual` relaxes to same-origin for these documents alone.
 */
export const visualPolicy = "sandbox allow-scripts; frame-ancestors 'self'; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; manifest-src 'none'; base-uri 'none'; form-action 'none'";

/** Headers of a framed visual document: the app's own pages may embed it (the global default denies all framing). */
export function frameVisual(res: Response): void {
  res.setHeader('Content-Security-Policy', visualPolicy);
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
}

/**
 * Wraps a visual document: the trusted outer page only relays resize/theme messages to and from the untrusted inner frame.
 * A 맞춤 화면 (`page`) also forwards its button presses (`{type: PAGE_ACTION_MESSAGE, actionId}`) and picked parts
 * (`PAGE_PART_MESSAGE {partId, excerpt}`) to the app, which decides whether to honour them, and passes comment mode
 * (`PAGE_COMMENT_MODE_MESSAGE {on}`) in; nothing else crosses.
 */
export function visualDocument(source: string, theme: 'light' | 'dark', page = false): string {
  const bootstrap = `<script>(()=>{const root=document.documentElement;let last=0;const apply=t=>{root.dataset.theme=t;root.style.colorScheme=t;dispatchEvent(new CustomEvent('my-bot-theme',{detail:t}))};apply(${JSON.stringify(theme)});const report=()=>{const h=Math.ceil(Math.max(root.scrollHeight,document.body?document.body.scrollHeight:0));if(h!==last){last=h;parent.postMessage({type:${JSON.stringify(visualResizeMessage)},height:h},'*')}};addEventListener('message',e=>{const d=e.data;if(e.source===parent&&d&&d.type===${JSON.stringify(visualThemeMessage)}&&(d.theme==='light'||d.theme==='dark'))apply(d.theme)});new ResizeObserver(report).observe(root);addEventListener('load',report)})();</script>`;
  // A page also gets the part picker: in comment mode it outlines the nearest [data-part] and reports the pick (and a
  // selection inside it) to the relay; page clicks do nothing meanwhile. It cannot send comment text: the app has none to take.
  const picker = page ? `<script>(()=>{let on=false,hover=null;const style=document.createElement('style');style.textContent='.mybot-part-hover{outline:2px solid #4c8dff!important;outline-offset:2px;cursor:pointer!important}';const part=n=>{for(let e=n&&n.nodeType===1?n:n&&n.parentElement;e;e=e.parentElement)if(e.hasAttribute('data-part'))return e;return null};const mark=e=>{if(hover)hover.classList.remove('mybot-part-hover');hover=e;if(e)e.classList.add('mybot-part-hover')};addEventListener('message',e=>{const d=e.data;if(e.source!==parent||!d||d.type!==${JSON.stringify(PAGE_COMMENT_MODE_MESSAGE)})return;on=d.on===true;if(on)document.documentElement.appendChild(style);else{mark(null);style.remove()}});addEventListener('mouseover',e=>{if(on)mark(part(e.target))},true);const swallow=e=>{if(on){e.preventDefault();e.stopPropagation()}};addEventListener('click',swallow,true);addEventListener('mousedown',e=>{if(on)e.stopPropagation()},true);addEventListener('mouseup',e=>{if(!on)return;e.stopPropagation();const p=part(e.target);if(!p)return;const s=getSelection();const x=s&&!s.isCollapsed&&p.contains(s.anchorNode)&&p.contains(s.focusNode)?s.toString().trim().slice(0,${PAGE_EXCERPT_MAX}):'';parent.postMessage({type:${JSON.stringify(PAGE_PART_MESSAGE)},partId:p.getAttribute('data-part'),excerpt:x},'*')},true)})();</script>` : '';
  const anchor = /<head\b[^>]*>/i.exec(source) ?? /<html\b[^>]*>/i.exec(source) ?? /<!doctype\b[^>]*>/i.exec(source);
  const inner = anchor ? source.slice(0, anchor.index + anchor[0].length) + bootstrap + picker + source.slice(anchor.index + anchor[0].length) : bootstrap + picker + source;
  const relay = `<script>(()=>{const frame=document.getElementById('visual');addEventListener('message',e=>{const d=e.data;if(!d||typeof d!=='object')return;if(e.source===frame.contentWindow&&d.type===${JSON.stringify(visualResizeMessage)}&&typeof d.height==='number'&&isFinite(d.height))parent.postMessage({type:d.type,height:Math.max(0,Math.min(100000,Math.round(d.height)))},'*');${page ? `else if(e.source===frame.contentWindow&&d.type===${JSON.stringify(PAGE_ACTION_MESSAGE)}&&typeof d.actionId==='string'&&d.actionId.length<=64)parent.postMessage({type:d.type,actionId:d.actionId},'*');else if(e.source===frame.contentWindow&&d.type===${JSON.stringify(PAGE_PART_MESSAGE)}&&typeof d.partId==='string'&&d.partId.length<=64&&typeof d.excerpt==='string'&&d.excerpt.length<=${PAGE_EXCERPT_MAX})parent.postMessage({type:d.type,partId:d.partId,excerpt:d.excerpt},'*');else if(e.source===parent&&d.type===${JSON.stringify(PAGE_COMMENT_MODE_MESSAGE)})frame.contentWindow.postMessage({type:d.type,on:d.on===true},'*');` : ''}else if(e.source===parent&&d.type===${JSON.stringify(visualThemeMessage)}&&(d.theme==='light'||d.theme==='dark'))frame.contentWindow.postMessage({type:d.type,theme:d.theme},'*')})})();</script>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe id="visual" title="visual document" sandbox="allow-scripts" srcdoc="${inner.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"></iframe>${relay}</body></html>`;
}

function csvSheet(text: string, delimiter: string): ArtifactSheet {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (char === '"') quoted = false;
      else if (char === undefined) throw new FeatureError(422, 'CSV의 따옴표가 닫히지 않았습니다.');
      else cell += char;
    } else if (char === '"' && cell === '') quoted = true;
    else if (char === delimiter || char === '\n' || char === '\r' || char === undefined) {
      row.push(cell); cell = '';
      if (row.length > 100) return { name: '데이터', rows, truncated: true };
      if (char !== delimiter) {
        if (char === '\r' && text[i + 1] === '\n') i++;
        if (char !== undefined || row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
        if (rows.length >= 500) return { name: '데이터', rows, truncated: i < text.length };
      }
    } else cell += char;
  }
  return { name: '데이터', rows, truncated: false };
}

const entryLimit = 16 * 1024 * 1024, archiveLimit = 48 * 1024 * 1024;
const tooLarge = () => new FeatureError(413, '압축 해제된 문서가 미리보기 한도를 초과합니다.');

/** Counts bytes actually emitted by the inflater; ZIP size metadata is never trusted. */
function inflateOffice(bytes: Buffer): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let total = 0, count = 0, failure: unknown;
  const unzip = new Unzip(file => {
    if (failure) return;
    if (++count > 3000 || file.name.length > 512) { failure = tooLarge(); return; }
    const chunks: Uint8Array[] = []; let size = 0;
    file.ondata = (error, chunk, final) => {
      if (failure) return;
      if (error) { failure = error; return; }
      size += chunk.length; total += chunk.length;
      if (size > entryLimit || total > archiveLimit) { failure = tooLarge(); return; }
      chunks.push(chunk);
      if (final) files.set(file.name, Buffer.concat(chunks));
    };
    file.start();
  });
  unzip.register(UnzipInflate); unzip.register(UnzipPassThrough);
  // Small input slices bound each inflater emission (DEFLATE expands at most ~1032x).
  for (let offset = 0; offset < bytes.length && !failure; offset += 4096) unzip.push(bytes.subarray(offset, offset + 4096), offset + 4096 >= bytes.length);
  if (failure) throw failure;
  return files;
}

const xmlText = (value: string) => value
  .replace(/&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|amp|quot|apos));/gi, (_all, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name) return ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[name.toLowerCase()]!;
    const code = decimal ? Number(decimal) : parseInt(hex!, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  })
  .replace(/_x([0-9A-F]{4})_/g, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)));
const attribute = (attributes: string, name: string) => new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}="([^"]*)"`).exec(attributes)?.[1];
const runText = (xml: string) => [...xml.replace(/<(?:[\w.-]+:)?rPh\b[\s\S]*?<\/(?:[\w.-]+:)?rPh>/g, '').matchAll(/<(?:[\w.-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?t>/g)].map(match => xmlText(match[1]!)).join('');
const utf8 = (entries: Map<string, Uint8Array>, name: string) => { const bytes = entries.get(name); return bytes ? Buffer.from(bytes).toString('utf8') : undefined; };
const builtinDateFormats = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

function excelDate(serial: number, date1904: boolean, time: boolean): string {
  const ms = Math.round((serial + (date1904 ? 24107 : serial < 60 ? -25568 : -25569)) * 86400000);
  const iso = new Date(ms).toISOString();
  if (!time) return iso.slice(0, 10);
  return serial < 1 ? iso.slice(11, 19) : iso.slice(0, 19).replace('T', ' ');
}

/** Cell-value reader: ranges such as merges, validations, columns, and defined names are never expanded. */
function readWorkbook(entries: Map<string, Uint8Array>): { sheets: ArtifactSheet[]; total: number } {
  const workbook = utf8(entries, 'xl/workbook.xml');
  if (!workbook) throw new FeatureError(422, '통합 문서 구조를 찾을 수 없습니다.');
  const date1904 = /<(?:[\w.-]+:)?workbookPr\b[^>]*\bdate1904="(?:1|true)"/.test(workbook);
  const targets = new Map([...(utf8(entries, 'xl/_rels/workbook.xml.rels') ?? '').matchAll(/<(?:[\w.-]+:)?Relationship\b([^>]*)\/?>/g)].map(match => [attribute(match[1]!, 'Id'), attribute(match[1]!, 'Target')]));
  const shared = [...(utf8(entries, 'xl/sharedStrings.xml') ?? '').matchAll(/<(?:[\w.-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?si>/g)].map(match => runText(match[1]!));
  const styles = utf8(entries, 'xl/styles.xml') ?? '';
  // numFmtId → whether the date format also shows a time component.
  const dateFormats = new Map<number, boolean>([...builtinDateFormats].map(id => [id, id >= 18]));
  for (const match of styles.matchAll(/<(?:[\w.-]+:)?numFmt\b([^>]*)\/?>/g)) {
    const code = xmlText(attribute(match[1]!, 'formatCode') ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
    if (/[dmyhs]/i.test(code)) dateFormats.set(Number(attribute(match[1]!, 'numFmtId')), /[hs]/i.test(code));
  }
  const cellXfs = /<(?:[\w.-]+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?cellXfs>/.exec(styles)?.[1] ?? '';
  const dateStyles = [...cellXfs.matchAll(/<(?:[\w.-]+:)?xf\b([^>]*?)\/?>/g)].map(match => {
    const time = dateFormats.get(Number(attribute(match[1]!, 'numFmtId') ?? 0));
    return time === undefined ? undefined : { time };
  });
  const declared = [...workbook.matchAll(/<(?:[\w.-]+:)?sheet\b([^>]*)\/?>/g)];
  let cellsLeft = 20000, charactersLeft = editLimit;
  const sheets = declared.slice(0, 20).map(match => {
    const name = xmlText(attribute(match[1]!, 'name') ?? '시트');
    const target = targets.get(attribute(match[1]!, 'id'));
    const xml = target ? utf8(entries, target.startsWith('/') ? target.slice(1) : path.posix.normalize(`xl/${target}`)) : undefined;
    const rows: string[][] = [];
    let truncated = false;
    if (!xml) return { name, rows, truncated: true };
    for (const row of xml.matchAll(/<(?:[\w.-]+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?row>)/g)) {
      const index = Number(attribute(row[1]!, 'r') ?? rows.length + 1);
      if (!Number.isSafeInteger(index) || index < 1) continue;
      if (index > 500) { truncated = true; break; }
      const cells: string[] = rows[index - 1] ?? [];
      let nextColumn = 1;
      for (const cell of (row[2] ?? '').matchAll(/<(?:[\w.-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?c>)/g)) {
        const reference = /^([A-Z]{1,3})\d*$/.exec(attribute(cell[1]!, 'r') ?? '')?.[1];
        const column = reference ? [...reference].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0) : nextColumn;
        nextColumn = column + 1;
        if (column > 100) { truncated = true; continue; }
        if (cellsLeft <= 0 || charactersLeft <= 0) { truncated = true; break; }
        const body = cell[2] ?? '', type = attribute(cell[1]!, 't');
        const raw = xmlText(/<(?:[\w.-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?v>/.exec(body)?.[1] ?? '');
        let value = raw;
        if (type === 's') value = shared[Number(raw)] ?? '';
        else if (type === 'inlineStr') value = runText(body);
        else if (type === 'b') value = raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : raw;
        else if (!type || type === 'n') {
          const style = dateStyles[Number(attribute(cell[1]!, 's') ?? 0)];
          const serial = Number(raw);
          if (style && raw && Number.isFinite(serial) && serial >= 0 && serial < 2958466) value = excelDate(serial, date1904, style.time);
        }
        const shown = value.slice(0, Math.min(10000, charactersLeft));
        if (shown.length !== value.length) truncated = true;
        while (cells.length < column - 1) cells.push('');
        cells[column - 1] = shown; cellsLeft--; charactersLeft -= shown.length;
      }
      while (rows.length < index - 1) rows.push([]);
      rows[index - 1] = cells;
      if (cellsLeft <= 0 || charactersLeft <= 0) { truncated = true; break; }
    }
    const width = Math.max(0, ...rows.map(row => row.length));
    return { name, rows: rows.map(row => [...row, ...Array<string>(width - row.length).fill('')]), truncated };
  });
  return { sheets, total: declared.length };
}

async function makePreview(file: WorkspaceSnapshot, relative: string, busy: boolean): Promise<ArtifactPreview> {
  const type = classify(file.bytes, relative);
  const result: ArtifactPreview = { path: relative, kind: type.kind, mime: type.mime, size: file.size, modifiedAt: file.modifiedAt, version: file.version, editable: type.text !== undefined && file.size <= editLimit, busy };
  if (type.text !== undefined) {
    if (file.size > editLimit) { result.kind = 'unsupported'; result.message = '텍스트 미리보기와 편집은 2MB 이하만 지원합니다. 원본을 내려받아 확인하세요.'; return result; }
    result.text = type.text;
    if (type.kind === 'csv') {
      try { result.sheets = [csvSheet(type.text, path.extname(relative).toLowerCase() === '.tsv' ? '\t' : ',')]; }
      catch { result.message = 'CSV 구문을 해석하지 못했습니다. 원본 텍스트를 표시합니다.'; result.kind = 'text'; }
    }
    if (type.kind === 'json') {
      try { JSON.parse(type.text); } catch { result.message = '유효한 JSON이 아닙니다. 원본을 확인하고 수정할 수 있습니다.'; }
    }
  } else if (type.kind === 'document' || type.kind === 'spreadsheet') {
    try {
      const entries = inflateOffice(file.bytes);
      if (type.kind === 'document') {
        // Mammoth reparses only the validated entries, stored uncompressed: no second inflation of untrusted data.
        const validated = Buffer.from(zipSync(Object.fromEntries(entries), { level: 0 }));
        const document = await mammoth.extractRawText({ buffer: validated });
        if (Buffer.byteLength(document.value) > editLimit) throw new FeatureError(413, '추출된 문서 텍스트가 2MB를 초과합니다.');
        result.text = document.value;
        result.message = 'DOCX의 본문 텍스트 미리보기입니다. 원본 서식·이미지는 다운로드한 문서에서 확인하세요.';
      } else {
        const workbook = readWorkbook(entries);
        result.sheets = workbook.sheets;
        result.message = `셀 값의 읽기 전용 미리보기입니다. 수식은 실행하지 않고 저장된 결과만 표시하며, 숫자 서식은 날짜만 변환합니다.${workbook.total > 20 ? ' 처음 20개 시트만 표시합니다.' : ''}`;
      }
    } catch (error) {
      if (error instanceof FeatureError) throw error;
      throw new FeatureError(422, '문서를 해석할 수 없습니다. 손상되었거나 암호화된 문서일 수 있습니다.');
    }
  } else if (type.kind === 'unsupported') result.message = '이 바이너리 형식의 안전한 미리보기는 지원하지 않습니다. DOCX·XLSX·PDF·일반 이미지·UTF-8 텍스트를 지원합니다. 원본을 내려받아 여세요.';
  return result;
}

export function installArtifacts(context: FeatureContext): FeatureService {
  const app = context.app;
  const handler = (fn: (req: Request, res: Response, id: string, relative: string) => unknown) => route(async (req, res) => {
    const id = String(req.params.id);
    requireSession(context, id);
    const relative = typeof req.query.path === 'string' ? req.query.path : '';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try { await fn(req, res, id, relative); }
    catch (error) {
      if (error instanceof FileAccessError) throw new FeatureError((error as FileAccessError & { status?: number }).status ?? 400, error.message);
      throw error;
    }
  });
  app.get('/api/artifacts/:id', handler(async (_req, res, id) => {
    res.json({ files: await listFiles(context.store.workspace(id)), busy: context.isBusy(id), consistency });
  }));
  app.get('/api/artifacts/:id/preview', handler(async (_req, res, id, relative) => {
    const file = readWorkspaceFile(context.store.workspace(id), relative, previewLimit);
    const preview = await makePreview(file, relative, context.isBusy(id));
    preview.busy = context.isBusy(id);
    res.setHeader('ETag', file.version);
    res.json(preview);
  }));
  app.get('/api/artifacts/:id/content', handler((req, res, id, relative) => {
    const file = readWorkspaceFile(context.store.workspace(id), relative, previewLimit);
    if (typeof req.query.version === 'string' && req.query.version !== file.version) throw new FeatureError(409, '파일이 변경되었습니다. 미리보기를 새로고침하세요.');
    const type = classify(file.bytes, relative);
    if (!['image', 'pdf', 'html', 'svg', 'visual'].includes(type.kind)) throw new FeatureError(415, '이 파일은 인라인 콘텐츠로 제공할 수 없습니다.');
    // Even direct navigation cannot execute scripts, access this origin, submit
    // forms, embed objects, or fetch remote resources from untrusted HTML/SVG.
    // Visual documents served here are equally static; scripts run only via /visual.
    res.setHeader('Content-Security-Policy', staticPolicy);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Type', type.mime);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('ETag', file.version);
    res.send(file.bytes);
  }));
  app.get('/api/artifacts/:id/visual', handler((req, res, id, relative) => {
    const file = readWorkspaceFile(context.store.workspace(id), relative, editLimit);
    if (typeof req.query.version === 'string' && req.query.version !== file.version) throw new FeatureError(409, '파일이 변경되었습니다. 미리보기를 새로고침하세요.');
    const type = classify(file.bytes, relative);
    if (type.kind !== 'visual' || type.text === undefined) throw new FeatureError(415, '인터랙티브 시각 문서(*.visual.html)만 실행할 수 있습니다.');
    frameVisual(res);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('ETag', file.version);
    res.send(visualDocument(type.text, req.query.theme === 'dark' ? 'dark' : 'light'));
  }));
  app.put('/api/artifacts/:id/text', express.json({ limit: '13mb' }), handler((req, res, id, relative) => {
    if (typeof req.body?.text !== 'string') throw new FeatureError(400, '저장할 텍스트가 필요합니다.');
    if (!req.headers['if-match'] || typeof req.headers['if-match'] !== 'string') throw new FeatureError(428, 'If-Match 버전이 필요합니다.');
    const assertIdle = () => { if (context.isBusy(id)) throw new FeatureError(409, '에이전트가 실행 중입니다. 완료하거나 중지한 후 저장하세요. 편집 내용은 유지됩니다.'); };
    const saved = editWorkspaceText(context.store.workspace(id), relative, req.body.text, req.headers['if-match'], assertIdle);
    context.changed('artifacts', id);
    res.setHeader('ETag', saved.version);
    res.json({ version: saved.version, size: saved.size, modifiedAt: saved.modifiedAt });
  }));
  return { close() {} };
}
