import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Page } from '@playwright/test';
import { expectFits, log, message, nav, panel, shot, SIZES } from './chat-page';
import { expect, test } from './fixtures';
import { installShell, LTCD, speechWav, TestCore, withSink } from './test-core';

/**
 * The agent changes the look: this app on a REAL core with looks
 * (`LTCD=<path to ltcd>`, with the core's own `fake_agent` beside it). What the
 * fake agent does is in the message: `act:<mode>`. No message leaves the
 * computer. `LT_REAL_LIVE=1` adds a look change during a recording (a
 * temporary silent output of PulseAudio/PipeWire; no microphone).
 */
test.skip(!LTCD || !existsSync(join(dirname(LTCD), 'fake_agent')), 'set LTCD=<path to ltcd>, with fake_agent beside it');
test.describe.configure({ mode: 'parallel' });

let core: TestCore;
test.beforeEach(async () => {
  core = await TestCore.start();
  const missing = await core.call('look.get').then(() => false, (err: Error) => /^Unknown method/.test(err.message));
  test.skip(missing, 'this core is older than looks');
});
test.afterEach(() => core?.remove());

const html = (page: Page) => page.locator('html');
const button = (page: Page, name: string | RegExp) => panel(page).getByRole('button', { name, exact: typeof name === 'string' });
/** The action lines of the last reply. */
const lines = (page: Page) => log(page).locator('.chat-msg').last().locator('.chat-action');
/** A line of something not done. Its words belong to the core and may change: only that it says something else than "done". */
const REFUSED = /^(?!Look (changed|saved|read)\b).*\S/;
const css = (page: Page, name: string) => html(page).evaluate((el, n) => getComputedStyle(el).getPropertyValue(n).trim(), name);
type State = { look: { base: string; corners: number; frame: number }; name?: string; id?: string };
const look = async () => (await core.call('look.get')).result as State;

async function open(page: Page, { connected = true, path = '/' } = {}): Promise<void> {
  await core.installLookAgent();
  if (connected) {
    await core.call('agent.connect', { agent: 'claude-code' });
    await core.call('agent.setSwitch', { group: 'look', on: true });
  }
  await installShell(page, core);
  await page.goto(path);
  await nav(page, 'Chat').click();
  if (connected) await expect(message(page)).toBeVisible();
}

/** Send `act:<mode>` and wait for the end of the reply. */
async function act(page: Page, mode: string): Promise<void> {
  const before = await log(page).locator('.chat-msg.is-agent').count();
  await message(page).fill(`act:${mode}`);
  await message(page).press('Enter');
  await expect(log(page).locator('.chat-msg.is-agent')).toHaveCount(before + 1);
  await expect(button(page, /Stop$/)).toHaveCount(0, { timeout: 15_000 });
  await expect(button(page, 'Send')).toBeVisible();
}

test('what another window does with the agent arrives here: connect, No, off, on', async ({ page }) => {
  await open(page, { connected: false });
  const set = (on: boolean) => core.call('agent.setSwitch', { group: 'look', on });
  await expect(button(page, /^Connect/)).toBeVisible();
  await core.call('agent.connect', { agent: 'claude-code' });
  await expect(message(page)).toBeVisible();
  const ask = panel(page).getByRole('group', { name: 'Allow look changes' });
  await expect(ask).toBeVisible();
  await set(false);
  await expect(ask).toHaveCount(0);

  await page.goto('/#/settings/chat');
  const own = page.getByRole('checkbox', { name: 'Let Claude Code change the look' });
  await expect(own).not.toBeChecked();
  await set(true);
  await expect(own).toBeChecked();
  await set(false);
  await expect(own).not.toBeChecked();

  // Also what was done while this window had no connection for events.
  await core.stop();
  await set(true);
  await expect(own).toBeChecked();
});

