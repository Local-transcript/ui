/**
 * A look: how the whole app is drawn, as data (colours, corners, frames,
 * shadow, spacing, capitals, dots, motion, fonts). The core keeps the look,
 * checks every change and owns the ready-made ones; this file knows the
 * format, the standard look, and is the only place that turns a look into CSS
 * values on <html>. Reading is tolerant: a missing or unknown value is the
 * standard one.
 */
import { DEFAULT_APPEARANCE, PRESETS, blend, contrast, dotsFromBrand, isHex, loadAppearance, mix, readablePair, textOn, type Appearance } from './theme';
import { coreCall, isOldCore, tryAgain, within as inTime } from '../platform/core';
import { ownSave } from '../platform/save-refusal';

export const STANDARD_COLOURS = {
  page: '#f7f7f2', // behind everything
  surface: '#ffffff', // cards, menus, buttons
  panel: '#eaebe5', // oat areas
  field: '#ffffff', // inside of inputs and lists
  fieldLine: '#d5d5d2', // their frame
  wash: '#f2f6e1', // focused input, active line, warnings
  text: '#292929',
  muted: '#4e4d4b', // secondary text
  faint: '#5c5a4e', // placeholder and disabled text
  link: '#5b6f00', // links, times; errors too while it is a red (see `danger`)
  line: '#d5d5d2', // frames
  rule: '#d5d5d2', // thin lines between rows
  bar: '#ffffff', // title bars, footer, recording screen
  onBar: '#292929',
  onBarSoft: '#4e4d4b', // secondary text on bar and selected
  barMark: '#5b6f00', // marks and small labels on bar and selected
  selected: '#e5eacd', // active tab, chosen card
  onSelected: '#292929',
  button: '#5b6f00', // strong button, ticked box
  onButton: '#ffffff',
  brand: '#e5eacd', // page heads, hovered rows
  onBrand: '#292929',
  accent: '#5b6f00', // the one main action, REC lamp, focus ring
  onAccent: '#ffffff',
  dots: '#b2c248', // dots on brand
  dotsQuiet: '#d5d5d2', // dots on panel, unplayed part of the wave
};
export type LookColour = keyof typeof STANDARD_COLOURS;
export const LOOK_COLOURS = Object.keys(STANDARD_COLOURS) as LookColour[];

export const TITLE_FONTS = ['archivo', 'jetbrains', 'system', 'system-serif', 'system-mono'] as const;
export const TEXT_FONTS = ['jetbrains', 'system', 'system-serif', 'system-mono'] as const;
type TitleFont = (typeof TITLE_FONTS)[number];
type TextFont = (typeof TEXT_FONTS)[number];

export interface Look {
  format: 1;
  base: 'light' | 'dark';
  colors: Record<LookColour, string>;
  corners: number;
  frame: number;
  shadow: { kind: 'hard' | 'soft' | 'none'; depth: number; color: string };
  spacing: number;
  caps: boolean;
  dots: boolean;
  motion: boolean;
  fonts: { titles: TitleFont; text: TextFont };
}
export interface LookState { look: Look; name?: string; id?: string; rev: number; fallback?: boolean; /** The stored look cannot be read right now; `look` is only the standard one. */ unread?: true }
export interface LookEntry { id: string; name: string; readyMade: boolean; look: Look }

/** A look the person saved. The core also lists their last own look ("Your last look"), which can only be used. */
export const isSaved = (entry: LookEntry): boolean => !entry.readyMade && entry.id !== 'last-own';

/** On `window`, after the core reported another look: Settings reads its list again. */
export const LOOK_CHANGED = 'look-changed';

export const lookApi = {
  get: () => coreCall<LookState>('look.get'),
  list: () => coreCall<LookEntry[]>('look.list'),
  use: (id: string) => coreCall<LookState>('look.use', { id }),
  set: (changes: LookChanges, partial = true) => coreCall<LookState & { changed: string[] }>('look.set', { changes, partial }),
  save: (name: string, replace = false) => coreCall<{ id: string; name: string; rev: number }>('look.save', { name, replace }),
  rename: (id: string, name: string) => coreCall<{ id: string; name: string; rev: number }>('look.rename', { id, name }),
  remove: (id: string) => coreCall<{ rev: number }>('look.delete', { id }),
  undo: (change?: number) => coreCall<LookState>('look.undo', change === undefined ? {} : { change }),
};

