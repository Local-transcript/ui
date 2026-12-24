import type { Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nav, panel } from './chat-page';
import { expect, test } from './fixtures';
import { lookCore, QUIET, SCREENS, show } from './look-screens';
import { installShell, LTCD, speechWav, TestCore, withSink } from './test-core';
import { contrast } from '../src/app/theme';
import { NIGHT_LOOK, STANDARD_LOOK, type Look } from '../src/app/look';

/**
 * The level bars while the core records (it sends dBFS), and the Record cell
 * of the top bar at every window width. `BARS_SHOTS=<folder>` saves pictures.
 */
const LOOKS: [string, Look][] = [['Standard', STANDARD_LOOK], ['Night', NIGHT_LOOK], ['white brand', QUIET]];
/** The widest letters, spaces and frames a look can have. */
const WIDE: Look = { ...STANDARD_LOOK, spacing: 1.25, frame: 4, fonts: { titles: 'archivo', text: 'system-mono' } };
const screen = (name: string) => SCREENS.find((s) => s.name === name)!;
const withLook = (look: Look, name: string) => Object.assign(lookCore(), { lookState: { look, name, id: 'bars-test', rev: 1 } });
const shot = async (page: Page, name: string, clip?: { x: number; y: number; width: number; height: number }) => {
  if (process.env.BARS_SHOTS) await page.screenshot({ path: join(process.env.BARS_SHOTS, `${name.replaceAll(' ', '-')}.png`), clip });
};
/** Colours of the bars as #rrggbb, with how many are lit. */
const bars = (page: Page) => page.locator('.level-bars').first().evaluate((el) => {
  const hex = (value: string) => `#${value.match(/[\d.]+/g)!.slice(0, 3).map((v) => Number(v).toString(16).padStart(2, '0')).join('')}`;
  const cells = [...el.children].map((c) => ({ kind: c.className, colour: hex(getComputedStyle(c).backgroundColor) }));
  return { all: cells.length, lit: cells.filter((c) => c.kind).length, colours: Object.fromEntries(cells.map((c) => [c.kind || 'off', c.colour])) as Record<string, string> };
});

test.describe.configure({ mode: 'parallel' });

for (const [name, look] of LOOKS) {
  test(`${name}: the bars follow the core's dBFS; silence and unknown values are empty`, async ({ page }) => {
    const core = withLook(look, name);
    const send = (levels?: unknown) => core.answers.set('recording.status', { state: 'recording', elapsedMs: 1000, chunks: 1, unsavedChunks: 0, levels, mirrorOk: true });
    const lit = () => bars(page).then((b) => b.lit);
    send([-18]);
    await show(page, screen('recording'), core);
    await expect.poll(lit).toBe(28);
    send([-3]);
    await expect.poll(lit).toBe(38);
    const { colours } = await bars(page);
    await shot(page, `bars-${name}-loud`);
    for (const silence of [[-120], [null], [], undefined, ['x']]) {
      send([-18]);
      await expect.poll(lit).toBe(28);
      send(silence);
      await expect.poll(lit).toBe(0);
    }
    await shot(page, `bars-${name}-silence`);
    // Empty cells stay near the background, lit ones stand out from both.
    const { bar } = look.colors;
    expect(contrast(colours.off!, bar)).toBeLessThan(2);
    for (const on of [colours.on!, colours.hot!]) for (const beside of [bar, colours.off!]) expect(contrast(on, beside)).toBeGreaterThan(on === colours.hot ? 3 : 7);
  });

  test(`${name}: the microphone bars on Home`, async ({ page }) => {
    const core = withLook(look, name);
    core.answers.set('recording.monitorPoll', [0.9]);
    await show(page, screen('home'), core);
    await expect.poll(() => bars(page).then((b) => b.lit)).toBe(20);
    const loud = (await bars(page)).colours;
    core.answers.set('recording.monitorPoll', [0]);
    await expect.poll(() => bars(page).then((b) => b.lit)).toBe(0);
    const { off } = (await bars(page)).colours;
    await shot(page, `home-${name}-silence`);
    const { brand } = look.colors;
    expect(contrast(loud.on!, brand)).toBeGreaterThan(7);
    expect(contrast(loud.on!, off!)).toBeGreaterThan(7);
    expect(contrast(off!, brand)).toBeLessThan(2);
    // Standard keeps its colours.
    if (look === STANDARD_LOOK) expect({ ...loud, off }).toEqual({ on: look.colors.text, hot: look.colors.accent, off: look.colors.rule });
    else expect(contrast(loud.hot!, brand)).toBeGreaterThan(3);
  });
}

