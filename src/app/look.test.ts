import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lookCore } from '../../e2e/look-screens';
import { DEFAULT_APPEARANCE, PRESETS, contrast, themeVars } from './theme';
import { NIGHT_LOOK, STANDARD_LOOK, activeLook, applyFirstLook, applyLook, checkedCopy, fromAppearance, loadAndApplyLook, lookStyle, readLook, readable, withChanges } from './look';

describe('look data', () => {
  it('fills missing or malformed fields from format 1 defaults', () => {
    expect(readLook({ format: 1, colors: { text: 'red' }, corners: 80, fonts: { titles: 'comic' } })).toEqual(STANDARD_LOOK);
    expect(readLook(null)).toEqual(STANDARD_LOOK);
  });

  it('converts the old setting to the same CSS values as before', () => {
    const old = { ...DEFAULT_APPEARANCE, brand: '#9fd3ff', accent: '#2f6bff', depth: 0.75, halftone: false };
    const expected = themeVars(old);
    const converted = lookStyle(fromAppearance(old)).vars;
    for (const [key, value] of Object.entries(expected)) expect(converted[key]).toBe(value);
    expect(lookStyle(fromAppearance(old)).vars['--sk']).toBe('0.75px');
  });

  it('keeps bounded, typed values and maps looks into CSS', () => {
    const custom = withChanges(STANDARD_LOOK, { base: 'dark', corners: 12, frame: 1.5, spacing: 1.1, caps: false, dots: false });
    const style = lookStyle(custom);
    expect(style.vars['color-scheme']).toBe('dark');
    expect(style.vars['--corner']).toBe('12px');
    expect(style.vars['--frame-w']).toBe('1.5px');
    expect(style.vars['--space-md']).toBe('13.2px');
    expect(style.classes).toContain('no-caps');
    expect(style.classes).toContain('no-dots');
  });
});

describe('the copy for the first picture', () => {
  const check = (value: unknown) => checkedCopy(JSON.stringify(value));

  it('is used only when it is a whole, valid look', () => {
    expect(check(STANDARD_LOOK)).toEqual(STANDARD_LOOK);
    expect(check(NIGHT_LOOK)).toEqual(NIGHT_LOOK);
    expect(checkedCopy(null)).toBeNull();
    const { corners: _, ...missing } = NIGHT_LOOK;
    const broken: unknown[] = [
      null, [], 'dark', missing,
      { ...NIGHT_LOOK, format: 2 },
      { ...NIGHT_LOOK, css: 'body{}' },
      { ...NIGHT_LOOK, corners: '14' },
      { ...NIGHT_LOOK, corners: 21 },
      { ...NIGHT_LOOK, corners: 3.5 },
      { ...NIGHT_LOOK, spacing: 1.01 },
      { ...NIGHT_LOOK, base: 'url(x)' },
      { ...NIGHT_LOOK, fonts: { titles: 'system', text: 'archivo' } },
      { ...NIGHT_LOOK, colors: { ...NIGHT_LOOK.colors, page: 'red' } },
      { ...NIGHT_LOOK, colors: { ...NIGHT_LOOK.colors, halo: '#000000' } },
    ];
    for (const value of broken) expect(check(value), JSON.stringify(value)).toBeNull();
    for (const text of ['', '{', JSON.stringify(NIGHT_LOOK).slice(0, -1), JSON.stringify(NIGHT_LOOK) + ' '.repeat(4096)]) expect(checkedCopy(text)).toBeNull();
    // Every step of 0.05 the core can store.
    for (let i = 16; i <= 25; i++) expect(check({ ...NIGHT_LOOK, spacing: Math.round(i * 5) / 100 })).not.toBeNull();
  });

  it('is not used when text in it cannot be read', () => {
    const colours = (colors: Partial<typeof NIGHT_LOOK.colors>, look = NIGHT_LOOK) => withChanges(look, { colors });
    expect(check(colours({ text: '#141518' }))).toBeNull();
    expect(check(colours({ faint: '#5a5d65' }))).toBeNull();
    expect(check(colours({ onAccent: '#ffffff' }))).toBeNull();
    expect(check(colours({ surface: '#ffff00', text: '#ffffff' }, STANDARD_LOOK))).toBeNull();
    // Pairs over dots count only while dots are on.
    expect(readable(withChanges(STANDARD_LOOK, { colors: { dots: '#101010' }, dots: true }))).toBe(false);
    expect(readable(withChanges(STANDARD_LOOK, { colors: { dots: '#101010' }, dots: false }))).toBe(true);
    expect(readable(withChanges(STANDARD_LOOK, { colors: { accent: '#ffffff' }, dots: true }))).toBe(false); // white dots behind white text while recording
  });

  it('is used when it equals a ready-made look, and only then without the full check', () => {
    for (const { name, brand, accent } of PRESETS) {
      const look = fromAppearance({ ...DEFAULT_APPEARANCE, brand, accent });
      expect(check(look), name).toEqual(look);
      if (name !== 'Granola') expect(check(withChanges(look, { colors: { text: '#ffffff', surface: '#ffffff' } })), name).toBeNull();
    }
    expect(check({ ...fromAppearance({ ...DEFAULT_APPEARANCE, ...PRESETS[1]! }), css: 'x' })).toBeNull();
  });

  it('keeps the text of a switched-off button readable on its stripes', () => {
    const { vars } = lookStyle(NIGHT_LOOK);
    expect(contrast(vars['--faint']!, vars['--off-stripe']!)).toBeGreaterThanOrEqual(4.5);
    expect(vars['--off-stripe']).not.toBe(vars['--paper']);
    // No room at all: no stripes.
    expect(lookStyle(withChanges(NIGHT_LOOK, { colors: { faint: '#7e8188' } })).vars['--off-stripe']).toBe('#141518');
  });

  it('judges converted presets like the core: weak placeholder text on the warning box', () => {
    const readableNames = PRESETS.filter((p) => readable(fromAppearance({ ...DEFAULT_APPEARANCE, brand: p.brand, accent: p.accent }))).map((p) => p.name);
    expect(readableNames).toEqual(['Granola', 'Halftone', 'Sunflower', 'Harbour', 'Meadow']);
  });
});