/** The core has a look but cannot read it right now: no reason to draw another one. */
class UnreadLook extends Error {
  constructor() { super('The look cannot be read right now. Try again in a moment.'); }
}
export const isUnread = (err: unknown): boolean => err instanceof UnreadLook;

/**
 * Ask the core for its look, or for a change of it, and draw the answer. If
 * another look was drawn since the question, this answer may be the older one:
 * then the core is asked for the look it has now.
 */
export async function drawAnswer(ask: () => Promise<LookState> = lookApi.get): Promise<LookState> {
  const before = drawings;
  const state = await ask();
  if (state.unread) throw new UnreadLook();
  if (before !== drawings) return ask === lookApi.get ? drawAnswer() : drawAnswer().catch(() => state);
  applyLook(readLook(state.look));
  return state;
}

/** Restore the core's canonical standard look; keep the local legacy fallback. */
export async function restoreStandardLook(): Promise<void> {
  try {
    await drawAnswer(() => lookApi.use('standard'));
  } catch (err) {
    // Drawn all the same; a core without looks must not seem to have one.
    if (active) void ownSave(Promise.reject(err)); // the next start brings the other look back
    applyLook(STANDARD_LOOK, active === null);
  }
}

/** Part of a look, as sent to change it. */
export type LookChanges = Partial<Omit<Look, 'format' | 'colors' | 'shadow' | 'fonts'>> & {
  colors?: Partial<Look['colors']>;
  shadow?: Partial<Look['shadow']>;
  fonts?: Partial<Look['fonts']>;
};

export const STANDARD_LOOK: Look = {
  format: 1,
  base: 'light',
  colors: STANDARD_COLOURS,
  corners: 12,
  frame: 1,
  shadow: { kind: 'soft', depth: 1, color: '#292929' },
  spacing: 1,
  caps: false,
  dots: false,
  motion: true,
  fonts: { titles: 'system-serif', text: 'system' },
};

/** The core's ready-made Night, mirrored for sealed UI screenshots and tests. */
export const NIGHT_LOOK: Look = {
  format: 1,
  base: 'dark',
  colors: {
    page: '#0b0c0e', surface: '#141518', panel: '#1b1d21', field: '#0f1012', fieldLine: '#6b707b',
    wash: '#22252a', text: '#ececee', muted: '#a3a6ad', faint: '#8a8d95', link: '#9dbdff',
    line: '#3d4149', rule: '#26282d', bar: '#141518', onBar: '#ececee', onBarSoft: '#b4b7be',
    barMark: '#ff8a7a', selected: '#2d3037', onSelected: '#ffffff', button: '#ececee', onButton: '#0b0c0e',
    brand: '#1b1d21', onBrand: '#ececee', accent: '#ff8a7a', onAccent: '#0b0c0e', dots: '#2c2f36', dotsQuiet: '#2c2f36',
  },
  corners: 14, frame: 1, shadow: { kind: 'none', depth: 0, color: '#000000' }, spacing: 1,
  caps: false, dots: false, motion: true, fonts: { titles: 'system', text: 'system' },
};

type Raw = Record<string, unknown>;
const record = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {});
const colour = (v: unknown, or: string): string => (typeof v === 'string' && isHex(v) ? v.toLowerCase() : or);
const within = (v: unknown, min: number, max: number, or: number): number =>
  typeof v === 'number' && v >= min && v <= max ? v : or;
const oneOf = <T,>(v: unknown, all: readonly T[], or: T): T => (all.includes(v as T) ? (v as T) : or);
const yesNo = (v: unknown, or: boolean): boolean => (typeof v === 'boolean' ? v : or);

