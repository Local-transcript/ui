import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { SCREENS, WIDTHS, show } from './look-screens';

const out = process.env.LOOK_SHOTS ?? 'test-results/look-night';
mkdirSync(out, { recursive: true });
test.describe.configure({ mode: 'parallel' });

for (const size of WIDTHS) for (const screen of SCREENS) {
  test(`Night ${screen.name} at ${size.width}px`, async ({ page }) => {
    await page.setViewportSize(size);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await show(page, screen);
    expect(await page.locator('html').evaluate((el) => getComputedStyle(el).colorScheme)).toBe('dark');
    expect(await page.locator('html').evaluate((el) => getComputedStyle(el).getPropertyValue('--paper').trim())).toBe('#141518');
    const fit = await page.evaluate(() => {
      const root = document.documentElement;
      const style = root.getAttribute('style');
      const classes = ['noht', 'no-dots', 'still', 'no-caps', 'no-jump', 'rounded', 'quiet-bar', 'own-colours'];
      const width = () => document.body.scrollWidth - innerWidth;
      const night = width();
      const had = root.className;
      classes.forEach((name) => root.classList.remove(name));
      root.removeAttribute('style');
      const standard = width();
      if (style !== null) root.setAttribute('style', style);
      root.className = had;
      return { night, standard };
    });
    expect(fit.night <= fit.standard, JSON.stringify(fit)).toBe(true);
    // The picture shows Night again, not the measured standard look.
    await expect(page.locator('html')).toHaveClass(/no-dots/);
    expect(await page.evaluate(() => document.body.scrollWidth - innerWidth)).toBe(fit.night);
    if (fit.night > 0) test.info().annotations.push({ type: 'existing standard overflow', description: `${screen.name} at ${size.width}px: ${fit.night}px, unchanged by Night` });
    expect(errors).toEqual([]);
    const name = screen.name.replace(/[^a-z0-9-]/gi, '-');
    await page.screenshot({ path: join(out, `night-${name}-${size.width}.png`), fullPage: !!screen.full });
  });
}
