import { avatarColors, avatarFaces, avatarShapes, type AvatarColor, type AvatarFace, type AvatarShape, type BotProfile } from '../../shared/product';

/** Every avatar is drawn in a 100 × 100 viewBox. */
export const AVATAR_VIEWBOX = '0 0 100 100';
/** Eye and brow ink on every body colour. */
export const AVATAR_INK = '#1C1820';

/** Where a face sits on a shape: centre (x, y), distance between the eyes, and a scale for eye size. */
export interface FaceAnchor { x: number; y: number; gap: number; k: number }
interface ShapeSpec { d: string; face: FaceAnchor; label: [string, string] }

/** Flat silhouettes; each carries its own face anchor so any face sits right on it. */
const shapes: Record<AvatarShape, ShapeSpec> = {
  twin: { d: 'M12 74V48C12 31 19 22 30 22C38 22 43 27 46 33Q50 30 54 33C57 27 62 22 70 22C81 22 88 31 88 48V74Q88 89 73 89H27Q12 89 12 74Z', face: { x: 50, y: 64, gap: 24, k: 1.15 }, label: ['쌍둥이 귀', 'Twin'] },
  peanut: { d: 'M60.28 48.31A24 24 0 1 1 39.72 48.31A21 21 0 1 1 60.28 48.31Z', face: { x: 50, y: 32, gap: 16, k: 1.035 }, label: ['눈사람', 'Snowman'] },
  pail: { d: 'M20.03 29.84Q22 18 34 18L66 18Q78 18 79.97 29.84L88.03 78.16Q90 90 78 90L22 90Q10 90 11.97 78.16Z', face: { x: 50, y: 62, gap: 22, k: 1.15 }, label: ['양동이', 'Pail'] },
  lean: { d: 'M24.52 25.56Q28 12 42 12L78 12Q92 12 88.52 25.56L75.48 76.44Q72 90 58 90L22 90Q8 90 11.48 76.44Z', face: { x: 50, y: 56, gap: 20, k: 1.15 }, label: ['기울기', 'Lean'] },
  tuck: { d: 'M16 50C16 28 20 10 30 10C36 10 38 20 42 24C46 22 54 22 58 24C62 20 64 10 70 10C80 10 84 28 84 50C84 76 70 90 50 90C30 90 16 76 16 50Z', face: { x: 50, y: 60, gap: 22, k: 1.15 }, label: ['뾰족 귀', 'Ears'] },
  acorn: { d: 'M10 44C10 25 29 12 50 12C71 12 90 25 90 44C90 49 86 52 81 52C80 73 68 89 50 91C32 89 20 73 19 52C14 52 10 49 10 44Z', face: { x: 50, y: 64, gap: 20, k: 1.15 }, label: ['도토리', 'Acorn'] },
  bell: { d: 'M50 10C68 10 76 26 76 46C76 62 82 72 90 80C92 84 90 90 84 90H16C10 90 8 84 10 80C18 72 24 62 24 46C24 26 32 10 50 10Z', face: { x: 50, y: 58, gap: 18, k: 1.15 }, label: ['종', 'Bell'] },
  mushroom: { d: 'M6 50C6 26 26 10 50 10C74 10 94 26 94 50C94 56 88 58 82 57C74 56 70 58 70 66V80Q70 90 60 90H40Q30 90 30 80V66C30 58 26 56 18 57C12 58 6 56 6 50Z', face: { x: 50, y: 42, gap: 26, k: 1.15 }, label: ['버섯', 'Mushroom'] },
  step: { d: 'M25.64 12.88H53.48Q60.44 12.88 60.44 19.84V30.28Q60.44 37.24 67.4 37.24H80.16Q88.28 37.24 88.28 45.36V68.56Q88.28 85.96 70.88 85.96H29.12Q12.88 85.96 12.88 69.72V27.96Q12.88 12.88 25.64 12.88Z', face: { x: 48.8, y: 59.3, gap: 27.8, k: 1.147 }, label: ['계단', 'Step'] },
  scoop: { d: 'M10.56 25.64Q10.56 19.84 16.36 24.48C37.24 39.56 63.92 34.92 82.48 18.68Q87.12 15.2 89.44 22.16C97.56 55.8 82.48 83.64 53.48 85.96C24.48 88.28 5.92 65.08 10.56 25.64Z', face: { x: 50, y: 58.1, gap: 29.2, k: 1.205 }, label: ['그릇', 'Scoop'] },
  slip: { d: 'M33.76 12.88H77.84Q87.12 12.88 83.64 23.32L72.04 45.36Q69.72 50 75.52 50H84.8Q91.76 50 88.28 58.12L77.84 80.16Q75.52 85.96 67.4 85.96H19.84Q11.72 85.96 15.2 77.84L27.96 50Q30.28 45.36 24.48 45.36H15.2Q8.24 45.36 11.72 38.4L23.32 18.68Q26.8 12.88 33.76 12.88Z', face: { x: 51.2, y: 60.4, gap: 26.7, k: 1.102 }, label: ['번개', 'Zigzag'] },
  hook: { d: 'M40.72 12.88H68.56Q85.96 12.88 85.96 30.28V66.24Q85.96 87.12 65.08 87.12H31.44Q12.88 87.12 12.88 68.56V54.64Q12.88 43.04 24.48 40.72Q37.24 38.4 32.6 27.96L29.12 22.16Q25.64 12.88 40.72 12.88Z', face: { x: 50, y: 62.8, gap: 27.3, k: 1.125 }, label: ['갈고리', 'Hook'] },
  sway: { d: 'M24.48 14.04C39.56 8.24 62.76 15.2 76.68 11.72Q85.96 9.4 84.8 18.68L80.16 37.24C76.68 52.32 87.12 60.44 87.12 70.88Q87.12 83.64 74.36 85.96C56.96 90.6 37.24 83.64 22.16 87.12Q12.88 89.44 14.04 80.16L18.68 59.28C23.32 43.04 12.88 32.6 12.88 24.48Q12.88 17.52 24.48 14.04Z', face: { x: 51.2, y: 58.1, gap: 27.3, k: 1.125 }, label: ['물결', 'Sway'] },
  ledge: { d: 'M19.84 25.64L33.76 18.68Q38.4 16.36 43.04 19.84L53.48 27.96Q59.28 32.6 53.48 37.24L47.68 41.88H84.8Q92.92 41.88 90.6 50L81.32 72.04Q77.84 81.32 68.56 81.32H23.32Q8.24 81.32 8.24 66.24V45.36Q8.24 32.6 19.84 25.64Z', face: { x: 47.7, y: 61.6, gap: 29.2, k: 1.205 }, label: ['턱', 'Ledge'] },
  lilt: { d: 'M18.68 38.4L48.84 10.56Q54.64 5.92 60.44 11.72L75.52 25.64Q81.32 31.44 75.52 36.08L67.4 41.88Q63.92 45.36 69.72 47.68L83.64 51.16Q90.6 52.32 88.28 60.44L82.48 77.84Q80.16 85.96 70.88 85.96H29.12Q14.04 85.96 14.04 70.88V48.84Q14.04 41.88 18.68 38.4Z', face: { x: 48.8, y: 65.1, gap: 27.3, k: 1.125 }, label: ['모서리', 'Lilt'] },
  cleft: { d: 'M27.96 10.56H43.04Q48.84 10.56 48.84 17.52V31.44Q48.84 37.24 54.64 37.24Q60.44 37.24 60.44 31.44V23.32Q60.44 17.52 67.4 19.84Q84.8 25.64 84.8 43.04V69.72Q84.8 88.28 66.24 88.28H33.76Q16.36 88.28 16.36 70.88V26.8Q16.36 10.56 27.96 10.56Z', face: { x: 50, y: 61.6, gap: 27.0, k: 1.113 }, label: ['홈', 'Notch'] },
  drift: { d: 'M15.2 29.12C37.24 36.08 56.96 17.52 81.32 23.32Q91.76 25.64 88.28 34.92L81.32 53.48Q77.84 61.6 84.8 69.72Q90.6 77.84 81.32 79C59.28 72.04 39.56 90.6 17.52 83.64Q7.08 81.32 10.56 72.04L17.52 52.32Q21 44.2 14.04 37.24Q5.92 27.96 15.2 29.12Z', face: { x: 50, y: 57.0, gap: 28.4, k: 1.17 }, label: ['깃발', 'Flag'] },
  turn: { d: 'M25.64 15.2H65.08Q81.32 15.2 81.32 31.44V39.56Q81.32 46.52 74.36 46.52H67.4Q60.44 46.52 60.44 53.48V74.36Q60.44 85.96 47.68 85.96H25.64Q11.72 85.96 11.72 72.04V29.12Q11.72 15.2 25.64 15.2Z', face: { x: 37.2, y: 58.1, gap: 23.1, k: 0.952 }, label: ['꺾임', 'Turn'] },
};