/** Whatever came in, as a complete look. */
export function readLook(raw: unknown): Look {
  const v = record(raw);
  const [colors, shadow, fonts] = [record(v.colors), record(v.shadow), record(v.fonts)];
  const s = STANDARD_LOOK;
  return {
    format: 1,
    base: oneOf(v.base, ['light', 'dark'] as const, s.base),
    colors: Object.fromEntries(LOOK_COLOURS.map((k) => [k, colour(colors[k], s.colors[k])])) as Look['colors'],
    corners: within(v.corners, 0, 20, s.corners),
    frame: within(v.frame, 1, 4, s.frame),
    shadow: {
      kind: oneOf(shadow.kind, ['hard', 'soft', 'none'] as const, s.shadow.kind),
      depth: within(shadow.depth, 0, 2, s.shadow.depth),
      color: colour(shadow.color, s.shadow.color),
    },
    spacing: within(v.spacing, 0.8, 1.25, s.spacing),
    caps: yesNo(v.caps, s.caps),
    dots: yesNo(v.dots, s.dots),
    motion: yesNo(v.motion, s.motion),
    fonts: { titles: oneOf(fonts.titles, TITLE_FONTS, s.fonts.titles), text: oneOf(fonts.text, TEXT_FONTS, s.fonts.text) },
  };
}

/** Text and what it stands on, all at least 4.5:1. The same table as the core's. */
const PAIRS: ReadonlyArray<[on: LookColour, texts: LookColour[]]> = [
  ['page', ['text', 'muted', 'link']],
  ['surface', ['text', 'muted', 'faint', 'link']],
  ['panel', ['text', 'muted', 'faint', 'link']],
  ['field', ['text', 'faint']],
  ['wash', ['text', 'muted', 'faint', 'link']],
  ['bar', ['onBar', 'onBarSoft', 'barMark']],
  ['selected', ['onSelected', 'onBarSoft', 'barMark']],
  ['button', ['onButton']],
  ['brand', ['onBrand']],
  ['accent', ['onAccent']],
];
/** Only while dots are on. */
const DOT_PAIRS: typeof PAIRS = [['dots', ['onBrand']], ['dotsQuiet', ['text']]];

/** Every required pair can be read. Pairs of standard colours only are skipped, as in the core. */
export function readable(look: Look): boolean {
  const c = look.colors;
  const standard = (...names: LookColour[]): boolean => names.every((name) => c[name] === STANDARD_COLOURS[name]);
  const pairs = look.dots ? [...PAIRS, ...DOT_PAIRS] : PAIRS;
  if (!pairs.every(([on, texts]) => texts.every((text) => standard(text, on) || readablePair(c[text], c[on])))) return false;
  // The recording screen: accent dots at 55 % behind the text on the bar.
  return !look.dots || standard('onBar', 'accent', 'bar') || readablePair(c.onBar, blend(c.accent, c.bar, 0.55));
}

/**
 * A look the core ships is never refused there, even where the standard grey
 * is weak on its tint; so its copy is as good.
 */
const readyMade = (copy: string): boolean =>
  copy === JSON.stringify(NIGHT_LOOK) ||
  PRESETS.some(({ brand, accent }) => copy === JSON.stringify(fromAppearance({ ...DEFAULT_APPEARANCE, brand, accent })));

const inStep = (n: number, step: number): boolean => Math.abs(n / step - Math.round(n / step)) < 1e-6;

/**
 * The app's own copy of the look, for the first picture while the core is
 * still starting. It comes from the web view's storage, not from the core, so
 * it is checked as strictly as a change is there: exactly the format, every
 * value allowed, all text readable; or one of the ready-made looks. Anything else is `null` (standard look).
 */
export function checkedCopy(text: string | null): Look | null {
  if (!text || text.length > 4096) return null;
  try {
    const raw: unknown = JSON.parse(text);
    const look = readLook(raw);
    // Reading repairs; a copy that needed any repair, or holds more, is not ours.
    if (JSON.stringify(raw) !== JSON.stringify(look)) return null;
    const steps = inStep(look.corners, 1) && inStep(look.frame, 0.5) && inStep(look.shadow.depth, 0.25) && inStep(look.spacing, 0.05);
    return (steps && readable(look)) || readyMade(JSON.stringify(look)) ? look : null;
  } catch {
    return null;
  }
}

/** `look` with `changes` written over it. */
export function withChanges(look: Look, changes: LookChanges): Look {
  return {
    ...look,
    ...changes,
    colors: { ...look.colors, ...changes.colors },
    shadow: { ...look.shadow, ...changes.shadow },
    fonts: { ...look.fonts, ...changes.fonts },
  };
}

const OLD_HALFTONE: Appearance = { brand: '#f48ca8', accent: '#ff4e7e', depth: 1, halftone: true, motion: true };

