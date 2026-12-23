import type { Page } from '@playwright/test';
import { log, message, nav, panel, say } from './chat-page';
import { expect, test } from './fixtures';
import { installShell, LTCD, TestCore } from './test-core';

/** This app on a REAL core that has chat but no looks yet (`LTCD=<path to an older ltcd>`): all as before. */
test.skip(!LTCD, 'set LTCD=<path to an ltcd without looks>');
test.describe.configure({ mode: 'parallel' });

let core: TestCore;
test.beforeEach(async () => {
  core = await TestCore.start();
  const older = await core.call('look.get').then(() => false, (err: Error) => /^Unknown method/.test(err.message));
  test.skip(!older, 'this core has looks');
});
test.afterEach(() => core?.remove());
const css = (page: Page, name: string) => page.locator('html').evaluate((el, n) => getComputedStyle(el).getPropertyValue(n).trim(), name);

test('an older core: no Look section, the older colours work and stay', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await installShell(page, core);
  await page.goto('/#/settings/appearance');
  await expect(page.getByRole('region', { name: 'Presets' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Look', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: /Harbour/ }).click();
  await expect.poll(() => css(page, '--pink')).toBe('#9fd3ff');
  expect((await core.call('settings.get', { key: 'appearance' })).result).toContain('#9fd3ff');
  await page.reload();
  await expect.poll(() => css(page, '--pink')).toBe('#9fd3ff');
  await page.keyboard.press('Control+Shift+L');
  await expect.poll(() => css(page, '--pink')).toBe('#f48ca8');
  expect(errors).toEqual([]);
});

test('an older core: Connect says nothing about looks, text chat works', async ({ page }) => {
  await core.installAgent();
  await installShell(page, core);
  await page.goto('/');
  await nav(page, 'Chat').click();
  await expect(panel(page).getByRole('button', { name: /^Connect/ })).toBeVisible();
  await expect(panel(page)).not.toContainText('saved looks');
  await panel(page).getByRole('button', { name: /^Connect/ }).click();
  await expect(message(page)).toBeVisible();
  await expect(panel(page).getByRole('group', { name: 'Allow look changes' })).toHaveCount(0);
  await say(page, 'hello');
  await expect(log(page)).toContainText('This reply came in pieces.');
  await expect(log(page).locator('.chat-action')).toHaveCount(0);
});