it('the REC lamp stays visible when the accent is the colour of the title bar', () => {
  for (const look of [STANDARD_LOOK, NIGHT_LOOK]) {
    const { bar, onBar, accent } = look.colors;
    expect(lookStyle(withChanges(look, { colors: { accent: bar } })).vars['--record-lamp']).toBe(onBar);
    expect(lookStyle(look).vars['--record-lamp']).toBe(contrast(accent, bar) >= 3 ? accent : onBar);
  }
});

describe('the first read of the look fails', () => {
  let core: ReturnType<typeof lookCore>;
  const kept = new Map<string, string>();
  let count = 0;
  const reads = () => count;
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    core = lookCore();
    count = 0;
    kept.clear();
    kept.set('look-copy', JSON.stringify(NIGHT_LOOK));
    vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
    vi.stubGlobal('document', { documentElement: { style: { setProperty: () => undefined, removeProperty: () => undefined }, classList: { toggle: () => undefined } } });
    vi.stubGlobal('window', { dispatchEvent: () => true, __TAURI_INTERNALS__: { invoke: (_: string, a: { method: string; params: Record<string, unknown> }) => { if (a.method === 'look.get') count++; return core.call(a.method, a.params); } } });
    applyFirstLook();
  });
  afterEach(async () => {
    await pass(600_000); // no try is left for the next test
    applyLook(STANDARD_LOOK, true);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('the first picture: the look of last time, else the older setting, else nothing is changed', () => {
    const drawn = vi.fn();
    vi.stubGlobal('document', { documentElement: { style: { setProperty: drawn, removeProperty: () => undefined }, classList: { toggle: () => undefined } } });
    applyFirstLook();
    expect(drawn).toHaveBeenCalledWith('--pink', NIGHT_LOOK.colors.brand);
    kept.clear();
    drawn.mockClear();
    applyFirstLook();
    expect(drawn).not.toHaveBeenCalled();
    kept.set('appearance', JSON.stringify({ ...DEFAULT_APPEARANCE, brand: '#9fd3ff' }));
    applyFirstLook();
    expect(drawn).toHaveBeenCalledWith('--pink', '#9fd3ff');
  });

  it('for a passing reason: the look of last time and its copy stay, and the core is asked again', async () => {
    core.lookState = { ...core.lookState!, look: { ...STANDARD_LOOK } };
    core.failNext.set('look.get', 'The connection to the core is closed.');
    await loadAndApplyLook(DEFAULT_APPEARANCE, true);
    expect([activeLook(), JSON.parse(kept.get('look-copy')!)]).toEqual([NIGHT_LOOK, NIGHT_LOOK]);
    await pass(1_000);
    expect([activeLook(), JSON.parse(kept.get('look-copy')!)]).toEqual([STANDARD_LOOK, STANDARD_LOOK]);
    await pass(600_000);
    expect(reads()).toBe(2);
  });

  it('again and again: slower and slower, then no more; the copy stays', async () => {
    const call = core.call.bind(core);
    core.call = async (method, params) => { await call(method, params); throw 'The connection to the core is closed.'; };
    await loadAndApplyLook(DEFAULT_APPEARANCE, true);
    await pass(10_000);
    expect(reads()).toBe(4);
    await pass(3_600_000);
    expect(reads()).toBe(7);
    expect([activeLook(), JSON.parse(kept.get('look-copy')!)]).toEqual([NIGHT_LOOK, NIGHT_LOOK]);
  });

  it('because the core has no looks: the older setting, no copy, and it is not asked again', async () => {
    core.lookState = null;
    await loadAndApplyLook(DEFAULT_APPEARANCE, true);
    expect([activeLook(), kept.has('look-copy')]).toEqual([null, false]);
    await pass(600_000);
    expect(reads()).toBe(1);
  });

  it('no core this time: the older setting is drawn, the copy stays for the next start', async () => {
    await loadAndApplyLook(DEFAULT_APPEARANCE, false);
    expect([activeLook(), JSON.parse(kept.get('look-copy')!)]).toEqual([null, NIGHT_LOOK]);
  });
});
