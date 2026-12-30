import { expect, test } from '@playwright/test';
import { installShell, lookCore, show, WIDTHS } from './look-screens';
import { NIGHT_LOOK, STANDARD_LOOK, withChanges } from '../src/app/look';
import { message, nav, panel } from './chat-page';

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
  // A chat with messages: a line asks, and its button opens the text.
  await panel(page).getByRole('button', { name: 'Read more' }).click();
  await expect(panel(page).getByRole('group', { name: 'Allow look changes' })).toBeVisible();
  await panel(page).getByRole('button', { name: 'Allow look changes' }).click();
  await expect(panel(page).getByRole('group', { name: 'Allow look changes' })).toHaveCount(0);
  expect(core.count('agent.setSwitch')).toBe(1);
});

for (const works of [true, false]) test(`Connect with the look notice ${works ? 'allows look changes at once' : 'keeps the question when the switch fails'}`, async ({ page }) => {
  const core = await show(page, { name: 'Home', path: '/#/' });
  core.lookSwitch = null;
  if (!works) core.failNext.set('agent.setSwitch', 'No.');
  await nav(page, 'Chat').click();
  await expect(panel(page).getByText('The current look and names of saved looks are sent along.')).toBeVisible();
  await panel(page).getByRole('button', { name: /^Connect/ }).click();
  await expect(panel(page).getByRole('textbox', { name: 'Message' })).toBeVisible();
  await expect(panel(page).getByRole('group', { name: 'Look changes', exact: true })).toHaveCount(works ? 0 : 1);
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  expect(core.count('agent.setSwitch')).toBe(1);
});

