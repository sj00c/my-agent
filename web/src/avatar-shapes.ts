import { avatarColors, avatarShapes, type AvatarColor, type AvatarShape, type BotProfile } from '../../shared/product';

/** Half of the avatar canvas; every shape is centred on (C, C) inside a 2C × 2C viewBox. */
export const C = 114.2705;
export const AVATAR_VIEWBOX = `0 0 ${2 * C} ${2 * C}`;
const TAU = Math.PI * 2;
const FIT = 228.44;
const round = (value: number) => Math.round(value * 100) / 100;

type Point = [number, number];
type Segment = ['M' | 'L', number, number] | ['Q', number, number, number, number] | ['C', number, number, number, number, number, number] | ['Z'];

/** Small path builder: moves, lines, cubic/quadratic curves, elliptical arcs as cubics, and rounded corners. */
class Path {
  readonly segments: Segment[] = [];
  move(x: number, y: number) { this.segments.push(['M', x, y]); return this; }
  line(x: number, y: number) { this.segments.push(['L', x, y]); return this; }
  curve(x1: number, y1: number, x2: number, y2: number, x: number, y: number) { this.segments.push(['C', x1, y1, x2, y2, x, y]); return this; }
  /** Rounds the corner at `at` between neighbours `from` and `to` with a quadratic of radius `radius`. */
  corner(from: Point, at: Point, to: Point, radius: number) {
    const toward = (point: Point): Point => { const dx = point[0] - at[0], dy = point[1] - at[1], length = Math.hypot(dx, dy) || 1; return [dx / length, dy / length]; };
    const a = toward(from), b = toward(to);
    const start: Point = [at[0] + a[0] * radius, at[1] + a[1] * radius], end: Point = [at[0] + b[0] * radius, at[1] + b[1] * radius];
    if (this.segments.length) this.line(start[0], start[1]); else this.move(start[0], start[1]);
    this.segments.push(['Q', at[0], at[1], end[0], end[1]]);
    return this;
  }
  /** Elliptical arc from angle a0 to a1 (radians, either direction), continuing from the current point. */
  arc(cx: number, cy: number, rx: number, ry: number, a0: number, a1: number) {
    const steps = Math.max(1, Math.ceil(Math.abs(a1 - a0) / (Math.PI / 2))), step = (a1 - a0) / steps, k = 4 / 3 * Math.tan(step / 4);
    for (let index = 0, angle = a0; index < steps; index++, angle += step) {
      const next = angle + step;
      const p0: Point = [cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)], p1: Point = [cx + rx * Math.cos(next), cy + ry * Math.sin(next)];
      this.curve(p0[0] - k * rx * Math.sin(angle), p0[1] + k * ry * Math.cos(angle), p1[0] + k * rx * Math.sin(next), p1[1] - k * ry * Math.cos(next), p1[0], p1[1]);
    }
    return this;
  }
  close() { this.segments.push(['Z']); return this; }
}

/** Closed Catmull-Rom spline through the points, as cubic Béziers. */
function smoothLoop(points: Point[]): Path {
  const path = new Path().move(points[0][0], points[0][1]), count = points.length;
  for (let index = 0; index < count; index++) {
    const previous = points[(index - 1 + count) % count], current = points[index], next = points[(index + 1) % count], after = points[(index + 2) % count];
    path.curve(current[0] + (next[0] - previous[0]) / 6, current[1] + (next[1] - previous[1]) / 6, next[0] - (after[0] - current[0]) / 6, next[1] - (after[1] - current[1]) / 6, next[0], next[1]);
  }
  return path.close();
}
const sampled = (point: (angle: number) => Point, count = 128) => smoothLoop(Array.from({ length: count }, (_, index) => point(index / count * TAU)));
const roundedPolygon = (points: Point[], radius: number | number[]) => {
  const path = new Path();
  points.forEach((point, index) => path.corner(points[(index - 1 + points.length) % points.length], point, points[(index + 1) % points.length], typeof radius === 'number' ? radius : radius[index % radius.length]));
  return path.close();
};
const regularPolygon = (radius: number, sides: number, corner: number | number[], rotation = 0) =>
  roundedPolygon(Array.from({ length: sides }, (_, index) => { const angle = rotation + index / sides * TAU; return [C + Math.cos(angle) * radius, C + Math.sin(angle) * radius] as Point; }), corner);
