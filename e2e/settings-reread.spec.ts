import { existsSync } from 'node:fs';
import { chmod, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { installShell, LTCD, TestCore } from './test-core';

/**
 * The app was opened while the settings file could not be read, so it shows
 * nothing or an older backup. Once the file is repaired, "try again" must not
 * cost anyone the logins that are only in the file. With the real core.
 */
const REFUSED = 'Your settings file cannot be read, so nothing was saved. Check that you are allowed to open it, then try again.';
const account = (provider: string, password = `secret-${provider}`) => ({ provider, serverUrl: `https://${provider}.example/dav`, username: 'u', password });
type Calendars = { activeProvider: string; configs: Record<string, { password: string; serverUrl: string }> };

test.skip(!LTCD || !existsSync(LTCD), 'set LTCD=<path to ltcd>');
let core: TestCore;
let files: string[];
const readable = async (file: boolean, backup: boolean) => {
  await chmod(files[0]!, file ? 0o600 : 0);
  await chmod(files[1]!, backup ? 0o600 : 0);
};
const saved = async <T>(key: string) => (await core.call('settings.get', { key })).result as T;
const calendars = async () => JSON.parse(await saved<string>('calendar-config')) as Calendars;

test.beforeEach(async () => {
  core = await TestCore.start();
  const set = (key: string, value: unknown) => core.call('settings.set', { key, value });
  await set('setup-skipped', 'true');
  await set('recording-prefs', JSON.stringify({ consentReminder: false }));
  await set('gitlab-config', { url: 'https://git.example', project: 'team/notes', token: 'saved-token', target: 'wiki', branch: 'main', labels: 'mine' });
  await set('calendar-config', JSON.stringify({ activeProvider: 'graph', configs: { graph: account('graph', 'old') } }));
  // The last change: what the backup does not have.
  await set('calendar-config', JSON.stringify({ activeProvider: 'ews', configs: { ews: account('ews'), graph: account('graph') } }));
  const dir = join(core.root, 'data');
  const file = join(dir, (await readdir(dir, { recursive: true })).find((f) => f.endsWith('settings.enc'))!);
  files = [file, `${file}.bak`];
});
test.afterEach(async () => {
  await readable(true, true).catch(() => undefined);
  await core.remove();
});

async function openUnreadable(page: Page, backup: boolean, path: string): Promise<void> {
  await readable(false, backup);
  await core.stop(); // the core reads the files when it starts
  await installShell(page, core);
  await page.goto(path);
}

for (const backup of [true, false]) {
  test(`a calendar saved again after the repair keeps the other logins (${backup ? 'opened with the older backup' : 'opened with nothing'})`, async ({ page }) => {
    await openUnreadable(page, backup, '/#/settings/integrations');
    const card = page.getByRole('region', { name: 'Company calendar' });
    const token = page.getByLabel('Personal access token');
    await expect(token).toHaveValue(backup ? 'saved-token' : '');
    await card.getByLabel('Server type').selectOption('caldav');
    await card.locator('#cal-server').fill('https://caldav.example/dav');
    await card.getByLabel('Username').fill('u');
    await card.getByLabel('Password').fill('secret-caldav');
    await card.getByRole('button', { name: 'Save calendar settings' }).click();
    await expect(card.getByText(REFUSED)).toBeVisible();

    await readable(true, true);
    await expect(card.locator('#cal-server')).toHaveValue('https://caldav.example/dav');
    await card.getByRole('button', { name: 'Save calendar settings' }).click();
    await expect(card.getByText('Calendar settings saved on this device.')).toBeVisible();
    const now = await calendars();
    expect(now.activeProvider).toBe('caldav');
    expect(Object.fromEntries(Object.entries(now.configs).map(([p, c]) => [p, c.password]))).toEqual({
      caldav: 'secret-caldav', ews: 'secret-ews', graph: 'secret-graph',
    });
    await expect(card.getByLabel('Password')).toHaveValue('secret-caldav');

    // The rest of the screen shows the file now, and a save there keeps the login too.
    await expect(token).toHaveValue('saved-token');
    await page.getByLabel('GitLab target').selectOption('issue');
    await page.getByRole('button', { name: 'Save GitLab settings' }).click();
    await expect(page.getByText('GitLab settings saved on this device.')).toBeVisible();
    expect(await saved('gitlab-config')).toMatchObject({ url: 'https://git.example', token: 'saved-token', target: 'issue', labels: 'mine' });
  });
}

test('GitLab saved again after the repair keeps the login, and what was typed', async ({ page }) => {
  await openUnreadable(page, false, '/#/settings/integrations');
  await page.getByLabel('GitLab target').selectOption('issue');
  await page.getByRole('button', { name: 'Save GitLab settings' }).click();
  await expect(page.getByText(REFUSED)).toBeVisible();
  await readable(true, true);
  await page.getByRole('button', { name: 'Save GitLab settings' }).click();
  await expect(page.getByText('GitLab settings saved on this device.')).toBeVisible();
  expect(await saved('gitlab-config')).toMatchObject({ url: 'https://git.example', token: 'saved-token', target: 'issue', labels: 'mine' });
  await expect(page.getByLabel('Personal access token')).toHaveValue('saved-token');
  await expect(page.getByLabel('GitLab target')).toHaveValue('issue');
});

test('old values of this browser are not moved over the file after the repair', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('recording-prefs', JSON.stringify({ consentReminder: true, keepAwake: true })));
  await openUnreadable(page, false, '/#/settings/recording');
  const consent = page.getByLabel('Consent reminder for calls');
  await expect(consent).toBeChecked(); // the old value, shown while there is no better one
  await readable(true, true);
  await page.getByRole('button', { name: 'Home' }).click();
  await page.goto('/#/settings/recording');
  await expect(consent).toBeVisible();
  await page.waitForTimeout(300); // time for a move that must not come
  expect(JSON.parse(await saved<string>('recording-prefs'))).toEqual({ consentReminder: false });

  // One choice is changed: the others are those of the file.
  await page.getByLabel('Warn about audio problems').click();
  await expect(consent).not.toBeChecked();
  expect(JSON.parse(await saved<string>('recording-prefs'))).toMatchObject({ consentReminder: false, keepAwake: false, audioWarnings: false });
});
