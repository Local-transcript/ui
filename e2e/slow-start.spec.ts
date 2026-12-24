import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { installShell, LTCD, TestCore } from './test-core';

/**
 * The start of the app while its REAL core (`LTCD=<path to ltcd>`) is slow to
 * come, as after an update. The shell stand-in starts the core and waits 30 s
 * for it, like the desktop shell. What was saved must be there after every
 * start, and standard values must never be shown or saved instead.
 */
test.skip(!LTCD || !existsSync(LTCD), 'set LTCD=<path to ltcd>');
test.describe.configure({ mode: 'parallel' });
test.setTimeout(150_000);

const NIGHT_PAGE = 'rgb(11, 12, 14)';
const SAVED = {
  'setup-skipped': 'true',
  'recording-prefs': JSON.stringify({ consentReminder: false }),
  'gitlab-config': { url: 'https://git.example', project: 'team/notes', token: 'saved-token', target: 'wiki', branch: 'main', labels: 'mine' },
};
const meeting = (id: string, title: string) => {
  const at = Date.now() - 3_600_000;
  return { id, title, mode: 'mic', createdAt: at, startedAt: at, endedAt: at + 4000, durationMs: 4000, audioPath: `meetings/${id}`, mimeType: 'audio/wav', transcriptionStatus: 'completed' };
};

let core: TestCore;
test.beforeEach(async () => {
  core = await TestCore.start();
});
test.afterEach(async () => {
  await core?.remove();
});

const main = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const card = (page: Page) => page.locator('.start .card');
const again = (page: Page) => page.getByRole('button', { name: 'Try again' });
const settings = async () => (await core.call('settings.get')).result as Record<string, unknown>;

/** When the start screen and the app came up, in ms after the page began; null: not so far. */
type Seen = { card: number | null; app: number | null };
const seen = (page: Page) => page.evaluate(() => (window as unknown as { seen: Seen }).seen);

async function shell(context: BrowserContext, coreLater = false): Promise<Page> {
  const page = await context.newPage();
  await page.addInitScript(() => {
    const seen: Seen = { card: null, app: null };
    (window as unknown as { seen: Seen }).seen = seen;
    new MutationObserver(() => {
      if (document.querySelector('.start .card')) seen.card ??= performance.now();
      if (document.querySelector('.topbar')) seen.app ??= performance.now();
    }).observe(document, { childList: true, subtree: true });
  });
  await installShell(page, core, coreLater);
  return page;
}

/** The app was used with the Night look and settings of its own; then it was closed and its core ended. */
async function usedBefore(context: BrowserContext): Promise<Record<string, unknown>> {
  for (const [key, value] of Object.entries(SAVED)) await core.call('settings.set', { key, value });
  await core.call('look.use', { id: 'night' });
  await core.call('db.put', { store: 'meetings', value: meeting('mine-1', 'Budget review') });
  const page = await shell(context);
  await page.goto('/');
  await expect(page.getByText('Budget review').first()).toBeVisible();
  await page.close();
  const saved = await settings();
  await core.stop();
  return saved;
}

/** The app is open with what was saved, and the core still holds exactly that. */
async function expectSaved(page: Page, saved: Record<string, unknown>): Promise<void> {
  await expect(page.getByText('Budget review').first()).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('background-color', NIGHT_PAGE);
  await page.evaluate(() => (location.hash = '#/settings/integrations'));
  await expect(page.getByLabel('Personal access token')).toHaveValue('saved-token');
  const now = await settings();
  for (const [key, value] of Object.entries(saved)) expect(now[key], key).toEqual(value);
  expect(((await core.call('look.get')).result as { id: string }).id).toBe('night');
}

