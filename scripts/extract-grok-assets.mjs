#!/usr/bin/env node
// Extracts Grok Bot's UI fonts and icon registry from the user's locally installed app at build time.
// Nothing from the archive is executed: the asar header is parsed as data, files are copied byte-for-byte,
// and the icon name/codepoint registry is decoded from string literals with our own decoder.
// Output (gitignored, never committed): web/src/generated/grok/{fonts.css,icons.json,*.woff2,stamp.json}.
// Missing app → the generated directory is removed and the UI falls back to system fonts and Lucide icons.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'web/src/generated/grok');
const asarPath = process.env.GROK_BOT_ASAR || '/Applications/Grok Bot.app/Contents/Resources/app.asar';
const wanted = {
  sans: { pattern: /^\/dist\/renderer\/assets\/X-VF-[\w-]+\.woff2$/, file: 'xvf.woff2' },
  mono: { pattern: /^\/dist\/renderer\/assets\/XMono-VF-[\w-]+\.woff2$/, file: 'xvf-mono.woff2' },
  icons: { pattern: /^\/dist\/renderer\/assets\/cursor-icons-16-[\w-]+\.woff2$/, file: 'cursor-icons-16.woff2' },
  registry: { pattern: /^\/dist\/renderer\/assets\/index\.eager-platform-[\w-]+\.js$/ },
};

/** `reason` is printed only for an extraction that went wrong; no Grok Bot app (every Windows PC) is the normal case. */
function fallback(reason) {
  rmSync(output, { recursive: true, force: true });
  if (reason) console.warn(`[grok-assets] ${reason} — using system fonts (-apple-system) and Lucide icons.`);
}

/** Chromium pickle: u32 pickle size (=4), u32 header pickle size, then u32 payload size, u32 string length, JSON. */
function readHeader(fd) {
  const prefix = Buffer.alloc(16);
  readSync(fd, prefix, 0, 16, 0);
  const headerPickleSize = prefix.readUInt32LE(4);
  const jsonLength = prefix.readUInt32LE(12);
  const json = Buffer.alloc(jsonLength);
  readSync(fd, json, 0, jsonLength, 16);
  return { header: JSON.parse(json.toString('utf8')), base: 8 + headerPickleSize };
}

function* entries(node, prefix = '') {
  for (const [name, child] of Object.entries(node.files ?? {})) {
    const full = `${prefix}/${name}`;
    if (child.files) yield* entries(child, full);
    else yield [full, child];
  }
}

