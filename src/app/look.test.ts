import { describe, expect, it } from 'vitest';
import { DEFAULT_APPEARANCE, themeVars } from './theme';
import { STANDARD_LOOK, fromAppearance, lookStyle, readLook, withChanges } from './look';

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