/** Outline of a union of circles [cx, cy, r], star-shaped around the centre. */
const circleUnion = (circles: [number, number, number][], count = 160) => sampled(angle => {
  const cos = Math.cos(angle), sin = Math.sin(angle);
  let reach = 0;
  for (const [x, y, r] of circles) {
    const dx = x - C, dy = y - C, along = cos * dx + sin * dy, discriminant = along * along - (dx * dx + dy * dy) + r * r;
    if (discriminant > 0) reach = Math.max(reach, along + Math.sqrt(discriminant));
  }
  return [C + cos * reach, C + sin * reach];
}, count);
const superellipse = (rx: number, ry: number, exponent: number) => sampled(angle => {
  const cos = Math.cos(angle), sin = Math.sin(angle);
  return [C + Math.sign(cos) * Math.abs(cos) ** (2 / exponent) * rx, C + Math.sign(sin) * Math.abs(sin) ** (2 / exponent) * ry];
});
const pill = (halfWidth: number, radius: number) => new Path().move(C - halfWidth + radius, C - radius).line(C + halfWidth - radius, C - radius)
  .arc(C + halfWidth - radius, C, radius, radius, -Math.PI / 2, Math.PI / 2).line(C - halfWidth + radius, C + radius)
  .arc(C - halfWidth + radius, C, radius, radius, Math.PI / 2, Math.PI * 3 / 2).close();
const capsule = (radius: number, halfHeight: number) => new Path().move(C - radius, C + halfHeight - radius).line(C - radius, C - halfHeight + radius)
  .arc(C, C - halfHeight + radius, radius, radius, Math.PI, TAU).line(C + radius, C + halfHeight - radius).arc(C, C + halfHeight - radius, radius, radius, 0, Math.PI).close();
const cylinder = (halfWidth: number, halfHeight: number, cap: number) => new Path().move(C - halfWidth, C - halfHeight + cap)
  .arc(C, C - halfHeight + cap, halfWidth, cap, Math.PI, TAU).line(C + halfWidth, C + halfHeight - cap).arc(C, C + halfHeight - cap, halfWidth, cap, 0, Math.PI).close();
const dome = (halfWidth: number, halfHeight: number, corner: number) => {
  const bottom = C + halfHeight;
  return new Path().move(C - halfWidth, bottom - corner).arc(C, bottom - corner, halfWidth, 2 * halfHeight - corner, Math.PI, TAU).line(C + halfWidth, bottom - corner)
    .curve(C + halfWidth, bottom, C + halfWidth, bottom, C + halfWidth - corner, bottom).line(C - halfWidth + corner, bottom)
    .curve(C - halfWidth, bottom, C - halfWidth, bottom, C - halfWidth, bottom - corner).close();
};
const arch = (radius: number, halfHeight: number, corner: number) => {
  const bottom = C + halfHeight, top = C - halfHeight + radius;
  return new Path().move(C - radius, top).arc(C, top, radius, radius, Math.PI, TAU).line(C + radius, bottom - corner)
    .curve(C + radius, bottom, C + radius, bottom, C + radius - corner, bottom).line(C - radius + corner, bottom)
    .curve(C - radius, bottom, C - radius, bottom, C - radius, bottom - corner).close();
};
const shield = (halfWidth: number, halfHeight: number, shoulder: number) => {
  const top = C - halfHeight, bottom = C + halfHeight;
  return new Path().move(C - halfWidth, top + shoulder).curve(C - halfWidth, top - 2, C - halfWidth * .5, top - 10, C, top - 10)
    .curve(C + halfWidth * .5, top - 10, C + halfWidth, top - 2, C + halfWidth, top + shoulder)
    .curve(C + halfWidth, C + halfHeight * .42, C + halfWidth * .62, bottom, C, bottom)
    .curve(C - halfWidth * .62, bottom, C - halfWidth, C + halfHeight * .42, C - halfWidth, top + shoulder).close();
};
/** Circle of `radius` centred at (C, centerY) with a rounded point at (C, tipY). */
const teardrop = (radius: number, tipY: number, centerY: number, corner: number) => {
  const ratio = Math.min(1, Math.max(-1, radius / (centerY - tipY))), across = Math.sqrt(1 - ratio * ratio);
  const right: Point = [C + radius * across, centerY - radius * ratio], left: Point = [C - radius * across, centerY - radius * ratio];
  const angle = Math.atan2(right[1] - centerY, right[0] - C);
  return new Path().corner(right, [C, tipY], left, corner).line(left[0], left[1]).arc(C, centerY, radius, radius, Math.PI - angle, angle).close();
};

