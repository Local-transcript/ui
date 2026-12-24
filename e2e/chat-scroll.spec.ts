import type { Page } from '@playwright/test';
import { NIGHT_LOOK, STANDARD_LOOK, type Look } from '../src/app/look';
import { expectFits, log, message, nav, panel, shot } from './chat-page';
import { expect, test } from './fixtures';
import type { FakeCore } from './fake-core';
import { installShell, lookCore } from './look-screens';

/** The last line of a chat stays in sight, and the look question is seen in a chat with messages. */
test.describe.configure({ mode: 'parallel' });

const SIZES = [
  { width: 1180, height: 800 }, { width: 375, height: 720 },
  { width: 1180, height: 600 }, { width: 375, height: 600 },
];
const LOOKS = { Standard: STANDARD_LOOK, Night: NIGHT_LOOK };
const button = (page: Page, name: string) => panel(page).getByRole('button', { name, exact: true });
const line = (page: Page) => panel(page).getByRole('group', { name: 'Look changes', exact: true });
const question = (page: Page) => panel(page).getByRole('group', { name: 'Allow look changes' });
const place = (page: Page) => log(page).evaluate((el) => ({ top: el.scrollTop, height: el.scrollHeight, toEnd: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop) }));
const atEnd = (page: Page) => expect.poll(async () => (await place(page)).toEnd).toBeLessThanOrEqual(1);

/** The narrow text of the computer's own font, then the wide one with more room. */
const small = (look: Look): Look => ({ ...look, fonts: { ...look.fonts, text: 'system' } });
const tall = (look: Look): Look => ({ ...look, spacing: 1.2, fonts: { ...look.fonts, text: 'jetbrains' } });
const LONG = 'A longer answer, so that the lines break at another place when the letters get wider. '.repeat(3);

async function open(page: Page, look: Look, asked: boolean): Promise<FakeCore> {
  const core = lookCore();
  core.lookState = { look: { ...look }, name: 'Test', id: 'test', rev: 1 } as unknown as FakeCore['lookState'];
  core.connected = true;
  core.lookSwitch = asked ? true : null;
  const chat = core.addChat('Long chat', ...Array.from({ length: 12 }, (_, i) => `${i}: ${LONG}`));
  chat.messages[11]!.actions = [{ id: 'a1', at: Date.now(), group: 'look', name: 'set', status: 'done', text: 'Look changed: fonts', undoable: true, change: 1 }];
  await installShell(page, core);
  await page.goto('/', { waitUntil: 'commit' });
  await nav(page, 'Chat').click();
  await expect(log(page).locator('.chat-msg')).toHaveCount(12);
  await atEnd(page);
  return core;
}
let rev = 1;
async function change(page: Page, core: FakeCore, look: Look): Promise<void> {
  const before = (await place(page)).height;
  core.lookState = { look: { ...look }, name: 'Test', id: 'test', rev: ++rev } as unknown as FakeCore['lookState'];
  core.emit('look.changed', { rev });
  await expect.poll(async () => (await place(page)).height).toBeGreaterThan(before + 60);
}

