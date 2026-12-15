// Renders the app icon (web/public/my-bot.svg + 1024px PNG) and the macOS menu-bar template icons from the avatar
// mascot (orange twin shape, plain face). Needs `rsvg-convert` (librsvg). Run: npx tsx scripts/render-app-icon.ts
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { AVATAR_INK, avatarFaceParts, avatarPalette, avatarPath } from '../web/src/avatar-shapes';

const root = path.resolve(import.meta.dirname, '..');
const out = (name: string) => path.join(root, 'web/public', name);
const shape = 'twin', body = avatarPath(shape);
const eyes = avatarFaceParts(shape, 'plain').flatMap(part => part.kind === 'ellipse' ? [part] : []);
const { top, bottom } = avatarPalette.orange;

// macOS icon grid: an 824px rounded square centred on the 1024 canvas; the mascot fills ~62% of it.
const icon = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
<defs><linearGradient id="body" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient>
<linearGradient id="tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#F3F1EC"/></linearGradient></defs>
<rect x="100" y="100" width="824" height="824" rx="185" fill="url(#tile)"/>
<rect x="101" y="101" width="822" height="822" rx="184" fill="none" stroke="#000" stroke-opacity=".08" stroke-width="2"/>
<g transform="translate(512 530) scale(6.2) translate(-50 -55)"><path d="${body}" fill="url(#body)"/>${eyes.map(e => `<ellipse cx="${e.cx}" cy="${e.cy}" rx="${e.rx}" ry="${e.ry}" fill="${AVATAR_INK}"/>`).join('')}</g>
</svg>
`;
writeFileSync(out('my-bot.svg'), icon);
execFileSync('rsvg-convert', ['-w', '1024', '-h', '1024', '-o', out('my-bot.png'), out('my-bot.svg')]);

// Menu-bar template: black silhouette with the eyes cut out (macOS tints template images itself).
const holes = eyes.map(e => `M${e.cx - e.rx} ${e.cy}a${e.rx} ${e.ry} 0 1 0 ${2 * e.rx} 0a${e.rx} ${e.ry} 0 1 0 ${-2 * e.rx} 0Z`).join('');
const tray = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="8 10 84 84"><path fill-rule="evenodd" d="${body}${holes}" fill="#000"/></svg>`;
const traySource = path.join(root, 'web/public/.tray.svg');
writeFileSync(traySource, tray);
execFileSync('rsvg-convert', ['-w', '18', '-h', '18', '-o', out('my-bot-trayTemplate.png'), traySource]);
execFileSync('rsvg-convert', ['-w', '36', '-h', '36', '-o', out('my-bot-trayTemplate@2x.png'), traySource]);
execFileSync('rm', [traySource]);
console.log('wrote my-bot.svg, my-bot.png, my-bot-trayTemplate.png, my-bot-trayTemplate@2x.png');
