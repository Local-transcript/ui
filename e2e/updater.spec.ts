import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';

/** Desktop shell whose updater reports v9.9.9; install fails so the page stays. */
async function mockDesktopWithUpdate(page: Page, canSelfUpdate = true): Promise<void> {
  await page.addInitScript((selfUpdate) => {
    const w = window as unknown as {
      __installs: number;
      __TAURI_INTERNALS__: { invoke: (cmd: string) => Promise<unknown> };
    };
    w.__installs = 0;
    let downloaded = 0;
    w.__TAURI_INTERNALS__ = {
      invoke: async (cmd) => {
        switch (cmd) {
          case 'native_update_check':
            return {
              currentVersion: '0.1.1', available: true, version: '9.9.9', notes: 'Faster transcription.',
              date: null, canSelfUpdate: selfUpdate,
              downloadUrl: 'https://github.com/Local-transcript/ui/releases/tag/v9.9.9-ubuntu',
            };
          case 'native_update_install':
            w.__installs++;
            await new Promise((r) => setTimeout(r, 800));
            throw new Error('Update failed: signature mismatch');
          case 'native_update_progress':
            downloaded = Math.min(100, downloaded + 25);
            return { stage: 'downloading', downloaded, total: 100, error: null };
          case 'native_storage_dir': return '/tmp/Local Transcribe';
          default: return null;
        }
      },
    };
  }, canSelfUpdate);
}

// In-app updates are off for now (UPDATES_ENABLED = false in src/platform/updater.ts).
// These cover the updater UI; un-skip them when it is turned back on.
test.describe.skip('in-app updater (disabled for now)', () => {
  test('launch check (when turned on) surfaces an update; install needs a click and reports failures', async ({ page }) => {
    await mockDesktopWithUpdate(page);
    await page.addInitScript(() => localStorage.setItem('update-auto-check', 'true'));
    await page.goto('/');
    const chip = page.getByRole('button', { name: 'Update available · v9.9.9' });
    await expect(chip).toBeVisible({ timeout: 10_000 });
    expect(await page.evaluate(() => (window as unknown as { __installs: number }).__installs)).toBe(0);

    await chip.click();
    const card = page.getByLabel('Updates');
    await expect(card.getByText('Version 9.9.9 is available.')).toBeVisible();
    await expect(card.getByText('Faster transcription.')).toBeVisible();
    await card.getByRole('button', { name: 'Install & restart now' }).click();
    await expect(card.getByLabel('Update progress')).toBeVisible();
    await expect(card.getByText('Update failed: signature mismatch')).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __installs: number }).__installs)).toBe(1);
  });

  test('deb/rpm installs get a download button instead of self-update', async ({ page }) => {
    await mockDesktopWithUpdate(page, false);
    await page.goto('/#/settings/app');
    const card = page.getByLabel('Updates');
    await card.getByRole('button', { name: 'Check for updates' }).click();
    await expect(card.getByRole('button', { name: 'Download v9.9.9' })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Install & restart now' })).toHaveCount(0);
  });

  test('the app does not check for updates on launch unless the user turned it on', async ({ page }) => {
    await mockDesktopWithUpdate(page);
    await page.goto('/#/settings/app');
    await expect(page.getByLabel('Updates').getByRole('checkbox', { name: /Check for updates when/ })).not.toBeChecked();
    await page.waitForTimeout(6_000);
    await expect(page.getByRole('button', { name: /Update available/ })).toHaveCount(0);
  });
});

test('updates are manual for now: no launch check, Settings points to the download page', async ({ page }) => {
  await mockDesktopWithUpdate(page);
  await page.addInitScript(() => {
    localStorage.setItem('update-auto-check', 'true');
    const w = window as unknown as { __checks: number; __opened: string[]; __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } };
    w.__checks = 0; w.__opened = [];
    const inner = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'native_update_check') w.__checks++;
      if (cmd === 'native_open_url') { w.__opened.push((args as { url: string }).url); return null; }
      return inner(cmd, args);
    };
  });
  await page.goto('/#/settings/app');
  const card = page.getByLabel('Updates');
  await expect(card.getByText('Automatic updates are off for now')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Check for updates' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Open the download page' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __opened: string[] }).__opened)).toEqual(['https://transcript.sierock.com/#download']);
  await page.waitForTimeout(6_000);
  await expect(page.getByRole('button', { name: /Update available/ })).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __checks: number }).__checks)).toBe(0);
});