function readEntry(fd, base, entry, name) {
  if (entry.unpacked) throw new Error(`${name} is stored unpacked; unsupported`);
  const bytes = Buffer.alloc(entry.size);
  readSync(fd, bytes, 0, entry.size, base + Number(entry.offset));
  const expected = entry.integrity?.hash;
  if (expected && createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error(`${name} failed its integrity check`);
  return bytes;
}

/** Template literal assigned to a minified identifier, e.g. `,xr=\`...\``. */
function literal(source, identifier) {
  const match = new RegExp(`[,;{\\s]${identifier.replace(/\$/g, '\\$')}=\`([^\`]*)\``).exec(source);
  if (!match) throw new Error(`registry literal ${identifier} not found`);
  return match[1];
}

/** Names are prefix-compressed: first char (base 36) = characters kept from the previous name, rest appended. */
function decodeNames(encoded) {
  const names = [];
  let previous = '';
  for (const token of encoded.split(' ')) {
    previous = previous.slice(0, Number.parseInt(token[0], 36)) + token.slice(1);
    names.push(previous);
  }
  return names;
}

/** Codepoints are delta-compressed base-36 integers. */
function decodeCodepoints(encoded) {
  const codepoints = [];
  let current = 0;
  for (const token of encoded.split(' ')) {
    current += Number.parseInt(token, 36);
    codepoints.push(current);
  }
  return codepoints;
}

function decodeRegistry(source) {
  const id = '[\\w$]+';
  const nameDecoder = new RegExp(`function (${id})\\(e\\)\\{let t=\\[\\],n=\`\`;for\\(let r of e\\.split\\(\` \`\\)\\)n=n\\.slice\\(0,Number\\.parseInt\\(r\\[0\\],36\\)\\)`).exec(source)?.[1];
  const pointDecoder = new RegExp(`function (${id})\\(e\\)\\{let t=\\[\\],n=0;for\\(let r of e\\.split\\(\` \`\\)\\)n\\+=Number\\.parseInt\\(r,36\\)`).exec(source)?.[1];
  if (!nameDecoder || !pointDecoder) throw new Error('icon registry decoders not found');
  const namesVar = new RegExp(`var (${id})=${nameDecoder}\\((${id})\\)`).exec(source);
  if (!namesVar) throw new Error('icon name list not found');
  const outlineVar = new RegExp(`let e=${pointDecoder}\\((${id})\\),t=\\{\\};for\\(let n=0;n<${namesVar[1]}\\.length;n\\+\\+\\)`).exec(source)?.[1];
  const filled = new RegExp(`let e=${pointDecoder}\\((${id})\\),t=\\{\\};for\\(let n=0;n<e\\.length;n\\+\\+\\)\\{let r=Number\\.parseInt\\((${id})\\.slice\\(n\\*(${id}),\\(n\\+1\\)\\*\\3\\),36\\)`).exec(source);
  if (!outlineVar || !filled) throw new Error('icon codepoint tables not found');
  const width = Number(new RegExp(`[,;\\s]${filled[3]}=(\\d+)`).exec(source)?.[1]);
  if (!width) throw new Error('filled icon index width not found');
  const names = decodeNames(literal(source, namesVar[2]));
  const outlinePoints = decodeCodepoints(literal(source, outlineVar));
  if (outlinePoints.length !== names.length) throw new Error(`icon registry mismatch: ${names.length} names, ${outlinePoints.length} codepoints`);
  const outline = Object.fromEntries(names.map((name, index) => [name, outlinePoints[index]]));
  const filledPoints = decodeCodepoints(literal(source, filled[1]));
  const indexes = literal(source, filled[2]);
  const filledMap = {};
  filledPoints.forEach((point, index) => { filledMap[names[Number.parseInt(indexes.slice(index * width, (index + 1) * width), 36)]] = point; });
  return { outline, filled: filledMap };
}

function extract() {
  if (!existsSync(asarPath)) { fallback(); return; }
  const { size, mtimeMs } = statSync(asarPath);
  const stampFile = path.join(output, 'stamp.json');
  const script = createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex');
  const stamp = JSON.stringify({ asarPath, size, mtimeMs, script });
  if (existsSync(stampFile) && readFileSync(stampFile, 'utf8') === stamp) return;
  const fd = openSync(asarPath, 'r');
  try {
    const { header, base } = readHeader(fd);
    const found = {};
    for (const [name, entry] of entries(header)) for (const [key, spec] of Object.entries(wanted)) if (spec.pattern.test(name)) found[key] = { name, entry };
    const missing = Object.keys(wanted).filter(key => !found[key]);
    if (missing.length) throw new Error(`asset(s) not found in archive: ${missing.join(', ')}`);
    const registry = decodeRegistry(readEntry(fd, base, found.registry.entry, found.registry.name).toString('utf8'));
    rmSync(output, { recursive: true, force: true });
    mkdirSync(output, { recursive: true });
    for (const key of ['sans', 'mono', 'icons']) writeFileSync(path.join(output, wanted[key].file), readEntry(fd, base, found[key].entry, found[key].name));
    writeFileSync(path.join(output, 'icons.json'), JSON.stringify(registry));
    writeFileSync(path.join(output, 'fonts.css'), [
      '/* Generated by scripts/extract-grok-assets.mjs from the locally installed Grok Bot app. Do not commit. */',
      '@font-face { font-family: XVF; font-weight: 200 800; font-display: fallback; src: url("./xvf.woff2") format("woff2"); }',
      '@font-face { font-family: "XVF Mono"; font-weight: 200 800; font-display: fallback; src: url("./xvf-mono.woff2") format("woff2"); }',
      '@font-face { font-family: cursor-icons; font-display: block; src: url("./cursor-icons-16.woff2") format("woff2"); }',
      // `:root:root` outranks theme.css's system-font defaults regardless of stylesheet order.
      ':root:root { --sand-font-sans: XVF, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; --sand-font-mono: "XVF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace; --sand-font-weight-regular: 420; font-feature-settings: "case" 1, "calt" 1; }',
      '',
    ].join('\n'));
    writeFileSync(stampFile, stamp);
    console.log(`[grok-assets] extracted fonts and ${Object.keys(registry.outline).length} icons (${Object.keys(registry.filled).length} filled) → ${path.relative(root, output)}`);
  } finally { closeSync(fd); }
}

try { extract(); } catch (error) { fallback(`extraction failed: ${error instanceof Error ? error.message : String(error)}`); }
