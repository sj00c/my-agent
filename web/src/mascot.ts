/**
 * The app mascot: a screen-faced robot head. Midnight-blue rounded box seen slightly from the side, a silver bezel
 * around a dark glass screen, and a glowing mint face on it (flat-topped half-moon eyes and a small smile: calm, in
 * charge, not stern). One SVG markup source for the app icon (scripts/render-app-icon.ts), the desktop orb and the
 * in-app logo, in a 100-unit grid.
 */
export const MASCOT_VIEWBOX = '0 0 100 100';

const colors = { body: '#2A3456', bezel: '#B8BFCC', screen: '#0B0D14', eye: '#6FF0E0' } as const;
/** Front face box and corner radius; the back face sits at (DX, DY), and the side between them is the depth. */
const X = 14, Y = 26, W = 68, H = 58, R = 19, DX = 6, DY = -4.5;
const SCREEN = { x: 21, y: 33, w: 54, h: 42, r: 12 } as const;
const EYES = [37.5, 58.5], EYE_Y = 54.5, MID = X + W / 2;

const mix = (hex: string, to: string, t: number) => {
  const a = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)), b = [1, 3, 5].map(i => parseInt(to.slice(i, i + 2), 16));
  return '#' + a.map((v, i) => Math.round(v + (b[i] - v) * t).toString(16).padStart(2, '0')).join('');
};
const rr = (x: number, y: number, w: number, h: number, r: number) =>
  `M${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + h - r}Q${x + w} ${y + h} ${x + w - r} ${y + h}H${x + r}Q${x} ${y + h} ${x} ${y + h - r}V${y + r}Q${x} ${y} ${x + r} ${y}Z`;

/** Corner centres of the front and back faces that form the convex outline, clockwise on screen. */
const hull = [[X + R, Y + H - R], [X + R, Y + R], [X + R + DX, Y + R + DY], [X + W - R + DX, Y + R + DY], [X + W - R + DX, Y + H - R + DY], [X + W - R, Y + H - R]];
/** The whole head outline (front, side and top), scaled: the orb's CSS clip-path cannot scale a path itself. */
export function mascotOutline(scale = 1) {
  const f = (value: number) => Number((value * scale).toFixed(2));
  const normals = hull.map((p, i) => {
    const q = hull[(i + 1) % hull.length], dx = q[0] - p[0], dy = q[1] - p[1], length = Math.hypot(dx, dy);
    return [dy / length, -dx / length];
  });
  return hull.map((p, i) => {
    const q = hull[(i + 1) % hull.length], n = normals[i], next = normals[(i + 1) % hull.length];
    return `${i ? 'L' : 'M'}${f(p[0] + n[0] * R)} ${f(p[1] + n[1] * R)}L${f(q[0] + n[0] * R)} ${f(q[1] + n[1] * R)}`
      + `A${f(R)} ${f(R)} 0 0 1 ${f(q[0] + next[0] * R)} ${f(q[1] + next[1] * R)}`;
  }).join('') + 'Z';
}

/** Face parts on the screen. `eyeFill` lets the glow layer reuse them in a flat colour. */
const faceMarkup = (eyeFill: string, smile: string = colors.eye) =>
  EYES.map(x => `<path d="M${x - 5.5} ${EYE_Y - 5}H${x + 5.5}Q${x + 5.5} ${EYE_Y + 3} ${x} ${EYE_Y + 3}Q${x - 5.5} ${EYE_Y + 3} ${x - 5.5} ${EYE_Y - 5}Z" fill="${eyeFill}"/>`).join('')
  + `<path d="M${MID - 6} ${EYE_Y + 9}Q${MID} ${EYE_Y + 12} ${MID + 6} ${EYE_Y + 9}" fill="none" stroke="${smile}" stroke-width="2.2" stroke-linecap="round"/>`;

/**
 * Inner SVG markup (no <svg> wrapper). `uid` prefixes every id so several copies can share a page; `shadow` adds a soft
 * contact shadow (app icon); `hitClass` marks the full-outline path (the desktop orb's pointer target).
 */