const sameAppearance = (a: Appearance, b: Appearance): boolean =>
  a.brand.toLowerCase() === b.brand && a.accent.toLowerCase() === b.accent && a.depth === b.depth && a.halftone === b.halftone && a.motion === b.motion;

const textFor = (background: string, text: string, before: string): string =>
  text !== textOn(before).color && readablePair(text, background) ? text : textOn(background).color;

/** The older `appearance` setting as a look. The old Halftone default becomes the standard look. */
export function fromAppearance(a: Appearance): Look {
  if (sameAppearance(a, OLD_HALFTONE) || sameAppearance(a, DEFAULT_APPEARANCE)) return STANDARD_LOOK;
  const brand = a.brand.toLowerCase();
  const mark = readablePair(brand, STANDARD_LOOK.colors.bar) && readablePair(brand, STANDARD_LOOK.colors.selected) ? { barMark: brand } : {};
  const onBrand = textFor(brand, STANDARD_LOOK.colors.onBrand, STANDARD_LOOK.colors.brand);
  const own = brand !== DEFAULT_APPEARANCE.brand && {
    brand,
    onBrand,
    ...mark,
    dots: dotsFromBrand(brand, onBrand),
    wash: mix(brand, 255, 0.9),
  };
  return withChanges(STANDARD_LOOK, {
    colors: { ...own, accent: a.accent.toLowerCase(), onAccent: textOn(a.accent).color },
    shadow: { depth: a.depth },
    dots: a.halftone,
    motion: a.motion,
  });
}

// ----------------------------------------------------------------- drawing

/** A font with its own weights: titles, titles inside a row, then semi, bold, heavy text. */
const FONTS: Record<TitleFont, { stack: string; title: number; text: [number, number, number] }> = {
  archivo: { stack: '"Archivo Black", "Arial Black", Impact, sans-serif', title: 400, text: [600, 700, 800] },
  jetbrains: { stack: 'var(--font-mono)', title: 800, text: [600, 700, 800] },
  system: { stack: '"Adwaita Sans", "Segoe UI", "Noto Sans", "Helvetica Neue", system-ui, sans-serif', title: 600, text: [500, 600, 600] },
  'system-serif': { stack: 'ui-serif, Georgia, "Noto Serif", "Times New Roman", serif', title: 700, text: [600, 700, 700] },
  'system-mono': { stack: 'ui-monospace, "Adwaita Mono", Consolas, Menlo, "Noto Sans Mono", monospace', title: 700, text: [600, 700, 700] },
};

const SPACES = { '2xs': 4, xs: 6, sm: 8, md: 12, lg: 16, xl: 18, '2xl': 24, '3xl': 32, section: 48 };
const SHADOWS = { xs: 3, sm: 4, md: 5, lg: 7, xl: 9, stop: 6 };

/** The stripes of a switched-off button: the thin-line colour, as far as the text on them stays readable. */
function offStripe(text: string, surface: string, rule: string): string {
  for (const part of [1, 0.75, 0.5, 0.25]) {
    const stripe = blend(rule, surface, part);
    if (readablePair(text, stripe)) return stripe;
  }
  return surface;
}

/** The colour of `--name` for each colour of a look. */
const TOKEN: Record<LookColour, string> = {
  page: '--page', surface: '--paper', panel: '--panel', field: '--field', fieldLine: '--field-line', wash: '--pink-wash',
  text: '--ink', muted: '--mute', faint: '--faint', link: '--berry', line: '--frame', rule: '--rule',
  bar: '--bar', onBar: '--on-bar', onBarSoft: '--ink-soft', barMark: '--bar-mark', selected: '--selected', onSelected: '--on-selected',
  button: '--button', onButton: '--on-button', brand: '--pink', onBrand: '--on-brand', accent: '--hot', onAccent: '--on-hot',
  dots: '--pink-deep', dotsQuiet: '--rule-deep',
};

/** Reds for errors and Delete, for looks whose links have another colour. */
const REDS = { light: ['#c2185b', '#a3123f', '#7d0d2f'], dark: ['#ff8a7a', '#ffb4a8', '#ffd6cf'] };
const isRed = (hex: string): boolean => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
  return r > g + 60 && r > b + 60;
};
/** The colour of errors and Delete: the link colour if that is a red, else a red that can be read wherever they stand. */
export function danger({ base, colors: c }: Look): string {
  if (isRed(c.link)) return c.link;
  return REDS[base].find((red) => [c.page, c.surface, c.panel, c.wash].every((on) => readablePair(red, on))) ?? c.link;
}