for (const size of SIZES) test.describe(`${size.width} px`, () => {
  test.use({ viewport: size });

  test('Connect, changes, Undo', async ({ page }) => {
    await open(page, { connected: false });
    await expect(panel(page)).toContainText('The current look and names of saved looks are sent along.');
    await expectFits(page);
    await shot(page, 'look-1-connect');
    await button(page, /^Connect/).click();
    await expect(message(page)).toBeVisible();
    await expect(panel(page).getByRole('group', { name: 'Allow look changes' })).toHaveCount(0);
    expect((await core.call('agent.status')).result).toMatchObject({ connected: 'claude-code', switches: { look: true } });

    await act(page, 'good');
    await expect(lines(page)).toHaveText(['Look changed: colours, cornersUndo']);
    await expect.poll(() => css(page, '--corner')).toBe('14px');
    await expect.poll(() => css(page, '--hot')).toBe('#9fd3ff');
    await expectFits(page);
    await shot(page, 'look-2-good');
    await button(page, 'Undo').click();
    await expect(lines(page)).toHaveText(['Look changed: colours, corners. Undone.']);
    await expect(html(page)).not.toHaveClass(/rounded/);
    expect(await css(page, '--hot')).toBe('#ff4e7e');
    expect((await look()).look.corners).toBe(0);

    await act(page, 'dark');
    await expect(html(page)).toHaveCSS('color-scheme', 'dark');
    await expect(lines(page)).toHaveText(['Look changed: dark, colours, corners, frames and 4 moreUndo']);
    expect(await look()).toMatchObject({ id: 'night' });
    await expectFits(page);
    await shot(page, 'look-3-dark');
    await button(page, 'Undo').click();
    await expect(html(page)).toHaveCSS('color-scheme', 'light');

    await act(page, 'two');
    await expect(lines(page)).toHaveText(['Look changed: corners', 'Look changed: framesUndo']);
    await expect.poll(() => css(page, '--corner')).toBe('6px');
    const { frame } = (await look()).look;
    await button(page, 'Undo').click();
    // The later one is taken back alone; then the earlier one can be.
    await expect(lines(page)).toHaveText(['Look changed: cornersUndo', 'Look changed: frames. Undone.']);
    expect((await look()).look).toMatchObject({ corners: 6, frame: 2 });
    expect(frame).not.toBe(2);
    await button(page, 'Undo').click();
    await expect(lines(page)).toHaveText(['Look changed: corners. Undone.', 'Look changed: frames. Undone.']);
    await expect(html(page)).not.toHaveClass(/rounded/);

    // The lines and what was undone are still there after a restart of the app.
    await page.reload();
    await nav(page, 'Chat').click();
    await expect(log(page).locator('.chat-action')).toHaveCount(4);
    await expect(button(page, 'Undo')).toHaveCount(0);
    await expectFits(page);
  });

  test('refusals, limits, wrong calls', async ({ page }) => {
    test.setTimeout(90_000);
    await open(page);
    const SAID = /\S/; // the reason of a stopped reply, in the core's words
    const cases: [mode: string, lines: (string | RegExp)[], end: RegExp | null, corners?: number][] = [
      ['bad-value', [REFUSED], null],
      ['unreadable', [REFUSED], null],
      ['taken', [REFUSED], null],
      ['save', ['Look saved as "Company".'], null],
      ['save', [REFUSED], null],
      ['three-refusals', [REFUSED, REFUSED, REFUSED], SAID],
      ['limit-saves', [/^Look saved as "/], SAID],
      ['limit-actions', [], SAID],
      ['unknown-tool', [], SAID],
      ['unknown-field', [], SAID],
      ['wrong-type', [], SAID],
      ['company', [REFUSED], null],
      ['after-end', [], null],
      ['limit-changes', [...Array<string>(4).fill('Look changed: corners'), 'Look changed: cornersUndo'], SAID, 5],
      ['fail-after', ['Look changed: cornersUndo'], SAID, 8],
    ];
    for (const [mode, text, end, corners = 0] of cases) await test.step(mode, async () => {
      await act(page, mode);
      await expect(lines(page)).toHaveText(text);
      const last = log(page).locator('.chat-msg').last();
      if (end) await expect(last.locator('.error')).toContainText(end);
      else await expect(last.locator('.error')).toHaveCount(0);
      await expect.poll(() => css(page, '--corner')).toBe(`${corners}px`);
      expect((await look()).look.corners).toBe(corners);
      await expectFits(page);
      if (['unreadable', 'limit-changes', 'company', 'unknown-tool'].includes(mode)) await shot(page, `look-4-${mode}`);
    });
    // A change that a stopped reply left can be taken back.
    await button(page, 'Undo').last().click();
    await expect(lines(page)).toHaveText(['Look changed: corners. Undone.']);
    await expect.poll(() => css(page, '--corner')).toBe('5px');
  });

  test('a look file that cannot be read for a moment: the look stays on screen', async ({ page }) => {
    await core.call('look.use', { id: 'night' });
    await open(page, { connected: false });
    await expect(html(page)).toHaveCSS('color-scheme', 'dark');
    const file = join(core.root, 'data', 'look.json');
    await chmod(file, 0);
    try {
      const answer = (await core.call('look.get')).result as State & { unread?: true };
      test.skip(!answer.unread, 'this core does not say that a look is unread');
      expect(answer.look.base).toBe('light');
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await page.waitForTimeout(500);
      await expect(html(page)).toHaveCSS('color-scheme', 'dark');
      await page.reload();
      await expect(nav(page, 'Chat')).toBeVisible();
      await page.waitForTimeout(500);
      await expect(html(page)).toHaveCSS('color-scheme', 'dark');
    } finally { await chmod(file, 0o600); }
    // Readable again: looks work as before.
    await core.call('look.use', { id: 'standard' });
    await expect(html(page)).toHaveCSS('color-scheme', 'light', { timeout: 15_000 });
  });

  test('switched off, and asked once', async ({ page }) => {
    await open(page);
    await core.call('agent.setSwitch', { group: 'look', on: false });
    await act(page, 'good');
    // One line or one for each try: that is up to the core.
    await expect(lines(page).first()).toBeVisible();
    for (const line of await lines(page).all()) await expect(line).toHaveText(REFUSED);
    expect((await look()).look.corners).toBe(0);
    await expect(panel(page).getByRole('group', { name: 'Allow look changes' })).toHaveCount(0);
    await expectFits(page);
    await shot(page, 'look-5-off');
  });

  test('the switch in Settings: off, a new Connect leaves it off, on again', async ({ page }) => {
    await open(page, { path: '/#/settings/chat' });
    const back = async () => { if (size.width < 981) await panel(page).getByRole('button', { name: 'Close' }).click(); };
    const chat = async () => { if (size.width < 981) await nav(page, 'Chat').click(); };
    await act(page, 'dark');
    const kept = (await look()).look;
    await back();
    const box = page.getByRole('checkbox', { name: 'Let Claude Code change the look' });
    await expect(box).toBeChecked();
    await box.click();
    await expect(box).not.toBeChecked();
    expect((await look()).look).toEqual(kept);
    await chat();
    await button(page, 'Disconnect').click();
    await expect(panel(page).getByText('Look changes are switched off.')).toBeVisible();
    await button(page, /^Connect/).click();
    await expect(message(page)).toBeVisible();
    await act(page, 'good');
    await expect(lines(page).last()).toHaveText(REFUSED);
    expect((await look()).look).toEqual(kept);
    await back();
    await expect(box).not.toBeChecked();
    await box.click();
    await expect(box).toBeChecked();
    await chat();
    await act(page, 'good');
    await expect(lines(page).last()).toContainText('Look changed');
    expect((await look()).look).not.toEqual(kept);
  });

  test('connected before looks existed: "Allow look changes" once', async ({ page }) => {
    await core.installLookAgent();
    await core.call('agent.connect', { agent: 'claude-code' });
    await installShell(page, core);
    await page.goto('/');
    await nav(page, 'Chat').click();
    await expect(message(page)).toBeVisible();
    const ask = panel(page).getByRole('group', { name: 'Allow look changes' });
    await expect(ask).toBeVisible();
    // The answer is in sight without scrolling.
    await expect(button(page, 'Allow look changes')).toBeInViewport({ ratio: 1 });
    await expectFits(page);
    await shot(page, 'look-6-allow');
    // In a chat, with a low window: a line asks, its button opens the text; writing and "Send" stay in the window.
    await message(page).fill('hello');
    await message(page).press('Enter');
    await expect(log(page)).toContainText('in pieces.');
    await expect(button(page, /Stop$/)).toHaveCount(0);
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: size.width, height: 480 });
    await expectFits(page);
    await expect(ask).toHaveCount(0);
    await button(page, 'Read more').click();
    await expect(ask).toBeFocused();
    await expectFits(page);
    await button(page, 'Allow look changes').scrollIntoViewIfNeeded();
    await expect(button(page, 'Allow look changes')).toBeInViewport({ ratio: 0.95 });
    if (process.env.CHAT_SHOTS) await page.screenshot({ path: `${process.env.CHAT_SHOTS}/look-6-low-${size.width}.png` });
    await page.setViewportSize(size);
    await button(page, 'Allow look changes').click();
    await expect(ask).toHaveCount(0);
    await act(page, 'dark');
    await expect(html(page)).toHaveCSS('color-scheme', 'dark');
    await page.reload();
    await nav(page, 'Chat').click();
    await expect(message(page)).toBeVisible();
    await expect(ask).toHaveCount(0);
  });

  test('saved looks, "Your last look", Ctrl+Shift+L', async ({ page }) => {
    await open(page);
    await act(page, 'good');
    await expect.poll(() => css(page, '--corner')).toBe('14px');
    await page.keyboard.press('Escape');
    await page.goto('/#/settings/appearance');
    const looks = page.getByRole('region', { name: 'Look', exact: true });
    const row = (name: string) => looks.getByRole('listitem').filter({ hasText: name });
    const said = looks.getByRole('status');

    // Save.
    await looks.getByRole('button', { name: 'Save this look' }).click();
    await looks.getByLabel('Look name').fill('Company');
    await looks.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(said).toHaveText('Look saved as “Company”.');
    await expect(row('“Company”')).toContainText('In use');
    // A ready-made name is refused, with the core's reason beside the field.
    await looks.getByRole('button', { name: 'Save this look' }).click();
    await looks.getByLabel('Look name').fill('Night');
    await looks.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(looks.getByRole('alert')).toHaveText(/\S/);
    await expect(looks.getByLabel('Look name')).toHaveAttribute('aria-invalid', 'true');
    await looks.getByRole('button', { name: 'Cancel' }).click();

    // Use.
    await looks.getByRole('button', { name: /^Night/ }).click();
    await expect(html(page)).toHaveCSS('color-scheme', 'dark');
    await looks.getByRole('button', { name: /“Company”/ }).click();
    await expect(html(page)).toHaveCSS('color-scheme', 'light');
    expect(await css(page, '--corner')).toBe('14px');

    // Rename, delete.
    await row('“Company”').getByRole('button', { name: 'Rename' }).click();
    await looks.getByLabel('New look name').fill('Office');
    await looks.getByRole('button', { name: 'Save name' }).click();
    await expect(said).toHaveText('Look renamed to “Office”.');
    await expect(row('“Company”')).toHaveCount(0);
    await row('“Office”').getByRole('button', { name: 'Delete' }).click();
    await row('“Office”').getByRole('button', { name: 'Delete' }).click();
    await expect(said).toHaveText('Look “Office” deleted.');
    await expect(row('“Office”')).toHaveCount(0);
    expect(await css(page, '--corner')).toBe('14px'); // the look itself stays

    // "Your last look": the one chosen by hand, saved nowhere now, once the agent has changed it.
    await expect(row('Your last look')).toHaveCount(0);
    await nav(page, 'Chat').click();
    await act(page, 'dark');
    await expect(html(page)).toHaveCSS('color-scheme', 'dark');
    await page.keyboard.press('Escape');
    await expect(row('Your last look')).toBeVisible();
    await expect(row('Your last look').getByRole('button')).toHaveCount(1); // only "use"
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    if (process.env.CHAT_SHOTS) await page.screenshot({ path: `${process.env.CHAT_SHOTS}/look-7-saved-${size.width}.png`, fullPage: true });
    await row('Your last look').getByRole('button').click();
    await expect.poll(() => css(page, '--corner')).toBe('14px');
    await expect(html(page)).toHaveCSS('color-scheme', 'light');
    await expect(row('Your last look')).toHaveCount(0);

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Control+Shift+L');
    await expect(html(page)).not.toHaveClass(/rounded/);
    await expect(row('Standard look')).toContainText('In use');
    expect(await look()).toMatchObject({ id: 'standard', look: { corners: 0 } });
  });
});

