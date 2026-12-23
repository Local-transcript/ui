import { expect, test } from '@playwright/test';
import { lookCore, show } from './look-screens';
import { STANDARD_LOOK } from '../src/app/look';

test('save a named look and switch between it and Standard while disconnected', async ({ page }) => {
  const core = lookCore();
  await show(page, { name: 'Look settings', path: '/#/settings/appearance', full: true });
  // The fake app has no connected agent; Settings still reads and applies core looks.
  await page.getByRole('button', { name: 'Save this look' }).click();
  await page.getByLabel('Look name').fill('Company');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: '“Company”' })).toBeVisible();
  await page.getByRole('button', { name: 'Standard look', exact: true }).click();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
  await page.getByRole('button', { name: '“Company”' }).click();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(page.getByText('Company is in use.')).toBeVisible();
});

test('Ctrl+Shift+L restores Standard from any screen', async ({ page }) => {
  await show(page, { name: 'Home', path: '/#/' });
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await page.keyboard.press('Control+Shift+L');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
});

test('a core look.changed event updates the open screen without reload', async ({ page }) => {
  const core = await show(page, { name: 'Home', path: '/#/' });
  const before = await page.locator('body').textContent();
  core.lookState = { look: STANDARD_LOOK, name: 'Standard look', id: 'standard', rev: 2 };
  core.emit('look.changed', { rev: 2 });
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
  expect(await page.locator('body').textContent()).toBe(before);
});
