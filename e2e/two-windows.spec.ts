import { existsSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { installShell, LTCD, TestCore } from './test-core';

/**
 * Two open app windows on one REAL core (`LTCD=<path to ltcd>`). Both were
 * opened before anything was saved, so the second one shows old values. Each
 * saves something else through its own form: neither may remove the other's.
 */
test.skip(!LTCD || !existsSync(LTCD), 'set LTCD=<path to ltcd>');
test.describe.configure({ mode: 'parallel' });

let core: TestCore;
let a: Page;
let b: Page;
const saved = async (key: string) => {
  const value = (await core.call('settings.get', { key })).result;
  return (typeof value === 'string' ? JSON.parse(value) : value) as Record<string, unknown>;
};
/** What the core holds in the end. */
const holds = (key: string, what: object) => expect.poll(() => saved(key), { timeout: 3_000 }).toMatchObject(what);

test.beforeEach(async ({ page, context }) => {
  core = await TestCore.start();
  await core.call('settings.set', { key: 'setup-skipped', value: 'true' });
  // Saved before: a window then shows the file, not the browser storage both windows share.
  for (const key of ['recording-prefs', 'shortcuts', 'wrapup-prefs', 'export-prefs']) await core.call('settings.set', { key, value: '{}' });
  [a, b] = [page, await context.newPage()];
});
test.afterEach(async () => {
  await b?.close();
  await core?.remove();
});

async function openBoth(path: string): Promise<void> {
  for (const window of [a, b]) {
    await installShell(window, core);
    await window.goto(path);
    await expect(window.locator('.topbar')).toBeVisible();
    await expect(window.locator('.settings-nav')).toBeVisible();
  }
}

test('calendar accounts', async () => {
  await openBoth('/#/settings/integrations');
  const add = async (page: Page, type: string) => {
    const card = page.getByRole('region', { name: 'Company calendar' });
    await card.getByLabel('Server type').selectOption(type);
    await card.locator('#cal-server').fill(`https://${type}.example/dav`);
    await card.getByLabel('Username').fill('u');
    await card.getByLabel('Password').fill(`secret-${type}`);
    await card.getByRole('button', { name: 'Save calendar settings' }).click();
    await expect(card.getByText('Calendar settings saved on this device.')).toBeVisible();
  };
  await add(a, 'ews');
  await add(b, 'caldav');
  await holds('calendar-config', { activeProvider: 'caldav', configs: { ews: { password: 'secret-ews' }, caldav: { password: 'secret-caldav' } } });
  // And back: the first window has not seen the second one's account.
  await add(a, 'ews');
  await holds('calendar-config', { activeProvider: 'ews', configs: { ews: { password: 'secret-ews' }, caldav: { password: 'secret-caldav' } } });
});

test('GitLab token', async () => {
  await openBoth('/#/settings/integrations');
  const save = async (page: Page) => {
    await page.getByRole('button', { name: 'Save GitLab settings' }).click();
    await expect(page.getByText('GitLab settings saved on this device.')).toBeVisible();
  };
  await a.getByLabel('Personal access token').fill('new-token');
  await save(a);
  await b.getByLabel('GitLab target').selectOption('issue');
  await save(b);
  await holds('gitlab-config', { token: 'new-token', target: 'issue' });
  await expect(b.getByLabel('Personal access token')).toHaveValue('new-token');
});

test('summary provider, key and contents', async () => {
  await openBoth('/#/settings/summaries');
  const save = async (page: Page) => {
    await page.getByRole('button', { name: 'Save summary settings' }).click();
    await expect(page.getByText('LLM settings saved on this device.')).toBeVisible();
  };
  await a.getByLabel('LLM provider').selectOption('custom');
  await a.locator('#llm-base').fill('http://localhost:9/v1');
  await a.locator('#llm-key').fill('sk-summary');
  await a.getByLabel('Decisions').uncheck();
  await save(a);
  await b.getByLabel('Summary language').selectOption('Polish');
  await b.getByLabel('Open questions').uncheck();
  await save(b);
  await holds('llm-config', {
    preset: 'custom', baseUrl: 'http://localhost:9/v1', apiKey: 'sk-summary', language: 'Polish',
    extract: { summary: true, decisions: false, actions: true, questions: false },
  });
});

test('transcription server', async () => {
  await openBoth('/#/settings/models');
  const card = (page: Page) => page.getByRole('region', { name: 'Transcription server' });
  const save = async (page: Page) => {
    await card(page).getByRole('button', { name: 'Save server settings' }).click();
    await expect(card(page).getByRole('status')).toContainText('Saved.');
  };
  await card(a).getByLabel('Server address').fill('https://stt.example');
  await card(a).getByLabel('API key').fill('sk-stt');
  await save(a);
  await card(b).getByLabel('Model (optional)').fill('large');
  await save(b);
  await holds('remote-asr-config', { baseUrl: 'https://stt.example', apiKey: 'sk-stt', model: 'large' });
});

test('own colours and saved looks', async () => {
  test.skip(await core.call('look.get').then(() => false, () => true), 'this core is older than looks');
  await openBoth('/#/settings/appearance');
  const colour = async (page: Page, name: string, value: string) => {
    await page.getByLabel(`${name} colour hex`).fill(value);
    await page.getByLabel(`${name} colour hex`).press('Tab');
  };
  const save = async (page: Page, name: string) => {
    await page.getByRole('button', { name: 'Save this look' }).click();
    await page.getByLabel('Look name').fill(name);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText(`Look saved as “${name}”.`)).toBeVisible();
  };
  await colour(a, 'Brand', '#aaccee');
  await save(a, 'From A');
  await colour(b, 'Accent', '#ffcc00');
  await save(b, 'From B');
  const now = (await core.call('look.get')).result as { look: { colors: Record<string, string> } };
  expect(now.look.colors).toMatchObject({ brand: '#aaccee', accent: '#ffcc00' });
  const names = ((await core.call('look.list')).result as { name: string }[]).map((l) => l.name);
  expect(names).toEqual(expect.arrayContaining(['From A', 'From B']));
});

