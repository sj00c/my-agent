// Renders the app icon (web/public/my-bot.svg + 1024px PNG) and the macOS menu-bar template icons from the mascot
// (web/src/mascot.ts). Needs `rsvg-convert` (librsvg). Run: npx tsx scripts/render-app-icon.ts
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mascotCompletionMarkup, mascotMarkup, mascotTemplateMarkup, mascotTile } from '../web/src/mascot';

const root = path.resolve(import.meta.dirname, '..');
const out = (name: string) => path.join(root, 'web/public', name);

// Keep the face and check legible at notification size without the app tile or glow.
const completion = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="10 14 88 88">${mascotCompletionMarkup()}</svg>`;
execFileSync('rsvg-convert', ['-w', '128', '-h', '128', '-o', out('task-complete.png')], { input: completion });

// macOS icon grid: an 824px rounded square centred on the 1024 canvas, in a pale tint of the mascot body; the robot
// (with its contact shadow) fills ~70% of it.
const icon = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
<defs><linearGradient id="tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${mascotTile[0]}"/><stop offset="1" stop-color="${mascotTile[1]}"/></linearGradient></defs>
<rect x="100" y="100" width="824" height="824" rx="185" fill="url(#tile)"/>
<g transform="translate(512 512) scale(7.8) translate(-51 -55)">${mascotMarkup('m', { shadow: true })}</g>
</svg>
`;
writeFileSync(out('my-bot.svg'), icon);
execFileSync('rsvg-convert', ['-w', '1024', '-h', '1024', '-o', out('my-bot.png'), out('my-bot.svg')]);

// Ship the ICO with the source so a Windows build never boots a host Electron.
const sizes = [16, 24, 32, 48, 64, 128, 256];
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
const images = sizes.map((size, index) => {
  const png = execFileSync('rsvg-convert', ['-w', String(size), '-h', String(size)], { input: icon });
  const entry = 6 + 16 * index;
  header[entry] = header[entry + 1] = size % 256;
  header.writeUInt16LE(1, entry + 4);
  header.writeUInt16LE(32, entry + 6);
  header.writeUInt32LE(png.length, entry + 8);
  header.writeUInt32LE(offset, entry + 12);
  offset += png.length;
  return png;
});
writeFileSync(path.join(root, 'desktop/my-bot.ico'), Buffer.concat([header, ...images]));

// Menu-bar template: black outline with the screen cut out and the face left in (macOS tints template images itself).
const tray = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="11 13 80 80">${mascotTemplateMarkup('t')}</svg>`;
const traySource = path.join(root, 'web/public/.tray.svg');
writeFileSync(traySource, tray);
execFileSync('rsvg-convert', ['-w', '18', '-h', '18', '-o', out('my-bot-trayTemplate.png'), traySource]);
execFileSync('rsvg-convert', ['-w', '36', '-h', '36', '-o', out('my-bot-trayTemplate@2x.png'), traySource]);
rmSync(traySource);
console.log('wrote task-complete.png, my-bot.svg, my-bot.png, my-bot-trayTemplate.png, my-bot-trayTemplate@2x.png');
