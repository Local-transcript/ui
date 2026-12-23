import { expect, test } from '@playwright/test';
import { installShell, lookCore, show } from './look-screens';
import { NIGHT_LOOK, STANDARD_LOOK, withChanges } from '../src/app/look';
import { nav, panel } from './chat-page';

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

test('an already connected person must allow look changes once', async ({ page }) => {
  const core = await show(page, { name: 'Home', path: '/#/' });
  core.connected = true;
  core.lookSwitch = null;
  await nav(page, 'Chat').click();
  await expect(panel(page).getByRole('group', { name: 'Allow look changes' })).toBeVisible();
  await panel(page).getByRole('button', { name: 'Allow look changes' }).click();
  await expect(panel(page).getByRole('group', { name: 'Allow look changes' })).toHaveCount(0);
  expect(core.count('agent.setSwitch')).toBe(1);
});

test('saved action lines show refusals and undo completed look changes', async ({ page }) => {
  const core = await show(page, { name: 'Home', path: '/#/' });
  core.connected = true;
  const reply = core.chats[0]!.messages[1]!;
  reply.actions = [
    { id: 'act1', at: Date.now(), group: 'look', name: 'set', status: 'done', text: 'Changed the look to dark.', undoable: true, change: 1 },
    { id: 'act2', at: Date.now(), group: 'look', name: 'set', status: 'refused', text: 'This text would be hard to read.', undoable: false },
  ];
  core.lookHistory.push(STANDARD_LOOK);
  await nav(page, 'Chat').click();
  await expect(panel(page).getByText('Changed the look to dark.')).toBeVisible();
  await expect(panel(page).getByText('This text would be hard to read.')).toBeVisible();
  await panel(page).getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
  expect(core.all.filter((method) => method === 'look.undo')).toHaveLength(1);
});

const LAST = withChanges(NIGHT_LOOK, { corners: 4 });

test('the last own look is listed plainly, can only be used, and is never offered for replacing', async ({ page }) => {
  const core = await show(page, { name: 'Look settings', path: '/#/settings/appearance', full: true });
  await expect(page.getByRole('button', { name: 'Your last look' })).toHaveCount(0);
  // The agent changes the look while Settings is open: the core now lists it.
  core.lookEntries.push({ id: 'last-own', name: 'Your last look', readyMade: false, look: LAST }, { id: 'own-1', name: 'Company', readyMade: false, look: STANDARD_LOOK });
  core.emit('look.changed', { rev: 2 });
  const row = page.getByRole('listitem').filter({ hasText: 'Your last look' });
  await expect(row).toBeVisible();
  await expect(row).toHaveText('Your last look');
  await expect(row.getByRole('button')).toHaveCount(1);
  await expect(page.getByRole('listitem').filter({ hasText: '“Company”' }).getByRole('button', { name: /Rename|Delete/ })).toHaveCount(2);

  await page.getByRole('button', { name: 'Save this look' }).click();
  await page.getByLabel('Look name').fill(' your  LAST look ');
  await expect(page.getByText(/already a look called/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(/is the name of a look the app has itself/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Replace look' })).toHaveCount(0);
  await page.getByLabel('Look name').fill('company');
  await expect(page.getByText('There is already a look called “Company”. Replace it?')).toBeVisible();

  await row.getByRole('button').click();
  await expect(page.getByText('Your last look is in use.')).toBeVisible();
  expect(await page.locator('html').evaluate((el) => el.style.getPropertyValue('--corner'))).toBe('4px');
});

for (const [name, copy, dark] of [
  ['a sound copy draws it', JSON.stringify(NIGHT_LOOK), true],
  ['a broken copy leaves the standard look', JSON.stringify({ ...NIGHT_LOOK, corners: 99 }), false],
  ['an unreadable copy leaves the standard look', JSON.stringify(withChanges(NIGHT_LOOK, { colors: { text: '#141518' } })), false],
] as const) {
  test(`first picture before the core answers: ${name}`, async ({ page }) => {
    const core = lookCore();
    let answer = (): void => undefined;
    const waiting = new Promise<void>((resolve) => { answer = resolve; });
    const call = core.call.bind(core);
    core.call = async (method, params) => { await waiting; return call(method, params); };
    await installShell(page, core);
    await page.addInitScript((text) => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('look-copy', text); sessionStorage.setItem('seeded', '1'); } }, copy);
    await page.goto('/');
    const html = page.locator('html');
    await expect(page.locator('body')).toHaveCSS('background-color', dark ? 'rgb(11, 12, 14)' : 'rgb(255, 255, 255)');
    expect(await html.evaluate((el) => [el.className, el.style.length > 0])).toEqual([dark ? expect.stringContaining('no-dots') : '', dark]);
    await expect(page.locator('#root > *')).toHaveCount(0);
    // The core's look wins as soon as it is there, and is kept for the next start.
    answer();
    await expect(html).toHaveCSS('color-scheme', 'dark');
    await expect(page.locator('#root > *').first()).toBeVisible();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('look-copy')!) as unknown)).toEqual(NIGHT_LOOK);
  });
}