test('keyboard shortcuts', async () => {
  await openBoth('/#/settings/app');
  const change = async (page: Page, name: string, key: string) => {
    await page.getByRole('button', { name: `Change: ${name}` }).click();
    await page.keyboard.press(key);
  };
  await change(a, 'Mark a moment', 'k');
  await holds('shortcuts', { moment: 'K' });
  await change(b, 'Pause / resume', 'j');
  await holds('shortcuts', { moment: 'K', pause: 'J' });
});

test('recording choices', async () => {
  await openBoth('/#/settings/recording');
  await a.getByLabel('Consent reminder for calls').click();
  await holds('recording-prefs', { consentReminder: false });
  await b.getByLabel('Warn about audio problems').click();
  await holds('recording-prefs', { consentReminder: false, audioWarnings: false });
});

test('wrap-up steps and export files', async () => {
  await openBoth('/#/settings/after');
  const change = async (page: Page, step: string, format: string) => {
    await page.getByRole('checkbox', { name: step }).click();
    await page.getByRole('region', { name: 'Export defaults' }).getByRole('button', { name: format }).click();
  };
  await change(a, 'GitLab issues', 'Markdown');
  await holds('wrapup-prefs', { steps: { gitlab: false } });
  await holds('export-prefs', { formats: { md: false } });
  await change(b, 'Calendar events', 'JSON');
  await holds('wrapup-prefs', { steps: { gitlab: false, calendar: true } });
  await holds('export-prefs', { formats: { md: false, json: true } });
  await expect(b.getByRole('checkbox', { name: 'GitLab issues' })).not.toBeChecked();
});

test('a quick series of changes in one window: all kept, the last one wins', async () => {
  await openBoth('/#/settings/after');
  await b.getByRole('checkbox', { name: 'GitLab issues' }).click();
  await holds('wrapup-prefs', { steps: { gitlab: false } });
  const name = a.getByLabel('File name pattern');
  await name.fill('');
  await name.pressSequentially('{date} notes of the weekly meeting {title}');
  for (let i = 0; i < 5; i++) await a.getByRole('checkbox', { name: 'Calendar events' }).click();
  await expect(name).toHaveValue('{date} notes of the weekly meeting {title}');
  await holds('export-prefs', { fileName: '{date} notes of the weekly meeting {title}' });
  await holds('wrapup-prefs', { steps: { calendar: true, gitlab: false } });
});
