import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lookCore } from '../../e2e/look-screens';
import { setCoreMode } from '../platform/core';
import { changeAppearance, changesFor, shownAppearance, shownBy } from './appearance';
import { activeLook, applyLook, fromAppearance, NIGHT_LOOK, restoreStandardLook, STANDARD_LOOK, withChanges, type Look } from './look';
import { ACCENT_SWATCHES, BRAND_SWATCHES, contrast, DEFAULT_APPEARANCE, loadAppearance, readablePair } from './theme';

const after = (look: Look, patch: Parameters<typeof changesFor>[0]) => withChanges(look, changesFor(patch, look));

describe('what one control changes', () => {
  it('in Night: only the touched value, and text that must stay readable on it', () => {
    expect(changesFor({ accent: '#2F6BFF' }, NIGHT_LOOK)).toEqual({ colors: { accent: '#2f6bff', onAccent: '#000000' } });
    expect(changesFor({ accent: '#ffb000' }, NIGHT_LOOK)).toEqual({ colors: { accent: '#ffb000' } });
    expect(changesFor({ brand: '#ffd23f' }, NIGHT_LOOK)).toEqual({ colors: { brand: '#ffd23f', onBrand: '#000000' } });
    expect(changesFor({ brand: '#202226' }, NIGHT_LOOK)).toEqual({ colors: { brand: '#202226' } });
    expect(changesFor({ halftone: true }, NIGHT_LOOK)).toEqual({ dots: true });
    expect(changesFor({ motion: false }, NIGHT_LOOK)).toEqual({ motion: false });
    // Without a kind a shadow of any depth would not be seen.
    expect(changesFor({ depth: 1 }, NIGHT_LOOK)).toEqual({ shadow: { depth: 1, kind: 'soft' } });
    expect(shownBy(after(NIGHT_LOOK, { depth: 1 })).depth).toBe(1);
  });

  it('in the standard look: the same picture as the older setting made, there and back', () => {
    for (const [brand] of BRAND_SWATCHES) for (const [accent] of ACCENT_SWATCHES) {
      const look = after(after(STANDARD_LOOK, { brand }), { accent });
      expect(look).toEqual(fromAppearance({ ...DEFAULT_APPEARANCE, brand, accent }));
      expect(after(after(look, { brand: DEFAULT_APPEARANCE.brand }), { accent: DEFAULT_APPEARANCE.accent })).toEqual(STANDARD_LOOK);
    }
  });

  it('any brand colour, one after another: every changed text can be read or gets better, and pink is the standard look again', () => {
    let look: Look = STANDARD_LOOK;
    for (const brand of ['#9fd3ff', '#c4b0ff', '#ffb38a', '#000000', '#101828', '#4a4a4a', '#777777', '#808080', '#c2185b', '#9fd3ff', '#ffffff', '#ffd23f']) {
      const [old, now] = [look.colors, (look = after(look, { brand })).colors];
      expect([brand, readablePair(now.onBrand, now.brand), readablePair(now.onBrand, now.dots), readablePair(now.barMark, now.bar)]).toEqual([brand, true, true, true]);
      expect(now.wash === old.wash || contrast(now.faint, now.wash) >= contrast(now.faint, old.wash) || readablePair(now.faint, now.wash)).toBe(true);
    }
    // Black stayed on the oat brand: it can still be read there. The olive mark stayed: peach could not be a mark on the white bar.
    expect(after(look, { brand: DEFAULT_APPEARANCE.brand })).toEqual({ ...STANDARD_LOOK, colors: { ...STANDARD_LOOK.colors, onBrand: '#000000' } });
  });
});

describe('with a core', () => {
  let core: ReturnType<typeof lookCore>;
  const styles = new Map<string, string>();
  const kept = new Map<string, string>();
  let sent: unknown[];
  const sets = () => sent;

  beforeEach(() => {
    core = lookCore();
    sent = [];
    [styles, kept].forEach((m) => m.clear());
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('document', { documentElement: {
      style: { setProperty: (k: string, v: string) => styles.set(k, v), removeProperty: (k: string) => styles.delete(k) },
      classList: { toggle: () => undefined },
    } });
    vi.stubGlobal('window', { localStorage: storage, __TAURI_INTERNALS__: { invoke: (_: string, a: { method: string; params: Record<string, unknown> }) => {
      if (a.method === 'look.set') sent.push(a.params.changes);
      return core.call(a.method, a.params);
    } } });
    setCoreMode(true);
  });
  afterEach(() => {
    setCoreMode(false);
    applyLook(STANDARD_LOOK, true);
    vi.unstubAllGlobals();
  });

  it('shows the look on screen, not the older setting, and leaves that setting alone', async () => {
    applyLook(NIGHT_LOOK);
    expect(shownAppearance()).toEqual({ brand: '#1b1d21', accent: '#ff8a7a', depth: 0, halftone: false, motion: true });
    await changeAppearance({ accent: '#2f6bff' });
    expect(sets()).toEqual([{ colors: { accent: '#2f6bff', onAccent: '#000000' } }]);
    expect(shownAppearance()).toMatchObject({ accent: '#2f6bff', halftone: false });
    expect(activeLook()).toEqual(after(NIGHT_LOOK, { accent: '#2f6bff' }));
    expect(loadAppearance()).toEqual(DEFAULT_APPEARANCE);
  });

  it('a fast slider sends its last value, after the one under way', async () => {
    applyLook(NIGHT_LOOK);
    await Promise.all([changeAppearance({ depth: 0.25 }), changeAppearance({ depth: 0.5 }), changeAppearance({ depth: 1.5 }), changeAppearance({ motion: false })]);
    expect(sets()).toEqual([{ shadow: { depth: 0.25, kind: 'soft' } }, { shadow: { depth: 1.5 }, motion: false }]);
    expect(shownAppearance()).toMatchObject({ depth: 1.5, motion: false });
  });

  it('a refused change goes back to the look on screen', async () => {
    applyLook(NIGHT_LOOK);
    core.failNext.set('look.set', 'Look not changed.');
    const change = changeAppearance({ accent: '#2f6bff' });
    expect(shownAppearance().accent).toBe('#2f6bff');
    await expect(change).rejects.toBe('Look not changed.');
    expect(shownAppearance().accent).toBe('#ff8a7a');
    await changeAppearance({ motion: false });
    expect(sets().at(-1)).toEqual({ motion: false });
  });

  it('a core that was away at the start: its look is read before anything is changed', async () => {
    applyLook(STANDARD_LOOK, true);
    await changeAppearance({ accent: '#2f6bff' });
    expect(activeLook()!.base).toBe('dark');
    expect(sets()).toEqual([{ colors: { accent: '#2f6bff', onAccent: '#000000' } }]);
  });

  it('an older core keeps the older setting', async () => {
    core.lookState = null;
    applyLook(STANDARD_LOOK, true);
    await changeAppearance({ accent: '#2f6bff', halftone: false });
    expect(activeLook()).toBeNull();
    expect(loadAppearance()).toEqual({ ...DEFAULT_APPEARANCE, accent: '#2f6bff', halftone: false });
    expect(styles.get('--hot')).toBe('#2f6bff');
    await restoreStandardLook();
    expect([activeLook(), kept.has('look-copy')]).toEqual([null, false]);
  });
});