export const avatarPath = (shape: AvatarShape) => shapes[shape].d;
export const avatarFaceAnchor = (shape: AvatarShape) => shapes[shape].face;
export const shapeLabels = Object.fromEntries(avatarShapes.map(shape => [shape, shapes[shape].label])) as Record<AvatarShape, [string, string]>;

/** One drawable part of a face, in viewBox units. `eye` parts blink and follow the pointer; brows only follow. */
export type FacePart =
  | { kind: 'ellipse'; role: 'eye'; cx: number; cy: number; rx: number; ry: number }
  | { kind: 'path'; role: 'eye' | 'brow'; d: string; fill: boolean; width: number };

const r2 = (value: number) => Math.round(value * 100) / 100;
const dot = (x: number, y: number, k: number, r = 4): FacePart => ({ kind: 'ellipse', role: 'eye', cx: r2(x), cy: r2(y), rx: r2(r * k), ry: r2(r * 1.15 * k) });
/** Curved closed eye: `up` is a happy arc (∩), otherwise a resting one (∪). */
const arc = (x: number, y: number, k: number, up: boolean): FacePart => ({
  kind: 'path', role: 'eye', fill: false, width: r2(2.8 * k),
  d: `M${r2(x - 4.3 * k)} ${r2(y + (up ? 1.6 : -0.6) * k)}Q${r2(x)} ${r2(y + (up ? -4.4 : 3.6) * k)} ${r2(x + 4.3 * k)} ${r2(y + (up ? 1.6 : -0.6) * k)}`,
});
const brow = (x1: number, y1: number, x2: number, y2: number, k: number, lift = 0): FacePart => ({
  kind: 'path', role: 'brow', fill: false, width: r2(2.5 * k),
  d: `M${r2(x1)} ${r2(y1)}Q${r2((x1 + x2) / 2)} ${r2((y1 + y2) / 2 - lift * k)} ${r2(x2)} ${r2(y2)}`,
});
/** Half-lidded eye: a disc with a flat top. */
const drowsy = (x: number, y: number, k: number): FacePart => {
  const r = 4.2 * k, top = y - 0.4 * k;
  return { kind: 'path', role: 'eye', fill: true, width: 0, d: `M${r2(x - r)} ${r2(top)}H${r2(x + r)}A${r2(r)} ${r2(r)} 0 0 1 ${r2(x - r)} ${r2(top)}Z` };
};