const builders: Record<AvatarShape, () => Path> = {
  blob: () => new Path().move(C + C, C).arc(C, C, C, C, 0, TAU).close(),
  pebble: () => sampled(angle => { const r = 108 * (1 + .075 * (Math.sin(angle * 2 + 1.1) * .6 + Math.sin(angle * 3 - 1.1) * .4)); return [C + Math.cos(angle) * r, C + Math.sin(angle) * r * .98]; }),
  bean: () => sampled(angle => {
    const bump = (center: number) => { const distance = Math.abs(((angle - center + Math.PI) % TAU + TAU) % TAU - Math.PI); return Math.exp(-(distance * distance) / .4232); };
    const scale = 1 - .34 * bump(Math.PI) + .34 * .34 * bump(TAU);
    return [C + Math.cos(angle) * 94 * scale, C + Math.sin(angle) * 112 * scale];
  }),
  egg: () => sampled(angle => { const taper = (1 - Math.sin(angle)) / 2; return [C + Math.cos(angle) * 98 * (1 - .22 * taper * taper), C + Math.sin(angle) * 113]; }),
  squircle: () => superellipse(107, 107, 3.2),
  tablet: () => pill(114, 74),
  capsule: () => capsule(72, 113),
  cylinder: () => cylinder(94, 110, 48),
  hex: () => regularPolygon(114, 6, 20, Math.PI / 6),
  gem: () => superellipse(112, 113, 1.5),
  crystal: () => roundedPolygon(([[0, -1.04], [.52, -.51], [.52, .51], [0, 1.04], [-.52, .51], [-.52, -.51]] as Point[]).map(([x, y]) => [C + x * 108, C + y * 108] as Point), 24),
  wedge: () => regularPolygon(130, 3, [80, 60, 60], -Math.PI / 2),
  shield: () => shield(98, 108, 30),
  dome: () => dome(114, 82, 26),
  arch: () => arch(76, 113, 42),
  cloud: () => circleUnion([[C - 62, C + 26, 56], [C + 62, C + 26, 54], [C, C + 34, 62], [C - 24, C - 30, 62], [C + 38, C - 26, 54]]),
  teardrop: () => teardrop(88, C - 114, C + 26, 48),
  leaf: () => sampled(angle => { const sin = Math.sin(angle); return [C + Math.cos(angle) * 88 * Math.max(1 - sin * sin, 0) ** .25, C + sin * 113]; }),
  square: () => roundedPolygon([[C - 107, C - 107], [C + 107, C - 107], [C + 107, C + 107], [C - 107, C + 107]], 28),
  sparkle: () => roundedPolygon(Array.from({ length: 8 }, (_, index) => { const angle = -Math.PI / 2 + index * Math.PI / 4, r = index % 2 ? 46 : 114; return [C + Math.cos(angle) * r, C + Math.sin(angle) * r] as Point; }), [26, 22]),
  clover: () => circleUnion([[C - 38, C - 38, 58], [C + 38, C - 38, 58], [C + 38, C + 38, 58], [C - 38, C + 38, 58]]),
  flower: () => circleUnion([[C, C, .36 * C], ...Array.from({ length: 6 }, (_, index) => { const angle = -Math.PI / 2 + index * TAU / 6; return [C + .58 * C * Math.cos(angle), C + .58 * C * Math.sin(angle), .33 * C] as [number, number, number]; })], 240),
  heart: () => sampled(angle => {
    const sin = Math.sin(angle), x = 16 * sin * sin * sin * .92, y = -(13 * Math.cos(angle) - 4.4 * Math.cos(2 * angle) - 1.6 * Math.cos(3 * angle) - .6 * Math.cos(4 * angle));
    return [C + x * 7, C + y * 7];
  }, 96),
  house: () => roundedPolygon([[C - 100, C + 110], [C + 100, C + 110], [C + 100, C - 110 + 78], [C, C - 110], [C - 100, C - 110 + 78]], 29),
  star: () => roundedPolygon(Array.from({ length: 12 }, (_, index) => { const angle = -Math.PI / 2 + index * Math.PI / 6, r = index % 2 ? 76 : 116; return [C + Math.cos(angle) * r, C + Math.sin(angle) * r] as Point; }), [24, 20]),
};

