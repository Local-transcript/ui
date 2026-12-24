import { existsSync } from 'node:fs';
import { chmod, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { FakeCore } from './fake-core';
import { message, nav } from './chat-page';
import { expect, test } from './fixtures';
import { installShell, lookCore } from './look-screens';
import { installShell as installRealShell, LTCD, TestCore } from './test-core';

/** A change that the core refuses to save must not pass for saved. Word for word the real core's sentence. */
const REFUSED = 'Your settings file cannot be read, so nothing was saved. Check that you are allowed to open it, then try again.';
const said = (page: Page) => page.getByRole('alert').filter({ hasText: REFUSED });
const SHOTS = process.env.REFUSAL_SHOTS;
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };

/** A simulated core that refuses every save while `refusing.on`. */
async function open(page: Page, path: string, before?: (core: FakeCore) => void): Promise<{ core: FakeCore; refusing: { on: boolean } }> {
  const core = lookCore();
  before?.(core);
  const refusing = { on: true };
  const answer = core.call.bind(core);
  core.call = async (method, params) => {
    if (method === 'settings.set' && refusing.on) {
      core.all.push(method);
      throw REFUSED;
    }
    return answer(method, params);
  };
  await installShell(page, core);
  await page.goto(path);
  return { core, refusing };
}

test('a refused change is said once and does not show as saved; after saving works again, a new refusal is said again', async ({ page }) => {
  const { refusing, core } = await open(page, '/#/settings/recording');
  const lid = page.getByLabel('Keep recording if the lid closes');
  await expect(lid).not.toBeChecked();
  await expect(said(page)).toHaveCount(0); // nothing changed by a person yet
  await lid.click();
  await expect(said(page)).toBeVisible();
  await expect(lid).not.toBeChecked();
  await page.getByLabel('Consent reminder for calls').click();
  await expect(page.getByLabel('Consent reminder for calls')).toBeChecked();
  await expect(said(page)).toHaveCount(1);
  await said(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(said(page)).toHaveCount(0);
  await lid.click();
  await expect(said(page)).toBeVisible();

  refusing.on = false;
  await lid.click();
  await expect(lid).toBeChecked();
  await expect(said(page)).toHaveCount(0);
  expect(JSON.parse(String(core.settings['recording-prefs']))).toMatchObject({ keepAwake: true });
  refusing.on = true;
  await lid.click();
  await expect(said(page)).toBeVisible();
  await expect(lid).toBeChecked();
});

test('a shortcut that was not saved keeps its former key', async ({ page }) => {
  await open(page, '/#/settings/app');
  const row = page.getByRole('row', { name: /Pause \/ resume/ });
  await row.getByRole('button').click();
  await page.keyboard.press('Control+Shift+K');
  await expect(said(page)).toBeVisible();
  await expect(row).toContainText('P');
  await expect(row).not.toContainText('K');
});

test('typing in a field says it once, not at every key', async ({ page }) => {
  const { core } = await open(page, '/#/settings/after');
  await page.evaluate(() => {
    const w = window as unknown as { __said: number };
    w.__said = 0;
    new MutationObserver((all) => all.forEach((m) => m.addedNodes.forEach((n) => {
      if (n instanceof Element && n.matches('.error-toast')) w.__said += 1;
    }))).observe(document.body, { childList: true, subtree: true });
  });
  await page.getByLabel('File name pattern').pressSequentially('abcdef', { delay: 30 });
  await expect(said(page)).toBeVisible();
  expect(core.all.filter((m) => m === 'settings.set').length).toBeGreaterThan(3);
  expect(await page.evaluate(() => (window as unknown as { __said: number }).__said)).toBe(1);
});

test('the spoken language goes back when it was not saved', async ({ page }) => {
  await open(page, '/#/settings/models');
  const language = page.getByLabel('Spoken language');
  const before = await language.inputValue();
  await language.selectOption('de');
  await expect(said(page)).toBeVisible();
  await expect(language).toHaveValue(before);
});

test('GitLab stays connected when Disconnect was not saved', async ({ page }) => {
  await open(page, '/#/settings/integrations');
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByText(REFUSED)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible();
});

test('the standard look brought back by its keys, but not saved, is said', async ({ page }) => {
  const { core } = await open(page, '/');
  await expect(nav(page, 'Home')).toBeVisible();
  core.failNext.set('look.use', REFUSED);
  await page.keyboard.press('Control+Shift+L');
  await expect(said(page)).toBeVisible();
});

test('settings moved from an older version stay silent', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('recording-prefs', JSON.stringify({ keepAwake: true })));
  const { core } = await open(page, '/#/settings/recording');
  await expect(page.getByLabel('Keep recording if the lid closes')).toBeChecked();
  await expect.poll(() => core.all.includes('settings.set')).toBe(true);
  await page.waitForTimeout(300);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('during setup it is said too, and setup can still be left', async ({ page }) => {
  await open(page, '/#/setup/7', (core) => { delete core.settings['setup-skipped']; core.answers.set('db.getAll', []); });
  await page.getByRole('button', { name: 'Go to Home' }).click();
  await expect(said(page)).toBeVisible();
  await expect(page.locator('#meeting-title')).toBeVisible();
});

for (const [width, height] of [[1280, 800], [1000, 720], [800, 720], [375, 720], [320, 640]] as const) {
  test(`the message fits ${width} px, also with the chat open`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, '/#/settings/recording', (core) => { core.connected = true; });
    await page.getByLabel('Keep recording if the lid closes').click();
    const fits = async () => {
      const box = (await said(page).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y + box.height).toBeLessThanOrEqual(height);
      expect(box.height).toBeLessThan(180); // not squeezed into a narrow strip (160 with the wider fonts of GitHub's Ubuntu)
      return box;
    };
    await fits();
    await shot(page, `refused-${width}`);
    await nav(page, 'Chat').click();
    await expect(message(page)).toBeVisible();
    const box = await fits();
    const field = (await message(page).boundingBox())!;
    const apart = box.x + box.width <= field.x || box.y + box.height <= field.y || box.y >= field.y + field.height;
    expect(apart).toBe(true);
    await shot(page, `refused-chat-${width}`);
    await said(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(said(page)).toHaveCount(0);
  });
}