type FaceBuilder = (f: FaceAnchor) => FacePart[];
const sides = [-1, 1] as const;
const faces: Record<AvatarFace, { build: FaceBuilder; label: [string, string] }> = {
  plain: { label: ['기본', 'Plain'], build: f => sides.map(s => dot(f.x + s * f.gap / 2, f.y, f.k)) },
  happy: { label: ['웃음', 'Happy'], build: f => sides.map(s => arc(f.x + s * f.gap / 2, f.y, f.k, true)) },
  rest: { label: ['감은 눈', 'Resting'], build: f => sides.map(s => arc(f.x + s * f.gap / 2, f.y, f.k, false)) },
  wink: { label: ['윙크', 'Wink'], build: f => [dot(f.x - f.gap / 2, f.y, f.k), arc(f.x + f.gap / 2, f.y, f.k, true)] },
  glance: { label: ['곁눈', 'Glance'], build: f => sides.map(s => dot(f.x + s * f.gap / 2 - 2.4 * f.k, f.y + 0.4 * f.k, f.k, 3.6)) },
  up: { label: ['올려다봄', 'Looking up'], build: f => sides.map(s => dot(f.x + s * f.gap / 2 + 1.4 * f.k, f.y - 1.6 * f.k, f.k, 3.8)) },
  wide: { label: ['멀리 뜬 눈', 'Wide-set'], build: f => sides.map(s => dot(f.x + s * f.gap * 0.58, f.y, f.k, 3.2)) },
  keen: { label: ['집중', 'Keen'], build: f => sides.flatMap(s => { const x = f.x + s * f.gap / 2; return [dot(x, f.y, f.k, 3.7), brow(x - 4 * f.k, f.y - 9.2 * f.k, x + 4 * f.k, f.y - 9.2 * f.k, f.k, 1.6)]; }) },
  hopeful: { label: ['기대', 'Hopeful'], build: f => sides.flatMap(s => { const x = f.x + s * f.gap / 2; return [dot(x, f.y, f.k), brow(x - s * 4 * f.k, f.y - 11 * f.k, x + s * 4 * f.k, f.y - 9 * f.k, f.k)]; }) },
  wry: {
    label: ['한쪽 눈썹', 'Wry'],
    build: f => {
      const l = f.x - f.gap / 2, r = f.x + f.gap / 2, k = f.k;
      return [dot(l, f.y, k, 3.7), dot(r, f.y, k, 3.7), brow(l - 4 * k, f.y - 9 * k, l + 4 * k, f.y - 9 * k, k), brow(r - 4 * k, f.y - 9.6 * k, r + 4.4 * k, f.y - 12.4 * k, k)];
    },
  },
  drowsy: { label: ['졸림', 'Drowsy'], build: f => sides.map(s => drowsy(f.x + s * f.gap / 2, f.y, f.k)) },
};

