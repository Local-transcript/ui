import { expect, type Page } from '@playwright/test';

/** The Chat panel on a page, for the tests with the simulated and with the real core. */
export const nav = (page: Page, name: string) => page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name, exact: true });
export const panel = (page: Page) => page.getByRole('region', { name: 'Chat', exact: true });
export const message = (page: Page) => panel(page).getByRole('textbox', { name: 'Message' });
export const log = (page: Page) => panel(page).getByRole('log', { name: 'Messages' });

export async function say(page: Page, text: string): Promise<void> {
  await message(page).fill(text);
  await message(page).press('Enter');
  await expect(log(page).getByText(text, { exact: true })).toBeVisible();
}

/** No sideways scrolling, every control of the panel inside the window, and no text wider than its place. */
export async function expectFits(page: Page): Promise<void> {
  const cut = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const height = window.innerHeight;
    const out = [...document.querySelectorAll('#agent-chat, #agent-chat button, #agent-chat textarea')]
      .filter((el) => !el.closest('[role=log], .chat-list'))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.left < 0 || r.right > width + 0.5 || r.bottom > height + 0.5;
      })
      .map((el) => el.textContent);
    const wide = [...document.querySelectorAll('#agent-chat p:not(.sr-only)')].filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent);
    const body = document.querySelector('.chat-body')!;
    return { out, wide, page: document.documentElement.scrollWidth - width, body: body.scrollWidth - body.clientWidth };
  });
  expect(cut).toEqual({ out: [], wide: [], page: 0, body: 0 });
}

export const SIZES = [
  { width: 1180, height: 800 },
  { width: 375, height: 720 },
];
const SHOTS = process.env.CHAT_SHOTS;
export async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${page.viewportSize()!.width}.png` });
}