test.describe('with a real core', () => {
  test.skip(!LTCD || !existsSync(LTCD) || process.env.LT_REAL_LIVE !== '1', 'set LTCD=<path to ltcd> and LT_REAL_LIVE=1 (a temporary null sink is the "system sound")');

  test('a test tone lights the bars, silence empties them', async ({ page }) => {
    test.setTimeout(60_000);
    page.on('dialog', (d) => void d.accept());
    const core = await TestCore.start();
    try {
      await withSink(async (sink) => {
        for (const [key, value] of [['last-recording-mode', 'device'], ['audio-system-output', sink]]) await core.call('settings.set', { key, value });
        await installShell(page, core);
        await page.goto('/#/new');
        await page.locator('#meeting-title').fill('Tone');
        await page.getByRole('button', { name: '● Start Recording' }).click();
        await expect(page.getByRole('region', { name: 'Recording in progress' })).toBeVisible();
        const lit = () => bars(page).then((b) => b.lit);
        await page.waitForTimeout(1_000);
        expect(await lit()).toBe(0);
        const file = join(core.root, 'tone.wav'); // silence, then 1.5 s of a tone, three times
        await writeFile(file, speechWav());
        const playing = new Promise<void>((done, fail) => { execFile('paplay', [`--device=${sink}`, file], (err) => (err ? fail(err) : done())); });
        await expect.poll(lit, { timeout: 10_000, intervals: [100] }).toBeGreaterThan(20);
        const { levels } = (await core.call('recording.status')).result as { levels: number[] };
        console.log('the core sends dBFS:', levels, 'lit bars:', await lit());
        await shot(page, 'real-core-tone');
        await playing;
        await expect.poll(lit, { timeout: 10_000 }).toBe(0);
        await page.getByRole('button', { name: '■ Stop & save' }).click();
        await page.getByRole('button', { name: 'Yes, stop & save' }).click();
        await expect(page).toHaveURL(/#\/meeting\//);
      });
    } finally {
      await core.remove();
    }
  });
});

// The window has no smallest size (src-tauri/tauri.conf.json), so far below any useful one too.
const WIDTHS = [1440, 1180, 1101, 1100, 1040, 981, 980, 900, 821, 820, 700, 621, 481, 480, 375, 320, 240, 200];

/** What of the cells is outside the window or under something else. */
const cut = (page: Page, cells: string) => page.locator('.topbar').evaluate((bar, selector) => {
  const box = bar.getBoundingClientRect();
  return [...bar.querySelectorAll(selector)].filter((el) => {
    const r = el.getBoundingClientRect();
    if (!r.width) return false;
    const inside = r.left >= Math.max(0, box.left) - 0.5 && r.right <= Math.min(document.documentElement.clientWidth, box.right) + 0.5 && r.bottom <= box.bottom + 0.5;
    const free = [r.left + 5, (r.left + r.right) / 2, r.right - 5].every((x) => el.contains(document.elementFromPoint(x, (r.top + r.bottom) / 2)));
    return !inside || !free || el.scrollWidth > el.clientWidth + 1;
  }).map((el) => el.textContent);
}, cells);

for (const [name, look] of [...LOOKS, ['wide', WIDE] as [string, Look]]) for (const state of ['idle', 'recording', 'paused'] as const) {
  test(`${name}, ${state}: Record is whole and works at every width`, async ({ page }) => {
    test.setTimeout(60_000);
    const core = withLook(look, name);
    await show(page, screen(state === 'idle' ? 'library' : 'recording'), core);
    if (state === 'paused') {
      core.answers.set('recording.status', { state: 'paused', elapsedMs: 1_458_000, chunks: 1, unsavedChunks: 0, levels: [-18], mirrorOk: true });
      await page.getByRole('region', { name: 'Recording in progress' }).getByRole('button', { name: /Pause/ }).first().click();
    }
    if (state !== 'idle') await nav(page, 'Library').click();
    const record = state === 'idle' ? '.cell.record' : '.cell.live';
    await expect(page.locator(record)).toBeVisible();
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 700 });
      await shot(page, `top-${name}-${state}-${width}`, { x: 0, y: 0, width, height: 180 });
      // In rows nothing at all is cut; in one row, only what a very wide look pushes under Record.
      const cells = width <= 820 && width >= 320 ? '.navlink, .theme-cell, ' : look === STANDARD_LOOK && width > 820 ? '.navlink, .theme-cell, ' : '';
      expect(await cut(page, cells + record), `${width} px`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(width < 320 ? 1000 : 1);
    }
    // A real click, without Playwright scrolling the bar first.
    for (const width of [900, 320]) {
      await page.setViewportSize({ width, height: 700 });
      const r = (await page.locator(record).boundingBox())!;
      await page.mouse.click(r.x + r.width - 6, r.y + r.height / 2);
      await expect(page.getByRole('region', { name: 'Recording in progress' })).toBeVisible();
      if (state === 'idle') break;
      await nav(page, 'Library').click();
    }
  });
}

test('an update and a long model name leave Record whole, also beside the chat', async ({ page }) => {
  const core = lookCore();
  await show(page, screen('library'), core);
  await page.evaluate(() => {
    // The cells of an update and of two transcriptions, as App.tsx draws them.
    const chip = document.querySelector('.model-chip')!;
    chip.textContent = 'A very long model name from a server of somebody else';
    for (const [cls, text] of [['busy-chip', 'Transcribing 45% · Budget review with finance'], ['busy-chip', 'Queued · Weekly planning'], ['update-chip', 'Update available · v0.3.1']]) {
      const cell = document.createElement('button');
      cell.className = `cell ${cls}`;
      cell.textContent = text!;
      chip.before(cell);
    }
  });
  await nav(page, 'Chat').click();
  await expect(panel(page)).toBeVisible();
  for (const width of WIDTHS.filter((w) => w >= 320)) {
    await page.setViewportSize({ width, height: 700 });
    await shot(page, `top-busy-${width}`, { x: 0, y: 0, width, height: 300 });
    expect(await cut(page, '.cell.record'), `${width} px`).toEqual([]);
  }
});