for (const seconds of [0, 5, 10, 35]) {
  test(`the core comes after ${seconds} s: the app opens by itself with everything saved`, async ({ context }) => {
    const saved = await usedBefore(context);
    await core.startsAfter(seconds);
    const page = await shell(context);
    await page.goto('/');
    if (seconds) {
      await expect(card(page)).toBeVisible();
      await expect(page.getByRole('status')).toContainText('Starting');
      await expect(page.getByRole('status')).not.toContainText(/update/i);
      // Its first picture has the saved look already.
      await expect(page.locator('body')).toHaveCSS('background-color', NIGHT_PAGE);
      await expect(again(page)).toHaveCount(0);
    }
    await expect(main(page)).toBeVisible({ timeout: 45_000 });
    const at = await seen(page);
    if (seconds) {
      expect(at.card).toBeGreaterThan(1_900);
      expect(at.card).toBeLessThan(3_000);
      expect(at.app).toBeLessThan(seconds * 1000 + 3_000);
    } else expect(at.card).toBeNull();
    await expect(card(page)).toHaveCount(0);
    await expectSaved(page, saved);
  });
}

test('the core never comes: it says so, and "Try again" opens the app', async ({ context }) => {
  const saved = await usedBefore(context);
  await core.startsAfter(Infinity);
  const page = await shell(context);
  await page.goto('/');
  await expect(card(page)).toContainText('Starting');
  await expect(page.getByRole('heading', { name: 'The app could not start' })).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole('status')).toContainText('Your meetings and settings are still on this computer.');
  await expect(main(page)).toHaveCount(0);
  // It comes now; the keyboard is on the button already.
  await expect(again(page)).toBeFocused();
  await core.startsAfter(0);
  await page.keyboard.press('Enter');
  await expect(card(page)).toContainText('Starting');
  await expect(main(page)).toBeVisible({ timeout: 45_000 });
  await expectSaved(page, saved);
});

test('the shell reports an error at once: its reason is shown, as often as it fails', async ({ context }) => {
  const saved = await usedBefore(context);
  const reason = 'The background part of Local Transcribe did not start. (/opt/app/ltcd: Permission denied)';
  let hellos = 0;
  core.before = (method) => {
    if (method === 'core.hello') hellos++;
    throw new Error(reason);
  };
  const page = await shell(context);
  await page.goto('/');
  for (const n of [1, 2]) {
    await expect(card(page)).toContainText(reason);
    expect(hellos).toBe(n);
    if (n === 1) await again(page).click();
    await expect.poll(() => hellos).toBe(2);
  }
  core.before = () => undefined;
  await again(page).click();
  await expect(main(page)).toBeVisible();
  await expectSaved(page, saved);
});

test('an answer after the message still opens the app', async ({ context }) => {
  const saved = await usedBefore(context);
  let answer = (): void => undefined;
  const late = new Promise<void>((r) => (answer = r));
  core.before = (method) => (method === 'core.hello' ? late : undefined);
  const page = await shell(context);
  await page.clock.install();
  await page.goto('/');
  await page.clock.runFor(39_000);
  await expect(card(page)).toContainText('Starting');
  await page.clock.runFor(2_000);
  await expect(again(page)).toBeVisible();
  answer();
  await expect(main(page)).toBeVisible();
  await expectSaved(page, saved);
});

test('slow settings are waited for; none at all, or an error, never open the app with standard ones', async ({ context }) => {
  const saved = await usedBefore(context);
  const slow = async (method: string) => {
    if (method === 'settings.get') await new Promise((r) => setTimeout(r, 3_000));
  };
  core.before = slow;
  const page = await shell(context);
  await page.goto('/');
  await expect(card(page)).toContainText('Starting');
  await expect(main(page)).toBeVisible({ timeout: 15_000 });
  await expectSaved(page, saved);
  // The first reading of the start works, the second (the one that is shown) fails.
  let reads = 0;
  core.before = (method) => {
    if (method === 'settings.get' && ++reads > 1) throw new Error('The core closed the connection.');
  };
  await page.goto('about:blank');
  await page.goto('/');
  await expect(card(page)).toContainText('The core closed the connection.');
  await expect(main(page)).toHaveCount(0);
  core.before = () => undefined;
  await again(page).click();
  await expect(main(page)).toBeVisible();
  await expectSaved(page, saved);
});

