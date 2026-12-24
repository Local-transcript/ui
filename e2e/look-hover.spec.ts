import { expect, test, type Page } from '@playwright/test';
import { STANDARD_LOOK, type Look } from '../src/app/look';
import { nav } from './chat-page';
import type { FakeCore } from './fake-core';
import { SCREENS, WIDTHS, lookCore, show, type Screen } from './look-screens';

/**
 * A look like the one a real agent made: white brand on a near-black page. Grey
 * that reads well on the page does not read on the brand colour, so a small text
 * that keeps its own colour under the mouse shows up here at once.
 */
const QUIET: Look = {
  ...STANDARD_LOOK, base: 'dark', caps: false, corners: 14, dots: false, frame: 1, spacing: 1.1,
  fonts: { text: 'system', titles: 'system' }, shadow: { kind: 'none', depth: 0, color: '#000000' },
  colors: {
    accent: '#e6e6e6', bar: '#0a0a0a', barMark: '#ffffff', brand: '#ffffff', button: '#f2f2f2', dots: '#3a3a3a', dotsQuiet: '#222222',
    faint: '#8c8c8c', field: '#171717', fieldLine: '#333333', line: '#262626', link: '#9ecbff', muted: '#a3a3a3', onAccent: '#0a0a0a',
    onBar: '#ededed', onBarSoft: '#a3a3a3', onBrand: '#0a0a0a', onButton: '#0a0a0a', onSelected: '#ffffff', page: '#0a0a0a', panel: '#1a1a1a',
    rule: '#1f1f1f', selected: '#262626', surface: '#141414', text: '#ededed', wash: '#121212',
  },
};
/** Colours do not depend on the width, so Standard is measured at one. */
const LOOKS: [string, Look, typeof WIDTHS][] = [['white brand', QUIET, WIDTHS], ['Standard', STANDARD_LOOK, WIDTHS.slice(0, 1)]];

type Model = Record<string, unknown>;
/** The same models, changed. */
function models(core: FakeCore, change: (model: Model, i: number) => Model): void {
  const status = core.answers.get('models.status') as { models: Model[] };
  const list = status.models.map(change);
  core.answers.set('models.list', list).set('models.status', { ...status, models: list });
}

/** Open and selected states that the common list of screens does not reach. */
const MORE: Screen[] = [
  { name: 'library with ticked meetings', path: '/#/library', full: true, then: (p) => p.getByLabel('Select all').check() },
  { name: 'no speech model yet', path: '/', core: (c) => models(c, (m) => ({ ...m, installed: false, path: null })), then: (p) => p.locator('.model-chip:not(.ready)').waitFor({ state: 'attached' }) },
  { name: 'best model groups, always open', path: '/#/settings/models', full: true, core: (c) => models(c, (m, i) => ({ ...m, accuracy: 5 - i })), then: (p) => p.locator('section.tier-card > .tier-head').first().waitFor() },
  { name: 'recording paused, seen from the library', path: '/', then: async (p) => {
    await p.getByRole('button', { name: /Start recording/i }).first().click();
    await p.getByRole('region', { name: 'Recording in progress' }).getByRole('button', { name: /Pause/ }).first().click();
    await nav(p, 'Library').click();
    await p.locator('.cell.live.paused').waitFor();
  } },
  { name: 'recording, seen from the library', path: '/', then: async (p) => {
    await p.getByRole('button', { name: /Start recording/i }).first().click();
    await p.getByRole('region', { name: 'Recording in progress' }).waitFor();
    await nav(p, 'Library').click();
    await p.locator('.cell.live').waitFor();
  } },
];
const ALL = [...SCREENS, ...MORE];

/** Places in Standard that are low without any mouse: known, and its pictures stay as they are. */
const STANDARD_AT_REST = [/record-hero > button\.link-btn/, /button\.tab\.todo > span\.tab-name "::after/, /cal-day\.out > span\.cal-num/, /span\.u-models-key/];

/** Everything that can be under the mouse. */
const TARGETS = 'a, button, summary, label, select, [role="button"], [role="tab"], tr, li, .meeting-item, .source-card, .evrec, .mic-row, .model-pick, .cal-day, .row-menu, .menu';

/** Put every such element under the mouse at once: `:hover` as the developer tools do it. */
async function hoverAll(page: Page): Promise<number> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: TARGETS });
  await Promise.all(nodeIds.map((nodeId) => cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] })));
  return nodeIds.length;
}