test('switched-off buttons can be read in Night, stripes included', async ({ page }) => {
  await show(page, { name: 'Setup', path: '/#/setup/5' });
  const found = await page.evaluate(() => {
    const classes = ['btn', 'btn btn-primary', 'btn btn-hot', 'btn btn-danger', 'btn btn-sm btn-primary', 'btn btn-hero'];
    const places = ['card', 'cta-red', 'rec-hero', 'rec-alert', 'chat-send', 'record-hero'];
    for (const place of places) for (const cls of classes) {
      const box = Object.assign(document.createElement('div'), { className: place });
      const button = Object.assign(document.createElement('button'), { className: cls, disabled: true, textContent: 'Off' });
      box.append(button);
      document.querySelector('#root')!.append(box);
    }
    return [...document.querySelectorAll<HTMLButtonElement>('.btn:disabled')].map((el) => {
      const s = getComputedStyle(el);
      const light = (rgb: string) => {
        const [r, g, b] = rgb.match(/[\d.]+/g)!.map((n) => { const v = +n / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const ratio = (a: string, b: string) => { const [x, y] = [light(a), light(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const stripes = s.backgroundImage.match(/rgba?\([^)]*\)/g)!.filter((c) => c !== 'rgba(0, 0, 0, 0)');
      return { cls: el.className, on: el.parentElement!.className, worst: Math.min(...[s.backgroundColor, ...stripes].map((c) => ratio(s.color, c))), stripes: stripes.length, opacity: s.opacity };
    });
  });
  expect(found.length).toBeGreaterThan(36); // the real one of this step too
  expect(found.filter((f) => f.worst < 4.5 || !f.stripes || f.opacity !== '1')).toEqual([]);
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

test('with Night on, the older controls show Night and change only what is touched', async ({ page }) => {
  const core = lookCore();
  core.settings.appearance = JSON.stringify({ brand: '#ffd23f', accent: '#ff6a3d', depth: 1, halftone: true, motion: true });
  await show(page, { name: 'Look settings', path: '/#/settings/appearance', full: true }, core);
  const now = () => core.lookState!.look as unknown as typeof NIGHT_LOOK;
  await expect(page.getByRole('region', { name: 'Presets' })).toHaveCount(0);
  await expect(page.getByLabel('Brand colour hex')).toHaveValue('#1b1d21');
  await expect(page.getByLabel('Accent colour hex')).toHaveValue('#ff8a7a');
  await expect(page.getByLabel('Halftone dots on page heads')).not.toBeChecked();
  await expect(page.getByLabel('Shadow depth')).toHaveValue('0');

  // From the Theme panel: the same colours, and Settings follows.
  await page.getByRole('button', { name: 'Theme', exact: true }).click();
  const theme = page.getByRole('dialog', { name: 'Theme colours' });
  await expect(theme).toContainText('#1b1d21');
  await theme.getByRole('button', { name: 'Blue' }).click();
  await expect(theme.getByRole('button', { name: 'Blue' })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('Accent colour hex')).toHaveValue('#2f6bff');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(page.locator('html')).toHaveClass(/no-dots/);
  expect(now()).toEqual(withChanges(NIGHT_LOOK, { colors: { accent: '#2f6bff', onAccent: '#000000' } }));

  // A refusal is said, and the control goes back.
  core.failNext.set('look.set', 'Look not changed: the text would be hard to read.');
  await page.getByLabel('Halftone dots on page heads').click();
  await expect(page.getByRole('alert')).toHaveText('Look not changed: the text would be hard to read.');
  await expect(page.getByLabel('Halftone dots on page heads')).not.toBeChecked();

  await page.getByRole('button', { name: 'Reset to the standard look' }).click();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
  await expect(page.getByLabel('Accent colour hex')).toHaveValue('#5b6f00');
  expect(core.lookState!.id).toBe('standard');
  expect(core.settings.appearance).toContain('#ffd23f');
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
  await expect(page.locator('#look-name-error')).toHaveText(/\S/);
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
    await expect(page.locator('body')).toHaveCSS('background-color', dark ? 'rgb(11, 12, 14)' : 'rgb(247, 247, 242)');
    expect(await html.evaluate((el) => [el.className, el.style.length > 0])).toEqual([
      dark ? expect.stringContaining('no-dots') : expect.stringContaining('quiet-bar'),
      dark,
    ]);
    await expect(page.locator('.topbar')).toHaveCount(0);
    await expect(page.locator('#root')).toHaveText(''); // and no message this early
    // The core's look wins as soon as it is there, and is kept for the next start.
    answer();
    await expect(html).toHaveCSS('color-scheme', 'dark');
    await expect(page.locator('.topbar')).toBeVisible();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('look-copy')!) as unknown)).toEqual(NIGHT_LOOK);
  });
}

for (const [name, look] of [['Standard', STANDARD_LOOK], ['Night', NIGHT_LOOK]] as const) for (const viewport of WIDTHS) {
  test(`Settings, Chat: look changes on and off, ${name}, ${viewport.width} px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const core = lookCore();
    core.lookState = { look: { ...look }, name, id: name.toLowerCase(), rev: 1 };
    core.connected = true;
    await show(page, { name: 'Home', path: '/#/settings/models' }, core);
    const before = [structuredClone(core.lookEntries), structuredClone(core.lookState)];
    await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: /^Chat/ }).click();
    const box = page.getByRole('checkbox', { name: 'Let Claude Code change the look' });
    await expect(box).toBeChecked();
    for (const on of [false, true, false]) {
      await box.click();
      await expect(box).toBeChecked({ checked: on });
      expect(core.lookSwitch).toBe(on);
      await expect(box).toBeFocused();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    if (process.env.CHAT_SHOTS) await page.screenshot({ path: `${process.env.CHAT_SHOTS}/look-switch-${name.toLowerCase()}-${viewport.width}.png` });
    // Saved looks and the look on screen stay; the state outlives a restart of the window.
    expect([core.lookEntries, core.lookState]).toEqual(before);
    await expect(page.locator('html')).toHaveCSS('color-scheme', name === 'Night' ? 'dark' : 'light');
    await page.reload();
    await expect(box).not.toBeChecked();
  });
}

test('switched off on purpose: the chat does not ask, Connect says so and leaves it off', async ({ page }) => {
  const core = lookCore();
  core.lookSwitch = false;
  await show(page, { name: 'Home', path: '/#/settings/chat' }, core);
  const box = page.getByRole('checkbox', { name: /Let (Claude Code|your agent) change the look/ });
  await expect(box).not.toBeChecked();
  await nav(page, 'Chat').click();
  await expect(panel(page).getByText('Look changes are switched off. You can switch them on in Settings, Chat.')).toBeVisible();
  await expect(panel(page).getByText('The current look and names of saved looks are sent along.')).toHaveCount(0);
  await panel(page).getByRole('button', { name: /^Connect/ }).click();
  await expect(panel(page).getByRole('textbox', { name: 'Message' })).toBeVisible();
  await expect(panel(page).getByRole('group', { name: 'Look changes', exact: true })).toHaveCount(0);
  await expect(panel(page).getByRole('group', { name: 'Allow look changes' })).toHaveCount(0);
  expect([core.count('agent.setSwitch'), core.lookSwitch]).toEqual([0, false]);
  // On again, with the chat open beside it.
  await box.click();
  await expect(box).toBeChecked();
  expect(core.lookSwitch).toBe(true);
});

test('the switch works during a reply', async ({ page }) => {
  const core = lookCore();
  core.connected = true;
  await show(page, { name: 'Home', path: '/#/settings/chat' }, core);
  await nav(page, 'Chat').click();
  await message(page).fill('A long answer, please');
  await message(page).press('Enter');
  const stop = panel(page).getByRole('button', { name: /Stop$/ });
  await expect(stop).toBeVisible();
  const box = page.getByRole('checkbox', { name: 'Let Claude Code change the look' });
  for (const on of [false, true]) {
    await box.click();
    await expect(box).toBeChecked({ checked: on });
    expect(core.lookSwitch).toBe(on);
  }
  expect(core.chats.some((c) => c.running)).toBe(true);
});

test('a failed switch shows the state of the core, and says when that is not known', async ({ page }) => {
  const core = await show(page, { name: 'Home', path: '/#/settings/chat' });
  const card = page.getByRole('region', { name: 'Look changes' });
  const box = card.getByRole('checkbox');
  await expect(box).toBeChecked();
  core.failNext.set('agent.setSwitch', 'The settings could not be saved.');
  await box.click();
  await expect(card.getByRole('alert')).toHaveText('Not changed: The settings could not be saved.');
  await expect(box).toBeChecked();
  core.failNext.set('agent.setSwitch', 'The connection to the core is closed.').set('agent.status', 'The connection to the core is closed.');
  await box.click();
  await expect(card.getByRole('alert')).toHaveText('The connection to the core is closed.');
  await expect(box).toHaveCount(0);
  await card.getByRole('button', { name: 'Check again' }).click();
  await expect(box).toBeChecked();
  await expect(card.getByRole('alert')).toHaveCount(0);
});

test('a core without looks has no Chat section in Settings', async ({ page }) => {
  const core = lookCore();
  core.lookState = null;
  await show(page, { name: 'Home', path: '/#/settings/chat' }, core);
  const sections = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(sections.getByRole('button', { name: /^Appearance/ })).toBeVisible();
  await expect(sections.getByRole('button', { name: /^Chat/ })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Let Claude Code change the look' })).toHaveCount(0);
  expect(core.count('agent.status')).toBe(0);
});

test('the first read of the look fails once: the look of last time stays, then the look of the core', async ({ page }) => {
  const core = lookCore();
  core.lookState = { look: { ...STANDARD_LOOK }, name: 'Standard look', id: 'standard', rev: 1 };
  // The start and the read after the subscription both fail.
  const call = core.call.bind(core);
  let failing = true;
  core.call = async (method, params) => { if (failing && method === 'look.get') throw 'The connection to the core is closed.'; return call(method, params); };
  await installShell(page, core);
  await page.addInitScript((copy) => localStorage.setItem('look-copy', copy), JSON.stringify(NIGHT_LOOK));
  await page.goto('/');
  await expect(page.locator('#root > *').first()).toBeVisible();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  expect(await page.evaluate(() => localStorage.getItem('look-copy'))).toBe(JSON.stringify(NIGHT_LOOK));
  failing = false;
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
});

test('Ctrl+Shift+L works while typing, and the text stays', async ({ page }) => {
  const core = lookCore();
  core.connected = true;
  await show(page, { name: 'Home', path: '/#/' }, core);
  await nav(page, 'Chat').click();
  await message(page).fill('half a sentence');
  await message(page).press('Control+Shift+L');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
  await expect(message(page)).toHaveValue('half a sentence');
  await expect(message(page)).toBeFocused();
});

test('the note "is in use" goes when another look comes', async ({ page }) => {
  const core = await show(page, { name: 'Look settings', path: '/#/settings/appearance', full: true });
  const { name } = core.lookEntries[2]!;
  await page.locator('.look-pick').nth(2).click();
  await expect(page.getByText(`${name} is in use.`)).toBeVisible();
  await page.keyboard.press('Control+Shift+L');
  core.emit('look.changed', { rev: 9 });
  await expect(page.getByRole('button', { name: 'Standard look', exact: true })).toBeDisabled();
  await expect(page.getByText(`${name} is in use.`)).toHaveCount(0);
});

test('Rename: the cursor is in the name field, and a refusal stands beside it in the warning colour', async ({ page }) => {
  const core = lookCore();
  core.lookEntries.push({ id: 'own-1', name: 'Company', readyMade: false, look: STANDARD_LOOK });
  await show(page, { name: 'Look settings', path: '/#/settings/appearance', full: true }, core);
  const row = page.getByRole('listitem').filter({ hasText: 'Company' });
  const red = await row.getByRole('button', { name: 'Delete' }).evaluate((el) => getComputedStyle(el).color);
  expect(red).not.toBe('rgb(157, 189, 255)'); // the link colour of Night
  await row.getByRole('button', { name: 'Rename' }).click();
  const form = page.locator('form.look-inline');
  const field = form.getByRole('textbox', { name: 'New look name' });
  await expect(field).toBeFocused();
  core.failNext.set('look.rename', 'Choose another name.');
  await field.fill('Night');
  await field.press('Enter');
  await expect(form.getByRole('alert')).toHaveText('Choose another name.');
  await expect(form.getByRole('alert')).toHaveCSS('color', red);
  await expect(field).toHaveAccessibleDescription('Choose another name.');
  const [a, b] = [await field.boundingBox(), await form.getByRole('alert').boundingBox()];
  expect(b!.y - (a!.y + a!.height)).toBeLessThan(24);
  await field.fill('Office');
  await expect(form.getByRole('alert')).toHaveCount(0);
  await field.press('Enter');
  await expect(page.getByText('Look renamed to “Office”.')).toBeVisible();
});

test('a failed reply and Delete chat have the warning colour of Night', async ({ page }) => {
  const core = lookCore();
  core.connected = true;
  Object.assign(core.chats[0]!.messages[1]!, { state: 'failed', error: 'It broke off.' });
  await show(page, { name: 'Home', path: '/#/' }, core);
  await nav(page, 'Chat').click();
  await expect(panel(page).getByText('[!] Failed. It broke off.')).toHaveCSS('color', 'rgb(255, 138, 122)');
  await panel(page).getByRole('button', { name: /^Chats/ }).click();
  await expect(panel(page).getByRole('button', { name: /^Delete/ }).first()).toHaveCSS('color', 'rgb(255, 138, 122)');
});

for (const width of [1180, 1000, 375]) for (const tab of ['appearance', 'chat', 'app']) test(`Settings: the chosen tab "${tab}" is in sight, ${width} px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 780 });
  const core = lookCore();
  core.connected = true;
  await show(page, { name: 'Settings', path: `/#/settings/${tab}` }, core);
  const seen = () => page.locator('.settings-nav').evaluate((row) => {
    const [out, tab] = [row.getBoundingClientRect(), row.querySelector('.active')!.getBoundingClientRect()];
    return tab.width > 0 && tab.left >= out.left - 1 && tab.right <= out.right + 1;
  });
  if (width === 375) return void await expect.poll(seen).toBe(true);
  await nav(page, 'Chat').click();
  await expect(message(page)).toBeVisible();
  await expect.poll(seen).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('No beside "Allow look changes" switches off for good', async ({ page }) => {
  const core = lookCore();
  Object.assign(core, { connected: true, lookSwitch: null });
  await show(page, { name: 'Home', path: '/#/' }, core);
  await nav(page, 'Chat').click();
  await panel(page).getByRole('button', { name: 'Read more' }).click();
  await panel(page).getByRole('group', { name: 'Allow look changes' }).getByRole('button', { name: 'No', exact: true }).click();
  await expect(panel(page).getByRole('group', { name: /look changes/i })).toHaveCount(0);
  await expect(message(page)).toBeFocused();
  expect(core.lookSwitch).toBe(false);
  await panel(page).getByRole('button', { name: 'Disconnect' }).click();
  await panel(page).getByRole('button', { name: /^Connect/ }).click();
  await expect(message(page)).toBeVisible();
  expect(core.lookSwitch).toBe(false);
});

test('an off made in another window takes the question away', async ({ page }) => {
  const core = lookCore();
  Object.assign(core, { connected: true, lookSwitch: null });
  await show(page, { name: 'Home', path: '/#/' }, core);
  await nav(page, 'Chat').click();
  const line = panel(page).getByRole('group', { name: 'Look changes', exact: true });
  await expect(line).toBeVisible();
  core.lookSwitch = false;
  core.emit('agent.state', { connected: 'claude-code' });
  await expect(line).toHaveCount(0);
});

test('a look that cannot be read leaves the screen as it is, and comes back by itself', async ({ page }) => {
  const core = await show(page, { name: 'Home', path: '/#/' });
  const night = core.lookState!;
  core.lookState = { look: STANDARD_LOOK as never, rev: 0, unread: true };
  const asked = core.all.length;
  core.emit('look.changed', { rev: 2 });
  await expect.poll(() => core.all.slice(asked).filter((m) => m === 'look.get').length).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  core.lookState = { ...night, look: { ...night.look, corners: 3 } };
  await expect.poll(() => page.locator('html').evaluate((el) => el.style.getPropertyValue('--corner')), { timeout: 10_000 }).toBe('3px');
});