test('the older controls change only what is touched; a restart of the core and of the app keeps the look', async ({ page }) => {
  await open(page, { path: '/#/settings/appearance' });
  await act(page, 'dark');
  await expect(html(page)).toHaveCSS('color-scheme', 'dark');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: 'Presets' })).toHaveCount(0);
  const before = (await look()).look as unknown as { colors: Record<string, string> };
  await page.getByRole('button', { name: 'Theme', exact: true }).click();
  await page.getByRole('dialog', { name: 'Theme colours' }).getByRole('button', { name: 'Blue' }).click();
  await expect.poll(() => css(page, '--hot')).toBe('#2f6bff');
  expect((await look()).look).toEqual({ ...before, colors: { ...before.colors, accent: '#2f6bff', onAccent: '#000000' } });

  // The core ends; the next one starts with the next call, and changes are live again.
  await core.stop();
  await core.call('look.use', { id: 'meadow' });
  await expect.poll(() => css(page, '--pink'), { timeout: 5_000 }).toBe('#c9f27c');
  await core.call('look.use', { id: 'night' });
  await expect(html(page)).toHaveCSS('color-scheme', 'dark');
});

test('from the action to the screen in under a second', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const w = window as unknown as { drawn: number[] };
    w.drawn = [];
    new MutationObserver(() => requestAnimationFrame(() => w.drawn.push(Date.now()))).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  });
  const times: number[] = [];
  for (let i = 0; i < 6; i++) {
    await core.call('look.use', { id: 'standard' });
    await expect(html(page)).toHaveCSS('color-scheme', 'light');
    await page.evaluate(() => { (window as unknown as { drawn: number[] }).drawn.length = 0; });
    await act(page, 'dark');
    await expect(html(page)).toHaveCSS('color-scheme', 'dark');
    const chat = ((await core.call('agent.chats')).result as { id: string }[])[0]!;
    const { messages } = (await core.call('agent.chat', { chatId: chat.id })).result as { messages: { actions?: { at: number }[] }[] };
    const drawn = await page.evaluate(() => (window as unknown as { drawn: number[] }).drawn);
    times.push(drawn[0]! - messages.at(-1)!.actions![0]!.at);
  }
  test.info().annotations.push({ type: 'action to screen, ms', description: times.join(', ') });
  console.log('action to screen, ms:', times.join(', '));
  expect(Math.max(...times)).toBeLessThan(1_000);
});