/** Colours that the older settings could already change; alone they do not make "own colours". */
const TINTS: ReadonlySet<LookColour> = new Set(['brand', 'accent', 'wash', 'dots', 'barMark', 'onBrand', 'onAccent']);

const px = (n: number): string => `${Math.round(n * 100) / 100}px`;

/** The arrow of a list, in the colour of title-bar text on a block in the bar's colour. */
const arrow = (hex: string): string =>
  `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 8'%3E%3Cpath d='M1 1.5l5 5 5-5' fill='none' stroke='%23${hex.slice(1)}' stroke-width='2.2'/%3E%3C/svg%3E")`;

/**
 * The CSS values and classes of a look. Structural tokens are always written
 * so a look can leave the style sheet's standard values.
 */
export function lookStyle(look: Look): { vars: Record<string, string>; classes: string[] } {
  const c = look.colors;
  const vars: Record<string, string> = { 'color-scheme': look.base };
  for (const name of LOOK_COLOURS) vars[TOKEN[name]] = c[name];
  // Frames of controls on a title bar, where the usual line would not be seen.
  vars['--bar-line'] = contrast(c.line, c.bar) >= 1.5 ? c.line : c.onBar;
  if (danger(look) !== c.link) vars['--danger'] = danger(look);
  vars['--off-stripe'] = offStripe(c.faint, c.surface, c.rule);
  vars['--record-lamp'] = contrast(c.accent, c.bar) >= 3 ? c.accent : c.onBar;
  // Empty cells of a level meter on the bar and on brand; the loudest cells must differ from both.
  vars['--level-off'] = blend(c.onBar, c.bar, 0.2);
  if (contrast(c.rule, c.onBrand) < 4.5) vars['--level-off-brand'] = blend(c.onBrand, c.brand, 0.2);
  if (contrast(c.accent, c.brand) < 1.3) vars['--level-hot-brand'] = c.onBrand;
  vars['--select-block'] = c.bar;
  vars['--select-arrow'] = arrow(c.onBar);

  vars['--corner'] = px(look.corners);
  vars['--corner-sm'] = px(Math.round(look.corners * 0.7));
  vars['--frame-w'] = px(look.frame);
  vars['--small-w'] = px(Math.min(look.frame, 2));
  vars['--thin-w'] = px(Math.min(look.frame, 1.5));
  if (look.frame < 2) Object.assign(vars, { '--edge': px(look.frame * 3), '--edge-sm': '3px', '--edge-xs': '2px' });
  else Object.assign(vars, { '--edge': '12px', '--edge-sm': '6px', '--edge-xs': '4px' });

  const { kind, depth, color } = look.shadow;
  vars['--shadow'] = color;
  vars['--sk'] = px(depth);
  for (const [name, n] of Object.entries(SHADOWS)) {
    vars[`--sh-${name}`] =
      kind === 'none' ? '0 0 #0000' : kind === 'soft' ? `0 ${px((n * depth) / 2)} ${px(n * 4 * depth)} ${color}40` : `${px(n * depth)} ${px(n * depth)} 0 ${color}`;
  }
  vars['--sh-focus'] = kind === 'hard' ? `${px(4 * depth)} ${px(4 * depth)} 0 ${c.accent}` : `0 0 0 2px ${c.accent}`;
  vars['--sh-stop'] = kind === 'hard' ? `${px(6 * depth)} ${px(6 * depth)} 0 ${c.onBar}` : kind === 'none' ? '0 0 #0000' : `0 ${px(3 * depth)} ${px(24 * depth)} ${color}40`;

  if (look.spacing !== 1) for (const [name, n] of Object.entries(SPACES)) vars[`--space-${name}`] = px(n * look.spacing);
  vars['--caps'] = look.caps ? 'uppercase' : 'none';
  const [titles, text] = [FONTS[look.fonts.titles], FONTS[look.fonts.text]];
  vars['--font-display'] = titles.stack;
  vars['--display-weight'] = vars['--display-weight-in'] = String(titles.title);
  vars['--font-text'] = text.stack;
  ['semi', 'bold', 'heavy'].forEach((name, i) => (vars[`--weight-${name}`] = String(text.text[i])));

  const classes = [
    !look.dots && 'noht no-dots',
    !look.motion && 'still',
    !look.caps && 'no-caps',
    kind !== 'hard' && 'no-jump',
    look.corners > 0 && 'rounded',
    c.bar === c.surface && 'quiet-bar',
    LOOK_COLOURS.some((k) => !TINTS.has(k) && c[k] !== STANDARD_COLOURS[k]) && 'own-colours',
  ].flatMap((x) => (x ? x.split(' ') : []));
  return { vars, classes };
}