test.describe('with the real core', () => {
  test.skip(!LTCD || !existsSync(LTCD), 'set LTCD=<path to ltcd>');
  let core: TestCore;
  let file: string;
  test.beforeEach(async () => {
    core = await TestCore.start();
    await core.call('settings.set', { key: 'recording-prefs', value: JSON.stringify({ consentReminder: false }) });
    await core.call('settings.set', { key: 'setup-skipped', value: 'true' });
    file = (await readdir(join(core.root, 'data'), { recursive: true })).find((f) => f.endsWith('settings.enc'))!;
    file = join(core.root, 'data', file);
  });
  test.afterEach(async () => {
    await chmod(file, 0o600).catch(() => undefined);
    await core.remove();
  });

  test('a settings file that cannot be read: the change is refused, said, and saved once it can be read', async ({ page }) => {
    await installRealShell(page, core);
    await page.goto('/#/settings/recording');
    const consent = page.getByLabel('Consent reminder for calls');
    await expect(consent).not.toBeChecked();
    await chmod(file, 0);
    await consent.click();
    await expect(said(page)).toBeVisible();
    await expect(consent).not.toBeChecked();

    await chmod(file, 0o600);
    await consent.click();
    await expect(consent).toBeChecked();
    await expect(said(page)).toHaveCount(0);
    const saved = (await core.call('settings.get', { key: 'recording-prefs' })).result as string;
    expect(JSON.parse(saved)).toMatchObject({ consentReminder: true });
    await page.reload();
    await expect(consent).toBeChecked();
  });

  test('the app started while the file cannot be read: a change is still said', async ({ page }) => {
    await chmod(file, 0);
    await core.stop();
    await installRealShell(page, core);
    await page.goto('/#/settings/recording');
    const lid = page.getByLabel('Keep recording if the lid closes');
    await expect(lid).toBeVisible();
    await expect(said(page)).toHaveCount(0);
    await lid.click();
    await expect(said(page)).toBeVisible();
    await expect(lid).not.toBeChecked();

    // Looks have a file of their own, first made from the settings: refused as well, and said where the colour is chosen.
    await page.getByRole('button', { name: 'Theme', exact: true }).click();
    const theme = page.getByRole('dialog', { name: 'Theme colours' });
    await theme.getByRole('button', { name: 'Amber' }).click();
    await expect(theme.getByRole('alert')).toContainText('cannot be read');
    await expect(theme.getByRole('button', { name: 'Amber' })).toHaveAttribute('aria-pressed', 'false');
  });
});
