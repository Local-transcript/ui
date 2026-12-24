import type { Page } from '@playwright/test';
import { NIGHT_LOOK, STANDARD_LOOK, type Look } from '../src/app/look';
import { nav } from './chat-page';
import { expect, test } from './fixtures';
import { lookCore, QUIET, SCREENS, show } from './look-screens';

/** With the keyboard, a person sees where they are in the top bar: the whole ring, on every button. */
const LOOKS: [string, Look][] = [
  ['Standard', STANDARD_LOOK],
  ['Night', NIGHT_LOOK],
  ['a dark look with round corners', QUIET],
  ['a look with wide lines and spacing', { ...STANDARD_LOOK, spacing: 1.25, frame: 4, fonts: { titles: 'archivo', text: 'system-mono' } }],
];
/** One row, then two rows (820 px and less). */
const WIDTHS = [1280, 1100, 821, 820, 480, 320];

interface Ring { name: string; line: string; cell: string; points: { side: string; x: number; y: number }[] }

/** The focused button of the top bar, and points on the middle of each side of its ring. */
const focusedRing = (page: Page): Promise<Ring | null> => page.evaluate(() => {
  const el = document.activeElement as HTMLElement;
  if (!el.closest('.topbar')) return null;
  const box = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const out = style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth) / 2;
  const points = [0.25, 0.5, 0.75].flatMap((part) => {
    const x = box.left + box.width * part;
    const y = box.top + box.height * part;
    return [{ side: 'top', x, y: box.top - out }, { side: 'bottom', x, y: box.bottom + out }, { side: 'left', x: box.left - out, y }, { side: 'right', x: box.right + out, y }];
  });
  return { name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30), line: style.outlineStyle === 'none' ? 'none' : style.outlineColor, cell: style.backgroundColor, points };
});

/** What is wrong with the ring in the picture. It is read in an empty page. */
const faults = (reader: Page, picture: string, ring: Ring): Promise<string[]> => reader.evaluate(async ({ picture, ring }) => {
  if (ring.line === 'none') return [`${ring.name}: no ring`];
  const image = new Image();
  image.src = `data:image/png;base64,${picture}`;
  await image.decode();
  const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height }).getContext('2d', { willReadFrequently: true })!;
  canvas.drawImage(image, 0, 0);
  const at = (x: number, y: number) => [...canvas.getImageData(Math.floor(x), Math.floor(y), 1, 1).data];
  const dot = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const colour = (value: string) => { dot.fillStyle = value; dot.fillRect(0, 0, 1, 1); return [...dot.getImageData(0, 0, 1, 1).data]; };
  const light = (c: number[]) => {
    const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const line = colour(ring.line);
  const [high, low] = [light(line), light(colour(ring.cell))].sort((a, b) => b - a);
  const contrast = (high! + 0.05) / (low! + 0.05);
  const hidden = new Set(ring.points.filter(({ x, y }) => at(x, y).some((v, i) => Math.abs(v - line[i]!) > 12)).map((p) => p.side));
  return [
    ...(hidden.size ? [`${ring.name}: not seen: ${[...hidden].join(', ')}`] : []),
    ...(contrast < 3 ? [`${ring.name}: contrast ${contrast.toFixed(1)}`] : []),
  ];
}, { picture, ring });

for (const [name, look] of LOOKS) for (const recording of [false, true]) {
  test(`the focus ring in the top bar is whole on every button: ${name}${recording ? ', recording' : ''}`, async ({ page, context }) => {
    const core = Object.assign(lookCore(), { lookState: { look, name, id: 'focus-test', rev: 1 } });
    await show(page, SCREENS.find((s) => s.name === (recording ? 'recording' : 'library'))!, core);
    if (recording) await nav(page, 'Library').click();
    const reader = await context.newPage();
    await page.bringToFront();
    const wrong: string[] = [];
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 500 });
      await page.mouse.move(0, 499);
      const buttons = await page.locator('.topbar button:visible').count();
      expect(buttons).toBeGreaterThan(5);
      await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); window.scrollTo(0, 0); });
      await page.keyboard.press('Tab'); // from here on with the keyboard, also after a click
      await page.locator('.topbar button:visible').first().focus();
      for (let i = 0; i < buttons; i++) {
        if (i) await page.keyboard.press('Tab');
        const ring = await focusedRing(page);
        expect(ring, `button ${i + 1} of ${buttons} at ${width} px`).not.toBeNull();
        const picture = (await page.screenshot()).toString('base64');
        wrong.push(...(await faults(reader, picture, ring!)).map((fault) => `${width} px, ${fault}`));
      }
    }
    expect(wrong).toEqual([]);
  });
}