/** Points along the outline (curves sampled) for measuring. */
function outline(path: Path): Point[] {
  const points: Point[] = []; let current: Point = [C, C], start: Point = [C, C];
  for (const segment of path.segments) {
    if (segment[0] === 'M') { current = start = [segment[1], segment[2]]; points.push(current); }
    else if (segment[0] === 'L') { current = [segment[1], segment[2]]; points.push(current); }
    else if (segment[0] === 'Q') {
      const [, x1, y1, x, y] = segment, [x0, y0] = current;
      for (let step = 1; step <= 8; step++) { const t = step / 8, u = 1 - t; points.push([u * u * x0 + 2 * u * t * x1 + t * t * x, u * u * y0 + 2 * u * t * y1 + t * t * y]); }
      current = [x, y];
    } else if (segment[0] === 'C') {
      const [, x1, y1, x2, y2, x, y] = segment, [x0, y0] = current;
      for (let step = 1; step <= 8; step++) { const t = step / 8, u = 1 - t; points.push([u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x, u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y]); }
      current = [x, y];
    } else current = start;
  }
  return points;
}

/** Centres the shape and scales its longer side to fill the canvas (bounded like the reference renderer). */
function normalized(path: Path): string {
  const points = outline(path);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of points) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const scale = Math.min(1.35, Math.max(.9, FIT / Math.max(maxX - minX, maxY - minY))), dx = C - (minX + maxX) / 2, dy = C - (minY + maxY) / 2;
  const x = (value: number) => round(C + (value + dx - C) * scale), y = (value: number) => round(C + (value + dy - C) * scale);
  return path.segments.map(segment => {
    if (segment[0] === 'Z') return 'Z';
    const [command, ...values] = segment;
    return command + values.map((value, index) => index % 2 ? y(value) : x(value)).join(' ');
  }).join('');
}

const pathCache = new Map<AvatarShape, string>();
export function avatarPath(shape: AvatarShape): string {
  let path = pathCache.get(shape);
  if (!path) { path = normalized(builders[shape]()); pathCache.set(shape, path); }
  return path;
}

/**
 * Eye capsule metrics per shape (width/height/gap/vertical shift in shape units) and the shape's apparent size,
 * which shrinks the eyes on shapes that fill the canvas more.
 */
