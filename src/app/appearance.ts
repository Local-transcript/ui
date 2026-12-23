/**
 * The five older appearance controls (brand, accent, shadow depth, dots,
 * motion), in Settings and in the Theme panel. With a core that has looks they
 * show the look on screen and change only what was touched, plus the values
 * that must follow it to stay readable. With an older core they keep the
 * `appearance` setting.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { errorText } from '../platform/agent';
import { isCoreApp } from '../platform/core';
import { activeLook, applyLook, fromAppearance, lookApi, readLook, STANDARD_COLOURS, watchLook, type Look, type LookChanges } from './look';
import { contrast, loadAppearance, mix, readablePair, saveAppearance, textOn, type Appearance } from './theme';

/** A look as the five controls show it. */
export function shownBy(look: Look): Appearance {
  return {
    brand: look.colors.brand,
    accent: look.colors.accent,
    depth: look.shadow.kind === 'none' ? 0 : look.shadow.depth,
    halftone: look.dots,
    motion: look.motion,
  };
}

/** Text on a new background: a black or white made for the old one is made anew; another stays while it can be read. */
const textFor = (background: string, text: string, before: string): string =>
  text !== textOn(before).color && readablePair(text, background) ? text : textOn(background).color;

/** Shares of a scale, from the usual one to the end. */
const steps = (from: number, to: number): number[] => Array.from({ length: 11 }, (_, i) => from + ((to - from) * i) / 10);

/** Dots made from a brand colour: 38 % darker, or less when the text over them could not be read. */
function dotsOf(brand: string): string {
  if (brand === STANDARD_COLOURS.brand) return STANDARD_COLOURS.dots;
  return steps(0.38, 0).map((share) => mix(brand, 0, share)).find((dots) => readablePair(textOn(brand).color, dots)) ?? brand;
}

/** The light tint of a brand colour, 90 % to 100 % towards white. */
const washesOf = (brand: string): string[] =>
  brand === STANDARD_COLOURS.brand ? [STANDARD_COLOURS.wash] : steps(0.9, 1).map((share) => mix(brand, 255, share));

/**
 * The tint for a new brand colour, when the look's own one was made that way.
 * The standard placeholder text is weak on every tint, and the core takes a
 * weak pair only when it gets better: so the first tint that is good enough,
 * and none (the tint stays) when there is no such one.
 */
function washFor(brand: string, c: Look['colors']): string | undefined {
  const texts = [c.text, c.muted, c.faint, c.link];
  const lightest = c.wash === '#ffffff' && !readablePair(c.faint, c.wash); // where changing often ends
  if (!lightest && !washesOf(c.brand).includes(c.wash)) return undefined;
  if (brand === STANDARD_COLOURS.brand && c.faint === STANDARD_COLOURS.faint) return STANDARD_COLOURS.wash;
  return washesOf(brand).find((wash) => texts.every((text) => readablePair(text, wash) || contrast(text, wash) > contrast(text, c.wash)));
}

/** What a touched control changes in `look`. */
export function changesFor(patch: Partial<Appearance>, look: Look): LookChanges {
  const c = look.colors;
  const changes: LookChanges = {};
  const colors: Partial<Look['colors']> = {};
  if (patch.brand !== undefined) {
    const brand = patch.brand.toLowerCase();
    colors.brand = brand;
    colors.onBrand = textFor(brand, c.onBrand, c.brand);
    // Only where the look's own values were made from its brand colour.
    if (c.dots === dotsOf(c.brand) || c.dots === mix(c.brand, 0, 0.38)) colors.dots = dotsOf(brand);
    colors.wash = washFor(brand, c) ?? c.wash;
    if (c.barMark === c.brand && readablePair(brand, c.bar) && readablePair(brand, c.selected)) colors.barMark = brand;
  }
  if (patch.accent !== undefined) {
    colors.accent = patch.accent.toLowerCase();
    colors.onAccent = textFor(colors.accent, c.onAccent, c.accent);
  }
  for (const [name, value] of Object.entries(colors) as [keyof Look['colors'], string][]) if (c[name] === value) delete colors[name];
  if (Object.keys(colors).length) changes.colors = colors;
  if (patch.depth !== undefined) changes.shadow = { depth: patch.depth, ...(patch.depth > 0 && look.shadow.kind === 'none' && { kind: 'soft' as const }) };
  if (patch.halftone !== undefined) changes.dots = patch.halftone;
  if (patch.motion !== undefined) changes.motion = patch.motion;
  return changes;
}

/** Touched and not yet taken by the core: a slider moves faster than it answers. */
let wanted: Partial<Appearance> = {};
let sending: Partial<Appearance> = {};
let work: Promise<void> | null = null;
let shown: Appearance | null = null;
const watchers = new Set<() => void>();
const refresh = (): void => { shown = null; watchers.forEach((changed) => changed()); };
watchLook(refresh);

/** What the controls show now. */
export function shownAppearance(): Appearance {
  const look = activeLook();
  return (shown ??= { ...(look ? shownBy(look) : loadAppearance()), ...sending, ...wanted });
}

async function send(): Promise<void> {
  try {
    while (Object.keys(wanted).length) {
      [sending, wanted] = [wanted, {}];
      const look = activeLook();
      if (!look) break;
      const changes = changesFor(sending, look);
      if (Object.keys(changes).length) applyLook(readLook((await lookApi.set(changes)).look));
    }
  } finally {
    [sending, wanted, work] = [{}, {}, null];
    refresh();
  }
}

/** Change what was touched. Fails with the core's words, and the controls go back to the look on screen. */
export async function changeAppearance(patch: Partial<Appearance>): Promise<void> {
  if (!activeLook() && isCoreApp()) {
    // Looks the app could not read before (the core was away): never go around them.
    await lookApi.get().then((current) => { if (current?.look) applyLook(readLook(current.look)); }).catch(() => undefined);
  }
  if (!activeLook()) {
    const next = { ...loadAppearance(), ...patch };
    saveAppearance(next);
    applyLook(fromAppearance(next), true);
    refresh();
    return;
  }
  wanted = { ...wanted, ...patch };
  refresh();
  await (work ??= send());
}

export function useAppearance(): { shown: Appearance; active: Look | null; error: string; change: (patch: Partial<Appearance>) => void } {
  const now = useSyncExternalStore((changed) => { watchers.add(changed); return () => watchers.delete(changed); }, shownAppearance);
  const active = useSyncExternalStore(watchLook, activeLook);
  const [error, setError] = useState('');
  // The older setting may have been changed elsewhere since.
  useEffect(refresh, []);
  return {
    shown: now,
    active,
    error,
    change: (patch) => {
      setError('');
      void changeAppearance(patch).catch((reason: unknown) => setError(errorText(reason)));
    },
  };
}