/** Every visible text, mark and icon below 4.5:1 against the colour it stands on. */
function lowTexts(): string[] {
  type Rgba = [number, number, number, number];
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const seen = new Map<string, Rgba>();
  const rgba = (value: string): Rgba => {
    let known = seen.get(value);
    if (!known) {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = value;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
      seen.set(value, known = [r!, g!, b!, a! / 255]);
    }
    return known;
  };
  const over = (top: Rgba, below: Rgba): Rgba => [0, 1, 2].map((i) => top[i]! * top[3] + below[i]! * (1 - top[3])).concat(1) as Rgba;
  const light = (c: Rgba): number => {
    const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const ratio = (a: Rgba, b: Rgba): number => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
  const ground = (el: Element, own?: string): Rgba => {
    const layers: Rgba[] = own ? [rgba(own)] : [];
    for (let at: Element | null = el; at && !layers.some((l) => l[3] === 1); at = at.parentElement) layers.push(rgba(getComputedStyle(at).backgroundColor));
    return layers.reverse().reduce((below, top) => over(top, below), [255, 255, 255, 1] as Rgba);
  };
  const strength = (el: Element): number => {
    let all = 1;
    for (let at: Element | null = el; at; at = at.parentElement) all *= Number(getComputedStyle(at).opacity);
    return all;
  };
  const hex = (c: Rgba): string => `#${c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
  const path = (el: Element): string => {
    const names: string[] = [];
    for (let at: Element | null = el; at && at.id !== 'root' && names.length < 4; at = at.parentElement) names.unshift(at.tagName.toLowerCase() + [...at.classList].map((c) => `.${c}`).join(''));
    return names.join(' > ');
  };
  const found = new Set<string>();
  const check = (el: Element, colour: string, what: string, own?: string): void => {
    // Switched-off controls have their own, quieter colour on purpose.
    if (el.closest(':disabled, [aria-disabled="true"], .off')) return;
    if (!el.checkVisibility({ visibilityProperty: true }) || !el.getClientRects().length) return;
    const all = strength(el);
    if (all === 0) return;
    const below = ground(el, own);
    const [r, g, b, a] = rgba(colour);
    const top = over([r, g, b, a * all], below);
    const value = ratio(top, below);
    if (value < 4.5) found.add(`${value.toFixed(2)} ${hex(top)} on ${hex(below)} ${path(el)} "${what.trim().slice(0, 30)}"`);
  };
  for (const el of document.querySelectorAll('body *')) {
    const style = getComputedStyle(el);
    if (el instanceof SVGElement) {
      if (el.tagName === 'svg') continue;
      if (style.stroke !== 'none') check(el, style.stroke, 'icon');
      if (style.fill !== 'none') check(el, style.fill, 'icon');
      continue;
    }
    if (el.matches('.lamp, .cal-dot.local')) check(el.parentElement!, style.backgroundColor, el.className);
    const text = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? '').join(' ');
    if (text.trim() && el.tagName !== 'OPTION') check(el, style.color, text);
    for (const side of ['::before', '::after']) {
      const mark = getComputedStyle(el, side);
      const content = mark.content.replace(/^"|"$/g, '');
      if (mark.display !== 'none' && !['none', 'normal'].includes(content) && content.trim()) check(el, mark.color, `${side} ${content}`, mark.backgroundColor);
    }
  }
  return [...found];
}

test.describe.configure({ mode: 'parallel' });

for (const [name, look, widths] of LOOKS) for (const size of widths) for (const screen of ALL) {
  test(`${name}: ${screen.name} at ${size.width}px reads under the mouse, open and selected`, async ({ page }) => {
    await page.setViewportSize(size);
    const core = lookCore();
    core.lookState = { look, name, id: 'hover-test', rev: 1 };
    await show(page, screen, core);
    const before = await page.evaluate(lowTexts);
    const still = before.filter((line) => look !== STANDARD_LOOK || !STANDARD_AT_REST.some((known) => known.test(line)));
    expect(await hoverAll(page)).toBeGreaterThan(3);
    const hovered = (await page.evaluate(lowTexts)).filter((line) => !before.includes(line));
    if (process.env.HOVER_REPORT) console.log([...still.map((l) => `STILL ${name} ${l}`), ...hovered.map((l) => `HOVER ${name} ${l}`)].join('\n'));
    expect({ still, hovered }).toEqual({ still: [], hovered: [] });
  });
}

test('the small second line of a meeting tab takes the text colour of the brand under a real mouse', async ({ page }) => {
  await page.setViewportSize(WIDTHS[0]!);
  const core = lookCore();
  core.lookState = { look: QUIET, name: 'white brand', id: 'hover-test', rev: 1 };
  await show(page, SCREENS.find((s) => s.name === 'meeting-transcript')!, core);
  const tab = page.locator('.meeting-tabs .tab', { hasText: 'Summary' });
  const colours = () => tab.evaluate((el) => [getComputedStyle(el).backgroundColor, ...[...el.children].map((c) => getComputedStyle(c).color)]);
  expect(await colours()).toEqual(['rgb(20, 20, 20)', 'rgb(237, 237, 237)', 'rgb(163, 163, 163)']);
  await tab.hover();
  if (process.env.LOOK_SHOTS) await page.screenshot({ path: `${process.env.LOOK_SHOTS}/tab-hover.png` });
  expect(await colours()).toEqual(['rgb(255, 255, 255)', 'rgb(10, 10, 10)', 'rgb(10, 10, 10)']);
});