const eyeMetrics: Record<AvatarShape, { width: number; height: number; gap: number; shiftY: number; size: number }> = {
  blob: { width: .26, height: .57, gap: .64, shiftY: .12, size: 1.17 },
  pebble: { width: .2392, height: .5244, gap: .5463, shiftY: .12, size: 1.2168 },
  bean: { width: .2028, height: .4446, gap: .4608, shiftY: .12, size: 1.17 },
  egg: { width: .2392, height: .5244, gap: .4337, shiftY: .113, size: 1.17 },
  squircle: { width: .2392, height: .5244, gap: .5632, shiftY: .12, size: 1.17 },
  tablet: { width: .2132, height: .4674, gap: .5878, shiftY: .02, size: 1.3923 },
  capsule: { width: .2106, height: .4617, gap: .3604, shiftY: .12, size: 1.17 },
  cylinder: { width: .2392, height: .5244, gap: .4787, shiftY: .12, size: 1.17 },
  hex: { width: .26, height: .57, gap: .64, shiftY: .12, size: 1.2519 },
  gem: { width: .2392, height: .5244, gap: .5012, shiftY: .12, size: 1.17 },
  crystal: { width: .1612, height: .3534, gap: .3712, shiftY: .12, size: 1.3806 },
  wedge: { width: .2132, height: .4674, gap: .4677, shiftY: .18, size: 1.3591 },
  shield: { width: .2679, height: .5873, gap: .4449, shiftY: .12, size: 1.17 },
  dome: { width: .2132, height: .4674, gap: .4787, shiftY: .106, size: 1.17 },
  arch: { width: .1924, height: .4218, gap: .448, shiftY: .16, size: 1.17 },
  cloud: { width: .2129, height: .4668, gap: .47, shiftY: .07, size: 1.3455 },
  teardrop: { width: .2078, height: .4555, gap: .4526, shiftY: .18, size: 1.3181 },
  leaf: { width: .1872, height: .4104, gap: .448, shiftY: .04, size: 1.17 },
  square: { width: .2553, height: .5598, gap: .5294, shiftY: .12, size: 1.0413 },
  sparkle: { width: .1838, height: .403, gap: .4122, shiftY: 0, size: 1.521 },
  clover: { width: .233, height: .5107, gap: .5591, shiftY: -.02, size: 1.0881 },
  flower: { width: .1929, height: .4229, gap: .383, shiftY: .12, size: 1.3923 },
  heart: { width: .1866, height: .409, gap: .4462, shiftY: .052, size: 1.3572 },
  house: { width: .2295, height: .5032, gap: .5125, shiftY: .185, size: 1.17 },
  star: { width: .1848, height: .4497, gap: .4191, shiftY: .12, size: 1.4976 },
};

export interface EyeCapsule { x: number; y: number; width: number; height: number; tilt: number }
/** Two upright capsules, nudged right of centre like the resting gaze of the reference avatars. */
export function avatarEyes(shape: AvatarShape): [EyeCapsule, EyeCapsule] {
  const metric = eyeMetrics[shape], scale = C / metric.size;
  const width = metric.width * scale * .95, height = metric.height * scale * .95, gap = metric.gap * C * .82;
  const y = C + (metric.shiftY - .05) * scale, x = C + .05 * C;
  return [{ x: x - gap / 2, y, width, height, tilt: 8 }, { x: x + gap / 2, y, width, height, tilt: 8 }];
}

/** Palette: swatch value plus the light/dark 135° gradients used for the avatar body. */
export const avatarPalette: Record<AvatarColor, { label: [string, string]; value: string; light: [string, string]; dark: [string, string] }> = {
  black: { label: ['검정', 'Black'], value: '#000000', light: ['#585858', '#000000'], dark: ['#FFFFFF', '#C2C2C2'] },
  brown: { label: ['갈색', 'Brown'], value: '#936439', light: ['#AE8968', '#855C36'], dark: ['#A27952', '#604227'] },
  red: { label: ['빨강', 'Red'], value: '#FF263C', light: ['#FF5667', '#E02135'], dark: ['#FF3E51', '#A21826'] },
  orange: { label: ['주황', 'Orange'], value: '#FF6700', light: ['#FF8838', '#E05B00'], dark: ['#FF781C', '#C24E00'] },
  yellow: { label: ['노랑', 'Yellow'], value: '#FF9800', light: ['#FFAF38', '#E08600'], dark: ['#FFA31C', '#C27400'] },
  green: { label: ['초록', 'Green'], value: '#00C972', light: ['#1CCF82', '#009957'], dark: ['#00C972', '#008048'] },
  cyan: { label: ['청록', 'Cyan'], value: '#00BCA6', light: ['#58D3C5', '#00A592'], dark: ['#1CC3B0', '#007769'] },
  blue: { label: ['파랑', 'Blue'], value: '#1084FE', light: ['#459FFE', '#0E74E0'], dark: ['#2A92FE', '#0C64C1'] },
  violet: { label: ['보라', 'Violet'], value: '#9159FE', light: ['#B792FE', '#804EE0'], dark: ['#9159FE', '#5C39A1'] },
  magenta: { label: ['자홍', 'Magenta'], value: '#FF309B', light: ['#FF77BE', '#E02A88'], dark: ['#FF47A6', '#A21E62'] },
  gray: { label: ['회색', 'Gray'], value: '#777777', light: ['#A6A6A6', '#696969'], dark: ['#B7B7B7', '#777777'] },
};