let active: Look | null = null;
/** Counts the looks drawn: an answer asked for before the last one may be out of date. */
let drawings = 0;
const watchers = new Set<() => void>();

/** The look on screen; null while the core has no looks (or has not said so yet). */
export const activeLook = (): Look | null => active;
export function watchLook(changed: () => void): () => void {
  watchers.add(changed);
  return () => watchers.delete(changed);
}

const CLASSES = ['noht', 'no-dots', 'still', 'no-caps', 'no-jump', 'rounded', 'quiet-bar', 'own-colours'];
let drawn: string[] = [];

/**
 * Draw the app in this look. `converted` = made from the older setting, where
 * "dots off" always left the dots of title bars, tool heads and the desk.
 */
export function applyLook(look: Look, converted = false, root: HTMLElement = document.documentElement, leaveCopy = false): void {
  const { vars, classes } = lookStyle(look);
  for (const name of drawn) if (!(name in vars)) root.style.removeProperty(name);
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
  drawn = Object.keys(vars);
  for (const name of CLASSES) root.classList.toggle(name, classes.includes(name) && !(converted && name === 'no-dots'));
  if (!leaveCopy) keepCopy(converted ? null : look);
  const next = converted ? null : look;
  if (JSON.stringify(next) === JSON.stringify(active)) return;
  active = next;
  drawings++;
  watchers.forEach((changed) => changed());
}

const COPY = 'look-copy';

/** The look the core gave, for the next start. None when the core has no looks. */
function keepCopy(look: Look | null): void {
  try {
    if (look) localStorage.setItem(COPY, JSON.stringify(look));
    else localStorage.removeItem(COPY);
  } catch {
    /* best-effort: only the first picture depends on it */
  }
}

/** Before the core answers: the look of last time if its copy is sound, else the older setting, else the standard one (the style sheet). */
export function applyFirstLook(): void {
  try {
    const copy = checkedCopy(localStorage.getItem(COPY));
    if (copy) applyLook(copy);
    // Never had a look from the core: this webview may know the older setting.
    else if (localStorage.getItem('appearance')) applyLook(fromAppearance(loadAppearance()), true);
  } catch {
    /* no storage */
  }
}

/** A look read at the start or after an event may not hang for ever. */
const READ_MS = 10_000;
let trying = false;

/** Read the core's look and draw it. False: this core has no looks, so the older setting is drawn. */
async function drawCoreLook(legacy: Appearance): Promise<boolean> {
  try {
    await inTime(READ_MS, drawAnswer());
    return true;
  } catch (err) {
    if (!isOldCore(err)) throw err;
    applyLook(fromAppearance(legacy), true);
    return false;
  }
}

/** After a failed read: try again with growing pauses. What is on screen stays until then. */
export function readLookAgain(legacy: Appearance): void {
  if (trying) return;
  trying = true;
  void tryAgain(async () => {
    if (await drawCoreLook(legacy)) window.dispatchEvent(new Event(LOOK_CHANGED));
  }).finally(() => { trying = false; });
}

/** Load the core-owned look before first paint. Older cores keep today's setting. */
export async function loadAndApplyLook(legacy: Appearance, coreAvailable: boolean): Promise<boolean> {
  // No core this time says nothing about its looks: the copy for the next start stays.
  if (!coreAvailable) {
    applyLook(fromAppearance(legacy), true, undefined, true);
    return false;
  }
  try {
    return await drawCoreLook(legacy);
  } catch {
    // The copy of last time is on screen already; without one, the older setting.
    if (!active) applyLook(fromAppearance(legacy), true);
    readLookAgain(legacy);
    return false;
  }
}