for (const [name, look] of Object.entries(LOOKS)) for (const size of SIZES) test.describe(`${name}, ${size.width} × ${size.height}`, () => {
  test.use({ viewport: size });

  test('a look with taller text: the chat stays at its last line', async ({ page }) => {
    const core = await open(page, small(look), true);
    await change(page, core, tall(look));
    await atEnd(page);
    await expect(button(page, 'Undo')).toBeInViewport({ ratio: 0.95 });
    await page.setViewportSize({ width: size.width === 375 ? 340 : 1000, height: size.height - 80 });
    await atEnd(page);
    await page.setViewportSize(size);
    await atEnd(page);
    await expectFits(page);
  });

  test('scrolled up: a look and a new window size do not move the reader', async ({ page }) => {
    const core = await open(page, small(look), true);
    await log(page).hover();
    await page.mouse.wheel(0, -900);
    await expect.poll(async () => (await place(page)).toEnd).toBeGreaterThan(500);
    const seen = () => log(page).evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [...el.querySelectorAll('.chat-msg')].findIndex((m) => m.getBoundingClientRect().bottom > box.top + 1);
    });
    const [message, before] = [await seen(), await place(page)];
    await change(page, core, tall(look));
    await page.setViewportSize({ width: size.width, height: size.height - 80 });
    await page.waitForTimeout(400);
    expect(await seen()).toBe(message);
    expect((await place(page)).toEnd).toBeGreaterThanOrEqual(before.toEnd);
  });

  test('connected before looks: the question is seen in an old chat', async ({ page }) => {
    const core = await open(page, look, false);
    // In sight without scrolling, with "Send" and the last line.
    await expect(button(page, 'Read more')).toBeInViewport({ ratio: 0.95 });
    await expect(button(page, 'Undo')).toBeInViewport({ ratio: 0.95 });
    await expect(button(page, 'Allow look changes')).toHaveCount(0);
    await expectFits(page);
    await shot(page, `ask-old-${name}-${size.height}`);

    // A new reply stays in sight under the line.
    await message(page).fill('Hello');
    await message(page).press('Enter');
    await expect.poll(() => core.running()).toBeTruthy();
    core.write(LONG);
    core.end();
    await expect(log(page).locator('.chat-msg')).toHaveCount(14);
    await expect(log(page).locator('.chat-msg').last()).toContainText('A longer answer');
    await atEnd(page);
    await expect(line(page)).toBeInViewport({ ratio: 0.95 });

    // "Later" comes back to the last line and allows nothing.
    await button(page, 'Read more').click();
    await expect(question(page)).toBeFocused();
    await expect(question(page).getByText('What Claude Code can do here')).toBeInViewport();
    await expect.poll(async () => (await place(page)).top).toBe(0);
    await expectFits(page);
    await shot(page, `ask-open-${name}-${size.height}`);
    await button(page, 'Later').click();
    await expect(question(page)).toHaveCount(0);
    await atEnd(page);
    expect(core.count('agent.setSwitch')).toBe(0);

    // By keyboard; then the line is gone for good.
    await button(page, 'Read more').press('Enter');
    await button(page, 'Allow look changes').press('Enter');
    await expect(line(page)).toHaveCount(0);
    await expect(question(page)).toHaveCount(0);
    await expect(message(page)).toBeFocused();
    await atEnd(page);
    expect(core.count('agent.setSwitch')).toBe(1);
  });
});

test('scrolled up inside a reply that grows: the reader stays', async ({ page }) => {
  const core = await open(page, STANDARD_LOOK, true);
  await message(page).fill('Hello');
  await message(page).press('Enter');
  await expect.poll(() => core.running()).toBeTruthy();
  core.write(LONG.repeat(12));
  await expect.poll(async () => (await place(page)).height).toBeGreaterThan(3000);
  await atEnd(page);
  await log(page).hover();
  await page.mouse.wheel(0, -300);
  await expect.poll(async () => (await place(page)).toEnd).toBeGreaterThan(290);
  await page.waitForTimeout(300);
  const before = await place(page);
  for (let i = 0; i < 5; i++) core.write(LONG);
  await expect.poll(async () => (await place(page)).height).toBeGreaterThan(before.height + 100);
  await page.waitForTimeout(200);
  expect((await place(page)).top).toBe(before.top);
});

test('a font that loads late: the chat stays at its last line', async ({ page }) => {
  let load = (): void => undefined;
  const wait = new Promise<void>((done) => (load = done));
  await page.route(/jetbrains.*\.woff2?$/, async (route) => {
    await wait;
    await route.continue();
  });
  const core = await open(page, small(STANDARD_LOOK), true);
  await change(page, core, tall(STANDARD_LOOK));
  const before = (await place(page)).height;
  load();
  await expect.poll(async () => (await place(page)).height).not.toBe(before);
  await atEnd(page);
});

/**
 * The desktop web view (WebKit) goes on drawing the messages at the old place
 * when the panel loses "sticky" while its text gets shorter: the chat looks
 * empty. Chromium does not, so this holds the rule and not the picture.
 */
test('the panel is sticky at every width, and does not move on a narrow window', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 780 });
  await open(page, NIGHT_LOOK, true);
  for (const [width, height] of [[1180, 780], [900, 780], [375, 780], [375, 420], [1180, 780]] as const) {
    await page.setViewportSize({ width, height });
    await expect(panel(page)).toHaveCSS('position', 'sticky');
    await atEnd(page);
    if (width > 980) continue;
    const moved = await panel(page).evaluate((el) => {
      const now = el.getBoundingClientRect().top;
      el.style.position = 'static';
      const free = el.getBoundingClientRect().top;
      el.style.position = '';
      return now - free;
    });
    expect(moved).toBe(0);
  }
});