export function mascotMarkup(uid: string, { shadow = false, hitClass = '' }: { shadow?: boolean; hitClass?: string } = {}) {
  const id = (name: string) => `${uid}${name}`;
  const front = rr(X, Y, W, H, R), outline = mascotOutline();
  const { x: sx, y: sy, w: sw, h: sh, r: sr } = SCREEN;
  return `<defs>`
    + `<linearGradient id="${id('b')}" x1="0" y1="0" x2=".35" y2="1"><stop offset="0" stop-color="${mix(colors.body, '#FFFFFF', .22)}"/><stop offset=".55" stop-color="${colors.body}"/><stop offset="1" stop-color="${mix(colors.body, '#000000', .18)}"/></linearGradient>`
    + `<radialGradient id="${id('k')}" cx=".28" cy=".18" r=".7"><stop offset="0" stop-color="#fff" stop-opacity=".28"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>`
    + `<linearGradient id="${id('r')}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".55"/><stop offset=".4" stop-color="#fff" stop-opacity=".06"/><stop offset="1" stop-color="#fff" stop-opacity=".18"/></linearGradient>`
    + `<linearGradient id="${id('z')}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${mix(colors.bezel, '#FFFFFF', .55)}"/><stop offset=".45" stop-color="${colors.bezel}"/><stop offset=".55" stop-color="${mix(colors.bezel, '#000000', .25)}"/><stop offset="1" stop-color="${mix(colors.bezel, '#FFFFFF', .3)}"/></linearGradient>`
    + `<radialGradient id="${id('s')}" cx=".5" cy=".35" r=".85"><stop offset="0" stop-color="${mix(colors.screen, '#FFFFFF', .08)}"/><stop offset="1" stop-color="${colors.screen}"/></radialGradient>`
    + `<linearGradient id="${id('e')}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${mix(colors.eye, '#FFFFFF', .55)}"/><stop offset="1" stop-color="${colors.eye}"/></linearGradient>`
    + `<filter id="${id('g')}" x="-1" y="-1" width="3" height="3"><feGaussianBlur stdDeviation="2.6"/></filter>`
    + (shadow ? `<filter id="${id('d')}" x="-.5" y="-2" width="2" height="5"><feGaussianBlur stdDeviation="2.4"/></filter>` : '')
    + `<clipPath id="${id('c')}"><path d="${rr(sx, sy, sw, sh, sr)}"/></clipPath>`
    + `<clipPath id="${id('t')}"><path d="M0 0H100V${Y + R * .5}H${X + W - 4}L${X + 6} ${Y + 1.5}V0Z"/></clipPath>`
    + `</defs>`
    + (shadow ? `<ellipse cx="${MID + 3}" cy="${Y + H + 5}" rx="${W * .42}" ry="3.2" fill="#000" opacity=".28" filter="url(#${id('d')})"/>` : '')
    // Depth: the outline in the side tone, its top rim lighter, then the lit front face with a soft key light and rim.
    + `<path${hitClass ? ` class="${hitClass}"` : ''} d="${outline}" fill="${mix(colors.body, '#000000', .32)}"/>`
    + `<path d="${outline}" fill="${mix(colors.body, '#FFFFFF', .3)}" clip-path="url(#${id('t')})"/>`
    + `<path d="${front}" fill="url(#${id('b')})"/><path d="${front}" fill="url(#${id('k')})"/>`
    + `<path d="${rr(X + .6, Y + .6, W - 1.2, H - 1.2, R - .6)}" fill="none" stroke="url(#${id('r')})" stroke-width="1.2"/>`
    // Silver bezel, glass screen, glowing face, glass reflection.
    + `<path d="${rr(sx - 2, sy - 2, sw + 4, sh + 4, sr + 2)}" fill="url(#${id('z')})"/><path d="${rr(sx, sy, sw, sh, sr)}" fill="url(#${id('s')})"/>`
    + `<g clip-path="url(#${id('c')})">`
    + `<g class="mascot-glow" opacity=".85" filter="url(#${id('g')})">${faceMarkup(colors.eye)}</g>${faceMarkup(`url(#${id('e')})`)}`
    + `<path d="M${sx - 2} ${sy - 2}H${sx + sw * .62}L${sx + sw * .3} ${sy + sh * .52}H${sx - 2}Z" fill="#fff" opacity=".07"/>`
    + `<path d="M${sx + 5} ${sy + 4.5}Q${sx + sw * .3} ${sy + 2.6} ${sx + sw * .55} ${sy + 3.6}" fill="none" stroke="#fff" stroke-opacity=".22" stroke-width="1.6" stroke-linecap="round"/>`
    + `</g>`;
}

/** Menu-bar template (black on transparent; macOS tints it): the outline with the screen cut out and the face left in. */
export function mascotTemplateMarkup(uid: string) {
  const { x: sx, y: sy, w: sw, h: sh, r: sr } = SCREEN;
  return `<mask id="${uid}m"><rect width="100" height="100" fill="#fff"/><path d="${rr(sx, sy, sw, sh, sr)}" fill="#000"/>`
    + faceMarkup('#fff', '#fff') + `</mask><path d="${mascotOutline()}" fill="#000" mask="url(#${uid}m)"/>`;
}

export function mascotCompletionMarkup() {
  const { x, y, w, h, r } = SCREEN;
  const mint = '#8BE4CE', charcoal = '#182127';
  return `<path d="${mascotOutline()}" fill="${charcoal}"/>
    <path d="${rr(x, y, w, h, r)}" fill="none" stroke="#617277" stroke-width="2"/>
    ${faceMarkup(mint, mint)}
    <circle cx="79" cy="77" r="16" fill="${mint}" stroke="${charcoal}" stroke-width="3"/>
    <path d="M71 77l5.5 5.5L87 71" fill="none" stroke="${charcoal}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`;
}

/** App icon tile colours (top → bottom), a pale tint of the body. */
export const mascotTile = [mix(colors.body, '#FFFFFF', .9), mix(colors.body, '#FFFFFF', .78)] as const;