export const shapeLabels: Record<AvatarShape, [string, string]> = {
  blob: ['원', 'Blob'], pebble: ['조약돌', 'Pebble'], bean: ['콩', 'Bean'], egg: ['달걀', 'Egg'], squircle: ['스퀘어클', 'Squircle'],
  tablet: ['알약', 'Tablet'], capsule: ['캡슐', 'Capsule'], cylinder: ['원기둥', 'Cylinder'], hex: ['육각형', 'Hexagon'], gem: ['보석', 'Gem'],
  crystal: ['수정', 'Crystal'], wedge: ['삼각형', 'Wedge'], shield: ['방패', 'Shield'], dome: ['돔', 'Dome'], arch: ['아치', 'Arch'],
  cloud: ['구름', 'Cloud'], teardrop: ['물방울', 'Teardrop'], leaf: ['잎', 'Leaf'], square: ['사각형', 'Square'], sparkle: ['반짝임', 'Sparkle'],
  clover: ['클로버', 'Clover'], flower: ['꽃', 'Flower'], heart: ['하트', 'Heart'], house: ['집', 'House'], star: ['별', 'Star'],
};

// Deterministic defaults: the same FNV-1a + mix functions as the reference app, so a bot keeps its look across devices.
const fnv1a = (text: string) => { let hash = 2166136261; for (let index = 0; index < text.length; index++) { hash ^= text.charCodeAt(index); hash = Math.imul(hash, 16777619); } return hash >>> 0; };
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = state + 1831565813 | 0;
    let value = Math.imul(state ^ state >>> 15, 1 | state);
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}
const defaultColors = avatarColors.filter(color => color !== 'black');
const defaultShapes: AvatarShape[] = ['blob', 'cloud', 'square', 'sparkle', 'clover', 'heart', 'flower', 'teardrop', 'tablet', 'wedge', 'house', 'star', 'hex'];
export function defaultAvatarColor(seed: string): AvatarColor {
  // The reference XORs the hash with the same golden-ratio salt twice (colour seed, then RNG seed); the salts cancel.
  const next = random(fnv1a(seed));
  return defaultColors[Math.floor(next() * defaultColors.length)] ?? 'black';
}
export function defaultAvatarShape(seed: string): AvatarShape {
  let hash = fnv1a(seed) | 0;
  hash = Math.imul(hash ^ hash >>> 16, 73244475); hash = Math.imul(hash ^ hash >>> 13, 3266489909);
  return defaultShapes[((hash ^ hash >>> 16) >>> 0) % defaultShapes.length] ?? 'blob';
}

const isShape = (value: unknown): value is AvatarShape => avatarShapes.includes(value as AvatarShape);
const isColor = (value: unknown): value is AvatarColor => avatarColors.includes(value as AvatarColor);
/** Closest palette entry to a legacy six-digit identification colour (unset legacy grey is ignored). */
function paletteFromLegacy(hex: string | undefined): AvatarColor | undefined {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex) || hex.toLowerCase() === '#808080') return undefined;
  const rgb = (value: string) => [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16));
  const [r, g, b] = rgb(hex);
  let best: AvatarColor | undefined, distance = Infinity;
  for (const color of avatarColors) {
    const [pr, pg, pb] = rgb(avatarPalette[color].value), next = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
    if (next < distance) { distance = next; best = color; }
  }
  return best;
}

export type AvatarLook = Partial<Pick<BotProfile, 'avatar' | 'color' | 'avatarShape' | 'avatarColor'>>;
/** Effective shape/colour: explicit choice, else (colour only) the legacy identification colour, else derived from the seed. */
export function resolveAvatar(profile: AvatarLook | undefined, seed: string): { shape: AvatarShape; color: AvatarColor } {
  return {
    shape: isShape(profile?.avatarShape) ? profile.avatarShape : defaultAvatarShape(seed),
    color: isColor(profile?.avatarColor) ? profile.avatarColor : paletteFromLegacy(profile?.color) ?? defaultAvatarColor(seed),
  };
}