test('data of an earlier version is imported after a slow start, and replaces nothing', async ({ context }) => {
  // The core has a GitLab address already; the old app has another one, and a language the core lacks.
  await core.call('settings.set', { key: 'setup-skipped', value: 'true' });
  await core.call('settings.set', { key: 'gitlab-config', value: SAVED['gitlab-config'] });
  await writeFile(join(core.root, 'legacy-config', 'settings.json'), JSON.stringify({ 'gitlab-config': { url: 'https://old.example' }, 'asr-language-desktop': 'pl' }));
  const recording = join(core.root, 'legacy-data', 'recordings', 'meetings', 'old-1');
  await mkdir(recording, { recursive: true });
  await writeFile(join(recording, '000001.wav'), 'RIFF');
  const page = await shell(context, true);
  await page.goto('/'); // the old app, without a core
  await expect(main(page)).toBeVisible();
  await page.evaluate(async (row) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open('local-transcribe');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    await new Promise<void>((res, rej) => {
      const t = db.transaction('meetings', 'readwrite');
      t.objectStore('meetings').put(row);
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
    });
    db.close();
    localStorage.setItem('e2e-core', '1');
    localStorage.setItem('appearance', JSON.stringify({ brand: '#9fd3ff', accent: '#2f6bff', depth: 1, halftone: true, motion: true }));
  }, meeting('old-1', 'Old standup'));
  await core.stop();
  await core.startsAfter(5);
  core.before = async (method) => {
    if (method === 'migrate.importFiles') await new Promise((r) => setTimeout(r, 2_000));
  };
  await page.reload();
  await expect(card(page)).toContainText('getting ready');
  // No look of the core yet: the older setting is on the start screen.
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--pink').trim())).toBe('#9fd3ff');
  await expect(card(page)).toContainText('earlier version');
  await expect(page.getByText('Old standup').first()).toBeVisible({ timeout: 15_000 });
  const now = await settings();
  expect(now['gitlab-config']).toEqual(SAVED['gitlab-config']);
  expect(now['asr-language-desktop']).toBe('pl');
  expect(now['migrate.filesImportedAt']).toBeTruthy();
  expect(now['migrate.webviewImportedAt']).toBeTruthy();
  const tracks = (await core.call('recordings.list', { meetingId: 'old-1' })).result as { chunks: string[] }[];
  expect(tracks.flatMap((t) => t.chunks)).toEqual(['000001.wav']);
});

for (const [name, look] of [['light', 'standard'], ['dark', 'night']] as const) {
  for (const width of [375, 1180]) {
    test(`the start screen fits and can be read, ${name}, ${width} px`, async ({ context }) => {
      await core.call('settings.set', { key: 'setup-skipped', value: 'true' });
      await core.call('look.use', { id: look });
      const before = await shell(context);
      await before.goto('/');
      await expect(main(before)).toBeVisible();
      await before.close();
      core.before = (method) => (method === 'core.hello' ? new Promise(() => undefined) : undefined);
      const page = await shell(context);
      await page.setViewportSize({ width, height: 780 });
      await page.clock.install();
      await page.goto('/');
      // The live region is there before its text, so a screen reader reads it out.
      await expect(page.getByRole('status')).toBeEmpty();
      const check = async (part: string) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
        const box = (await card(page).boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        await expect(page.locator('html')).toHaveCSS('color-scheme', name);
        if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `start-${part}-${name}-${width}.png`) });
      };
      await page.clock.runFor(2_100);
      await expect(page.getByRole('heading', { name: 'Starting' })).toBeVisible();
      await check('waiting');
      await page.clock.runFor(38_000);
      await expect(again(page)).toBeFocused();
      await check('failed');
    });
  }
}
