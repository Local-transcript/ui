/**
 * The older appearance setting: brand + accent colour, shadow depth, halftone
 * dots and motion, one JSON pref (`appearance`). A core without looks still
 * uses it; look.ts turns it into a look and draws it. Also the swatches and
 * the colour helpers.
 */
import { getPref, setPref } from '../platform/prefs';

export interface Appearance {
  brand: string;
  accent: string;
  /** Multiplier for the hard offset shadows (0 = flat). */
  depth: number;
  halftone: boolean;
  motion: boolean;
}

export const DEFAULT_APPEARANCE: Appearance = {
  brand: '#e5eacd',
  accent: '#5b6f00',
  depth: 1,
  halftone: false,
  motion: true,
};

/** The previous Halftone default; a stored copy of it now means the standard look. */
export const OLD_HALFTONE_APPEARANCE: Appearance = {
  brand: '#f48ca8',
  accent: '#ff4e7e',
  depth: 1,
  halftone: true,
  motion: true,
};

export const BRAND_SWATCHES: ReadonlyArray<[string, string]> = [
  ['#e5eacd', 'Oat'],
  ['#f48ca8', 'Pink'],
  ['#ffd23f', 'Sunflower'],
  ['#9fd3ff', 'Sky'],
  ['#c9f27c', 'Lime'],
  ['#c4b0ff', 'Lilac'],
  ['#ffb38a', 'Peach'],
];

export const ACCENT_SWATCHES: ReadonlyArray<[string, string]> = [
  ['#5b6f00', 'Olive'],
  ['#ff4e7e', 'Hot pink'],
  ['#ff6a3d', 'Orange'],
  ['#2f6bff', 'Blue'],
  ['#00b37a', 'Green'],
  ['#a35cff', 'Violet'],
  ['#ffb000', 'Amber'],
];

export const PRESETS: ReadonlyArray<{ name: string; brand: string; accent: string }> = [
  { name: 'Granola', brand: '#e5eacd', accent: '#5b6f00' },
  { name: 'Halftone', brand: '#f48ca8', accent: '#ff4e7e' },
  { name: 'Sunflower', brand: '#ffd23f', accent: '#ff6a3d' },
  { name: 'Harbour', brand: '#9fd3ff', accent: '#2f6bff' },
  { name: 'Meadow', brand: '#c9f27c', accent: '#00b37a' },
];

const PREF = 'appearance';

export function isHex(v: string): boolean {
  return /^#[0-9a-f]{6}$/i.test(v);
}

/** Move each channel of `hex` towards `target` (0 or 255) by `k` (0..1). */
export function mix(hex: string, target: number, k: number): string {
  let out = '#';
  for (let i = 0; i < 3; i++) {
    const v = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
    out += Math.round(v + (target - v) * k).toString(16).padStart(2, '0');
  }
  return out;
}

/** `top` at `share` (0..1) over `below`. */
export function blend(top: string, below: string, share: number): string {
  const part = (hex: string, i: number): number => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2].map((i) => Math.round(part(top, i) * share + part(below, i) * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
}

function luminance(hex: string): number {
  const c = [0, 1, 2].map((i) => {
    const v = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

/** How strongly two `#rrggbb` colours differ, 1 to 21, not rounded. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Downward to two decimals, so a value just under the threshold never looks like a pass. */
export function contrastLabel(ratio: number): string {
  return (Math.floor((ratio + Number.EPSILON) * 100) / 100).toFixed(2);
}

export function readablePair(text: string, background: string, needed = 4.5): boolean {
  return contrast(text, background) >= needed;
}

/** Dots made from a brand colour: 38 % darker, or less until the text over them can be read. */
export function dotsFromBrand(brand: string, onBrand = '#292929'): string {
  if (brand === DEFAULT_APPEARANCE.brand) return '#b2c248';
  for (let share = 0.38; share >= 0; share -= 0.038) {
    const dots = mix(brand, 0, share);
    if (readablePair(onBrand, dots)) return dots;
  }
  return brand;
}

/** The text colour (black or white) with the best contrast on `hex`, and its ratio. */
export function textOn(hex: string): { color: '#000000' | '#ffffff'; ratio: number } {
  const onBlack = contrast(hex, '#000000');
  const onWhite = contrast(hex, '#ffffff');
  return onBlack >= onWhite ? { color: '#000000', ratio: onBlack } : { color: '#ffffff', ratio: onWhite };
}

function sameAppearance(a: Appearance, b: Appearance): boolean {
  return a.brand === b.brand && a.accent === b.accent && a.depth === b.depth && a.halftone === b.halftone && a.motion === b.motion;
}

/** Runtime values retained for an older core, and for the pre-look settings UI. */
export function themeVars(a: Appearance): Record<string, string> {
  const brand = a.brand.toLowerCase();
  const isDefault = brand === DEFAULT_APPEARANCE.brand;
  return {
    '--pink': brand,
    '--pink-deep': dotsFromBrand(brand),
    '--pink-wash': isDefault ? '#f2f6e1' : mix(brand, 255, 0.9),
    '--hot': a.accent.toLowerCase(),
    '--on-hot': textOn(a.accent).color,
    '--sk': `${a.depth}px`,
  };
}

/** Compatibility path for an older core that has no `look.*` methods. */
export function applyAppearance(a: Appearance, root: HTMLElement = document.documentElement): void {
  for (const [k, v] of Object.entries(themeVars(a))) root.style.setProperty(k, v);
  root.classList.toggle('noht', !a.halftone);
  root.classList.toggle('still', !a.motion);
}

export function normalizeAppearance(raw: unknown): Appearance {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Partial<Appearance>;
  const depth = typeof v.depth === 'number' && Number.isFinite(v.depth) ? Math.min(2, Math.max(0, v.depth)) : 1;
  const next: Appearance = {
    brand: typeof v.brand === 'string' && isHex(v.brand) ? v.brand.toLowerCase() : DEFAULT_APPEARANCE.brand,
    accent: typeof v.accent === 'string' && isHex(v.accent) ? v.accent.toLowerCase() : DEFAULT_APPEARANCE.accent,
    depth,
    halftone: typeof v.halftone === 'boolean' ? v.halftone : DEFAULT_APPEARANCE.halftone,
    motion: v.motion !== false,
  };
  return sameAppearance(next, OLD_HALFTONE_APPEARANCE) ? { ...DEFAULT_APPEARANCE } : next;
}

export function loadAppearance(): Appearance {
  try {
    return normalizeAppearance(JSON.parse(getPref(PREF) ?? 'null'));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function saveAppearance(patch: Partial<Appearance>): void {
  setPref(PREF, () => JSON.stringify({ ...loadAppearance(), ...patch }));
}