for (const changes of [true, false]) test(`recording ${changes ? 'while the look changes' : 'alone'}: no gap`, async ({ page }) => {
  test.skip(process.env.LT_REAL_LIVE !== '1', 'set LT_REAL_LIVE=1 (needs PulseAudio/PipeWire: a temporary null sink is the "system sound")');
  test.setTimeout(90_000);
  page.on('dialog', (d) => void d.accept());
  await withSink(async (sink) => {
    const speech = join(core.root, 'speech.wav');
    await writeFile(speech, speechWav());
    for (const [key, value] of [['last-recording-mode', 'device'], ['audio-system-output', sink]]) await core.call('settings.set', { key, value });
    await open(page, { path: '/#/new' });
    await nav(page, 'Chat').click();
    await page.locator('#meeting-title').fill('With looks');
    await page.getByRole('button', { name: '● Start Recording' }).click();
    const recording = page.getByRole('region', { name: 'Recording in progress' });
    await expect(recording).toBeVisible();
    await nav(page, 'Chat').click();
    // A steady tone over all the changes: any gap would be silence in it.
    const tone = join(core.root, 'tone.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=14:sample_rate=48000', tone]);
    const playing = page.waitForTimeout(0).then(() => new Promise<void>((done, fail) => {
      void import('node:child_process').then(({ execFile }) => execFile('paplay', [`--device=${sink}`, tone], (err) => (err ? fail(err) : done())));
    }));
    await page.waitForTimeout(1_000);
    if (changes) for (const mode of ['dark', 'good', 'two', 'limit-changes']) {
      await act(page, mode);
      await expect(recording).toBeAttached();
    }
    if (changes) await expect.poll(() => css(page, '--corner')).toBe('5px');
    await shot(page, 'look-8-recording');
    await playing;
    await page.waitForTimeout(2_500); // the silent output hands its sound on up to 2 s later
    await page.getByRole('button', { name: '■ Stop & save' }).click();
    await page.getByRole('button', { name: 'Yes, stop & save' }).click();
    await expect(page).toHaveURL(/#\/meeting\//);

    const id = decodeURIComponent(page.url().split('#/meeting/')[1]!.split('/')[0]!);
    const meeting = (await core.call('db.get', { store: 'meetings', key: id })).result as { durationMs: number };
    const folder = (await readdir(join(core.root, 'folders'))).find((f) => f.startsWith('With-looks-'))!;
    const file = join(core.root, 'folders', folder, 'audio.ogg');
    const audio = await readFile(file);
    const seconds = Number(audio.readBigInt64LE(audio.lastIndexOf('OggS') + 6)) / 48_000;
    expect(Math.abs(seconds - meeting.durationMs / 1000)).toBeLessThan(0.5);
    // Loud 20 ms pieces from the first to the last: one unbroken tone of its full length.
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { maxBuffer: 1e8 });
    const loud: number[] = [];
    for (let at = 0; at + 320 <= pcm.length; at += 320) {
      let sum = 0;
      for (let i = 0; i < 320; i += 2) sum += pcm.readInt16LE(at + i) ** 2;
      if (Math.sqrt(sum / 160) > 300) loud.push(at / 320);
    }
    const length = (loud.at(-1)! - loud[0]! + 1) * 0.02;
    console.log('recording s:', seconds, 'meeting ms:', meeting.durationMs, 'tone from s:', loud[0]! * 0.02, 'to s:', loud.at(-1)! * 0.02, 'tone s:', length, 'quiet pieces inside:', Math.round(length / 0.02) - loud.length);
    expect(Math.abs(length - 14)).toBeLessThan(0.15);
    expect(Math.round(length / 0.02) - loud.length).toBe(0);
  });
});