export const avatarFaceParts = (shape: AvatarShape, face: AvatarFace) => faces[face].build(shapes[shape].face);
export const faceLabels = Object.fromEntries(avatarFaces.map(face => [face, faces[face].label])) as Record<AvatarFace, [string, string]>;

/** Vivid flat palette; the body gets a barely-there top-to-bottom tonal shift (`top` → `bottom`). */
export const avatarPalette: Record<AvatarColor, { label: [string, string]; value: string; top: string; bottom: string }> = {
  red: { label: ['빨강', 'Red'], value: '#FF4438', top: '#FF5348', bottom: '#F24135' },
  orange: { label: ['주황', 'Orange'], value: '#FF7F11', top: '#FF8924', bottom: '#F27910' },
  yellow: { label: ['노랑', 'Yellow'], value: '#FFC514', top: '#FFCA27', bottom: '#F2BB13' },
  lime: { label: ['연두', 'Lime'], value: '#8ED81C', top: '#97DB2E', bottom: '#87CD1B' },
  green: { label: ['초록', 'Green'], value: '#16C26F', top: '#29C77B', bottom: '#15B869' },
  cyan: { label: ['청록', 'Cyan'], value: '#12BCD9', top: '#25C1DC', bottom: '#11B3CE' },
  blue: { label: ['파랑', 'Blue'], value: '#2F78FF', top: '#4083FF', bottom: '#2D72F2' },
  violet: { label: ['보라', 'Violet'], value: '#7D4BFF', top: '#8759FF', bottom: '#7747F2' },
  magenta: { label: ['자홍', 'Magenta'], value: '#E93CCF', top: '#EB4CD3', bottom: '#DD39C5' },
  pink: { label: ['분홍', 'Pink'], value: '#FF4A8D', top: '#FF5896', bottom: '#F24686' },
};

/** FNV-1a, then an avalanche mix per draw, so the same bot id always gets the same look on every device. */
function seeded(seed: string) {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index++) { hash ^= seed.charCodeAt(index); hash = Math.imul(hash, 16777619); }
  let state = hash >>> 0;
  return (count: number) => {
    state = Math.imul(state ^ state >>> 16, 0x7feb352d);
    state = Math.imul(state ^ state >>> 15, 0x846ca68b);
    state = (state ^ state >>> 16) >>> 0;
    return state % count;
  };
}
/** Default look for a bot that has not picked one: shape, face and colour drawn from its id. */
export function defaultAvatar(seed: string): { shape: AvatarShape; face: AvatarFace; color: AvatarColor } {
  const next = seeded(seed);
  return { shape: avatarShapes[next(avatarShapes.length)], face: avatarFaces[next(avatarFaces.length)], color: avatarColors[next(avatarColors.length)] };
}

const isShape = (value: unknown): value is AvatarShape => avatarShapes.includes(value as AvatarShape);
const isFace = (value: unknown): value is AvatarFace => avatarFaces.includes(value as AvatarFace);
const isColor = (value: unknown): value is AvatarColor => avatarColors.includes(value as AvatarColor);
/** Closest palette entry to a six-digit identification colour (unset grey is ignored). */
function paletteFromHex(hex: string | undefined): AvatarColor | undefined {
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

export type AvatarLook = Partial<Pick<BotProfile, 'avatar' | 'color' | 'avatarShape' | 'avatarFace' | 'avatarColor'>>;
/** Effective look: explicit choice, else (colour only) the identification colour, else derived from the seed. */
export function resolveAvatar(profile: AvatarLook | undefined, seed: string): { shape: AvatarShape; face: AvatarFace; color: AvatarColor } {
  const fallback = defaultAvatar(seed);
  return {
    shape: isShape(profile?.avatarShape) ? profile.avatarShape : fallback.shape,
    face: isFace(profile?.avatarFace) ? profile.avatarFace : fallback.face,
    color: isColor(profile?.avatarColor) ? profile.avatarColor : paletteFromHex(profile?.color) ?? fallback.color,
  };
}
