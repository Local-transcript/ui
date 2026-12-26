import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import { expectFits, log, message, nav, panel, say, shot, SIZES } from './chat-page';
import { FakeCore, NOTICE, OTHER_ACCOUNT, REFUSAL_URL, REFUSALS, type Refusal } from './fake-core';

/** Chat with the user's own agent, against a simulated core (no agent, no account, no network). */
let core: FakeCore;
test.beforeEach(() => {
  core = new FakeCore();
});

/** The desktop shell's bridge. The same panel on a real core: real-core-chat.spec.ts. */
async function installShell(page: Page): Promise<void> {
  await page.exposeFunction('__core', (method: string, params: Record<string, unknown>) =>
    core.call(method, params).then((result) => ({ result }), (error: unknown) => ({ error: String(error) })));
  await page.addInitScript(() => {
    const w = window as unknown as {
      __core: (m: string, p: unknown) => Promise<{ result?: unknown; error?: string }>;
      __opened: string[];
      __TAURI_INTERNALS__: unknown;
    };
    w.__opened = [];
    w.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args?: { method: string; params?: unknown; url?: string }) => {
        if (cmd === 'native_open_url') w.__opened.push(args!.url!);
        if (cmd === 'core_call_raw') return new ArrayBuffer(0);
        if (cmd !== 'core_call') return null;
        const r = await w.__core(args!.method, args!.params ?? {});
        if (r.error !== undefined) throw r.error;
        return r.result;
      },
    };
  });
}

const opened = (page: Page) => page.evaluate(() => (window as unknown as { __opened: string[] }).__opened);

async function openChat(page: Page, path = '/'): Promise<void> {
  await installShell(page);
  await page.goto(path);
  await nav(page, 'Chat').click();
}

test('nothing about the agent is called before Chat is opened', async ({ page }) => {
  await installShell(page);
  await page.goto('/');
  for (const name of ['Library', 'Settings', 'Home']) await nav(page, name).click();
  await page.waitForTimeout(800);
  expect(core.all).toContain('core.hello'); // the bridge works
  expect(core.calls).toEqual([]);
  await nav(page, 'Chat').click();
  await expect(panel(page).getByRole('button', { name: 'Connect Claude Code' })).toBeVisible();
  expect(core.calls.map((c) => c.method)).toEqual(['agent.status']);
});

test('asking for the reply stops when the panel is closed and when the reply ends', async ({ page }) => {
  core.connected = true;
  await openChat(page);
  await say(page, 'Hello');
  await expect.poll(() => core.count('agent.chat')).toBeGreaterThan(3);
  const quiet = async () => {
    await page.waitForTimeout(400); // one that was on its way
    const calls = core.calls.length;
    await page.waitForTimeout(1_200);
    expect(core.calls.length).toBe(calls);
  };
  await nav(page, 'Chat').click();
  await expect(panel(page)).toHaveCount(0);
  await quiet();
  core.write('Finished text');
  await nav(page, 'Chat').click();
  await expect(log(page).getByText('Finished text')).toBeVisible();
  core.end();
  await expect(panel(page).getByText('is writing…')).toHaveCount(0);
  await quiet();
});

test('in a browser, and in a shell without a core, it says what is missing', async ({ page }) => {
  await page.goto('/');
  await nav(page, 'Chat').click();
  await expect(panel(page)).toContainText('Chat needs the desktop app.');
  await page.addInitScript(() => {
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      invoke: async (cmd: string) => {
        if (cmd === 'core_call') throw 'unknown command core_call';
        return null;
      },
    };
  });
  await page.reload();
  await nav(page, 'Chat').click();
  await expect(panel(page)).toContainText('it did not start');
});

for (const size of SIZES) {
  test.describe(`${size.width} px`, () => {
    test.use({ viewport: size });

    test('from no agent to a finished, a stopped and a failed reply', async ({ page }) => {
      core.agent = 'not-found';
      core.delay.set('agent.status', 600);
      await openChat(page);
      await expect(panel(page)).toContainText('Looking for your agent…');
      await shot(page, '01-loading');
      await expect(panel(page)).toContainText('Claude Code was not found on this computer.');
      core.delay.clear();
      await expectFits(page);
      await shot(page, '02-missing');
      await panel(page).getByRole('button', { name: 'How to install' }).click();
      expect(await opened(page)).toEqual(['https://code.claude.com/docs/en/setup']);

      core.agent = 'too-old';
      await panel(page).getByRole('button', { name: 'Check again' }).click();
      await expect(panel(page)).toContainText('cannot be restricted to chat only');
      await shot(page, '03-too-old');

      core.agent = 'ok';
      await panel(page).getByRole('button', { name: 'Check again' }).click();
      await expect(panel(page).getByRole('button', { name: 'Connect Claude Code' })).toBeFocused();
      await expect(panel(page)).toContainText(NOTICE);
      await expectFits(page);
      // The notice and the button below it are both in view, without scrolling.
      await expect(panel(page).getByText(NOTICE)).toBeInViewport({ ratio: 1 });
      await expect(panel(page).getByRole('button', { name: 'Connect Claude Code' })).toBeInViewport({ ratio: 1 });
      await shot(page, '04-found');
      expect(core.count('agent.connect')).toBe(0);

      await panel(page).getByRole('button', { name: 'Connect Claude Code' }).click();
      await expect(message(page)).toBeFocused();
      await expect(log(page)).toContainText(NOTICE);
      await expectFits(page);
      await shot(page, '05-empty');

      await say(page, 'Hello');
      core.write('A first line\nwith <b>no HTML</b> and a long word ' + 'x'.repeat(90));
      await expect(log(page)).toContainText('with <b>no HTML</b>');
      await expect(panel(page).getByRole('button', { name: 'Send' })).toBeDisabled();
      await expectFits(page);
      await shot(page, '06-streaming');
      core.end();
      await expect(panel(page).getByRole('status').filter({ hasText: 'Claude Code: A first line' })).toHaveCount(1);

      await say(page, 'Tell me more');
      core.write('Half of the');
      await expect(log(page)).toContainText('Half of the');
      await panel(page).getByRole('button', { name: 'Stop' }).click();
      await expect(log(page)).toContainText('[!] Stopped.');
      await expect(log(page)).toContainText('Half of the');
      await expect(message(page)).toBeFocused();
      await shot(page, '07-stopped');

      await say(page, 'Once more');
      core.end('failed', 'Your Claude plan has no messages left until 18:00.');
      await expect(log(page)).toContainText('[!] Failed. Your Claude plan has no messages left until 18:00.');
      await expectFits(page);
      await shot(page, '08-failed');
    });

    test('one reply at a time: a refused message stays in the field', async ({ page }) => {
      core.connected = true;
      await openChat(page);
      await expect(message(page)).toBeVisible();
      await message(page).fill('Me too');
      // After start the window reads the state once more. Let it finish: this is about a reply it does not know of yet.
      await expect(async () => {
        const calls = core.calls.length;
        await page.waitForTimeout(600);
        expect(core.calls.length).toBe(calls);
      }).toPass();
      await core.call('agent.send', { text: 'Asked in another window' });
      await message(page).press('Enter');
      await expect(panel(page).getByRole('alert')).toContainText('busy with another reply');
      await expect(message(page)).toHaveValue('Me too');
      await expect(panel(page)).toContainText('is writing in another chat');
      await expectFits(page);
      await shot(page, '09-busy');
      await panel(page).getByRole('button', { name: 'Open it' }).click();
      await expect(log(page)).toContainText('Asked in another window');
      core.end();
      await expect(panel(page).getByRole('alert')).toHaveCount(0);
      await expect(panel(page).getByRole('button', { name: 'Send' })).toBeEnabled();
    });

    test('chat list: open another chat, start a new one, delete only after a question', async ({ page }) => {
      core.connected = true;
      core.deleteNote = 'Claude Code may keep its own copy of this chat.';
      core.addChat('A plan for the trip', 'Plan a trip', 'Start with the train.');
      core.addChat('A rather long title about the names of all the things in the garden', 'Names?', 'Rose.');
      await openChat(page);
      await expect(log(page)).toContainText('Rose.');
      await panel(page).getByRole('button', { name: 'Chats (2)' }).click();
      await expectFits(page);
      await shot(page, '10-list');
      await panel(page).getByRole('button', { name: /^A plan for the trip/ }).click();
      await expect(log(page)).toContainText('Start with the train.');
      await expect(message(page)).toBeFocused();

      await panel(page).getByRole('button', { name: 'New chat' }).click();
      await expect(log(page)).not.toContainText('Start with the train.');
      await say(page, 'Something new');
      core.end();
      await panel(page).getByRole('button', { name: 'Chats (3)' }).click();
      await panel(page).getByRole('button', { name: 'Delete A plan for the trip' }).click();
      await expect(panel(page).getByRole('group', { name: 'Delete this chat for good?' })).toBeVisible();
      await expectFits(page);
      await shot(page, '11-delete');
      // Escape answers the question; the panel stays open.
      await page.keyboard.press('Escape');
      await expect(panel(page).getByRole('button', { name: 'Delete A plan for the trip' })).toBeFocused();
      expect(core.count('agent.delete')).toBe(0);
      await panel(page).getByRole('button', { name: 'Delete A plan for the trip' }).click();
      await panel(page).getByRole('button', { name: 'Delete chat' }).click();
      await expect(panel(page)).toContainText('may keep its own copy');
      await expect(panel(page).getByRole('button', { name: 'Chats (2)' })).toBeVisible();
      expect(core.chats.map((c) => c.title)).not.toContain('A plan for the trip');
    });

    test('a core that is too old: restart when idle, never while it works', async ({ page }) => {
      core.old = true;
      core.busy = true;
      await openChat(page);
      const restart = panel(page).getByRole('button', { name: 'Restart background part' });
      await expect(restart).toBeVisible();
      await expectFits(page);
      await shot(page, '12-old-core');
      await restart.click();
      await expect(panel(page)).toContainText('It is busy now.');
      await shot(page, '13-old-core-busy');
      expect(core.calls.filter((c) => c.method === 'core.shutdown').map((c) => c.params)).toEqual([{ whenIdle: true }]);
      core.busy = false;
      await restart.click();
      await expect(panel(page).getByRole('button', { name: 'Connect Claude Code' })).toBeVisible();
    });

    // Since 0.4.0 the app writes no summary (notes took its place); the
    // transcription and recording cases keep the busy rule covered.
    test.skip('a core that is too old is not restarted while a summary is written', async ({ page }) => {
      core.old = true;
      await core.call('db.put', { store: 'meetings', value: { id: 'm1', title: 'Weekly', createdAt: 1, updatedAt: 1, durationMs: 1000, transcriptionStatus: 'completed' } });
      core.settings['llm-config'] = { preset: 'ollama', baseUrl: 'http://localhost:11434/v1', completionsPath: '/chat/completions', apiKey: '', model: 'llama3.1' };
      core.delay.set('summary.run', 3_000);
      await openChat(page, '/#/wrapup/m1/summary'); // starts the summary by itself
      await expect.poll(() => core.all).toContain('summary.run');
      const restart = panel(page).getByRole('button', { name: 'Restart background part' });
      await restart.click();
      await expect(panel(page)).toContainText('It is busy now. Wait until the recording, transcription, summary or download is finished');
      await expectFits(page);
      await shot(page, '15-busy-summary');
      expect(core.count('core.shutdown')).toBe(0);
      await page.waitForTimeout(3_000);
      await restart.click();
      await expect(panel(page).getByRole('button', { name: 'Connect Claude Code' })).toBeVisible();
      expect(core.all.filter((m) => m === 'summary.run')).toHaveLength(1);
    });

    for (const problem of Object.keys(REFUSALS) as Refusal[]) {
      const text = REFUSALS[problem].help;
      test(`${problem}: one clear refusal, before connecting and while connected`, async ({ page }) => {
        const p = panel(page);
        const button = (name: string | RegExp) => p.getByRole('button', { name });
        const refusedOnce = async () => {
          await expect(p.getByText(text)).toHaveCount(1);
          await expect(p.getByText(text)).toBeInViewport({ ratio: 1 });
          await expect(button('Check again')).toHaveCount(1);
          await expect(button(/^(Connect|Send|New chat|How to install)/)).toHaveCount(0);
          await expectFits(page);
        };
        // Before connecting, without a chat and with one.
        core.agent = problem;
        await openChat(page);
        await refusedOnce();
        await expect(button('Check again')).toBeFocused();
        await shot(page, `${problem}-before`);
        await button('More about this').click();
        expect(await opened(page)).toEqual([REFUSAL_URL]);
        core.addChat('Trip', 'Plan a trip', 'Start with the train.');
        await button('Check again').click();
        await expect(log(page)).toContainText('Start with the train.');
        await expect(button('Disconnect')).toHaveCount(0);
        await refusedOnce();
        await shot(page, `${problem}-before-with-chat`);
        await button('Chats (1)').click();
        await button('Delete Trip').click();
        await button('Delete chat').click();
        await expect(button('Check again')).toBeVisible();
        expect(core.chats).toEqual([]);
        expect(core.count('agent.connect')).toBe(0);

        core.agent = 'ok';
        await button('Check again').click();
        await button('Connect Claude Code').click();
        await say(page, 'First');
        core.write('Answer one.');
        core.end();
        await expect(log(page)).toContainText('Answer one.');

        // While connected.
        core.agent = problem;
        await message(page).fill('Not sent yet');
        await message(page).press('Enter');
        await refusedOnce();
        await expect(message(page)).toHaveValue('Not sent yet');
        await message(page).press('Enter');
        expect(core.count('agent.send')).toBe(2);
        expect(core.chats[0]!.messages).toHaveLength(2);
        await expect(log(page)).toContainText('Answer one.');
        await shot(page, `${problem}-connected`);
        core.agent = 'ok';
        await button('Check again').click();
        await button('Send').click();
        await expect(log(page).getByText('Not sent yet')).toBeVisible();
      });
    }

    test('a chat of another Claude account: nothing is sent, it can be read, and a new chat works', async ({ page }) => {
      core.connected = true;
      const old = core.addChat('Trip', 'Plan a trip', 'Start with the train.');
      core.otherAccount.add(old.id);
      await openChat(page);
      await message(page).fill('And the way back?');
      await message(page).press('Enter');
      await expect(panel(page).getByRole('alert')).toHaveCount(1);
      await expect(panel(page).getByRole('alert')).toContainText(OTHER_ACCOUNT);
      await expect(panel(page).getByText(OTHER_ACCOUNT)).toBeInViewport({ ratio: 1 });
      await expect(message(page)).toHaveValue('And the way back?');
      await expect(log(page)).toContainText('Start with the train.');
      await expect(panel(page).getByText('is writing')).toHaveCount(0);
      expect(old.messages).toHaveLength(2);
      await expectFits(page);
      await shot(page, 'other-account');
      await panel(page).getByRole('button', { name: 'New chat' }).click();
      await expect(panel(page).getByRole('alert')).toHaveCount(0);
      await expect(message(page)).toHaveValue('And the way back?');
      await panel(page).getByRole('button', { name: 'Send' }).click();
      await expect(log(page)).toContainText('And the way back?');
      core.write('Take the night train.');
      core.end();
      await expect(log(page)).toContainText('Take the night train.');
      expect(core.chats).toHaveLength(2);
      expect(old.messages).toHaveLength(2);
    });

    for (const agent of ['not-found', 'too-old'] as const) {
      test(`an agent that is ${agent} on sending: the reason appears once`, async ({ page }) => {
        core.connected = true;
        await openChat(page);
        await expect(message(page)).toBeVisible();
        core.agent = agent;
        await message(page).fill('Hello');
        await message(page).press('Enter');
        await expect(panel(page).getByText(core.help()!)).toHaveCount(1);
        await expect(panel(page).getByRole('button', { name: 'Check again' })).toHaveCount(1);
        await expect(message(page)).toHaveValue('Hello');
        await expectFits(page);
      });
    }

    test('a core that ends during a reply: the error without "is writing" and Stop', async ({ page }) => {
      core.connected = true;
      await openChat(page);
      await say(page, 'Hello');
      core.write('Half of');
      await expect(log(page)).toContainText('Half of');
      core.gone = true;
      await expect(panel(page).getByRole('alert')).toContainText('The connection to the core is closed.');
      await expect(panel(page).getByText('is writing')).toHaveCount(0);
      await expect(panel(page).getByRole('button', { name: 'Stop' })).toHaveCount(0);
      await expect(log(page)).toContainText('Half of');
      await expectFits(page);
      await shot(page, 'core-gone');
      // The shell tries to start it again, in vain.
      core.goneText = 'local-transcript-core did not start within 5 s (/run/user/1000/local-transcript/core.sock).';
      await panel(page).getByRole('button', { name: 'Check again' }).click();
      await expect(panel(page).getByRole('alert')).toContainText('did not start within 5 s');
      await expect(panel(page).getByText('is writing')).toHaveCount(0);
      await expect(panel(page).getByRole('button', { name: 'Stop' })).toHaveCount(0);
      await expectFits(page);
      await shot(page, 'core-not-started');
      core.end('stopped');
      core.gone = false;
      await panel(page).getByRole('button', { name: 'Check again' }).click();
      await expect(log(page)).toContainText('[!] Stopped.');
      await expect(panel(page).getByRole('alert')).toHaveCount(0);
    });

    test('Disconnect, idle and during a reply, by mouse and by keyboard', async ({ page }) => {
      core.connected = true;
      const button = panel(page).getByRole('button', { name: 'Disconnect' });
      const connect = panel(page).getByRole('button', { name: 'Connect Claude Code' });
      await openChat(page);
      await say(page, 'Hello');
      core.write('All of it.');
      core.end();
      await expect(panel(page).getByRole('button', { name: 'Stop' })).toHaveCount(0);
      await expectFits(page);
      await shot(page, 'disconnect-idle');
      await button.click();
      await expect(connect).toBeFocused();
      await expect(button).toHaveCount(0);
      await expectFits(page);
      await shot(page, 'disconnected');
      await connect.click();
      await expect(log(page)).toContainText('All of it.');

      await say(page, 'And more?');
      core.write('Half of');
      await expect(log(page)).toContainText('Half of');
      await expectFits(page);
      await shot(page, 'disconnect-writing');
      await panel(page).getByRole('button', { name: 'Close chat' }).focus();
      await page.keyboard.press('Shift+Tab');
      await expect(button).toBeFocused();
      await shot(page, 'disconnect-focus');
      await page.keyboard.press('Enter');
      await expect(connect).toBeFocused();
      expect(core.running()).toBeUndefined();
      await page.keyboard.press('Enter');
      await expect(log(page)).toContainText('Half of');
      await expect(log(page)).toContainText('[!] Stopped.');
      await expect(panel(page).getByRole('button', { name: 'Chats (1)' })).toBeVisible();
    });

    test('all screens are reached from the navigation, with nothing cut off', async ({ page }) => {
      core.connected = true;
      await openChat(page);
      for (const name of ['Home', 'Library', 'Settings', 'Chat']) {
        const box = (await nav(page, name).boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(size.width);
      }
      if (size.width > 980) {
        // Beside the screen, and Record is still there, also with a long model name.
        await page.locator('.model-chip').evaluate((el) => (el.textContent = 'Large v3 turbo (quantised) · ready'));
        const record = (await page.getByRole('navigation', { name: 'Main' }).getByTitle('Start recording').boundingBox())!;
        expect(record.x + record.width).toBeLessThanOrEqual(size.width);
        await nav(page, 'Settings').click();
        await expect(panel(page)).toBeVisible();
        await expect(page.getByRole('main')).toBeVisible();
        await shot(page, '14-beside-settings');
      } else {
        // In place of the screen: going to a screen, also the one behind it, closes it.
        await expect(page.locator('.container')).toBeHidden();
        await nav(page, 'Home').click();
        await expect(panel(page)).toHaveCount(0);
        await expect(page.locator('.container')).toBeVisible();
        await nav(page, 'Chat').click();
      }
      // The shell's notices ("Transcript ready") stay visible and leave the message field free.
      await page.evaluate(() => document.querySelector('.main')!.insertAdjacentHTML('beforeend', '<div class="notice-toast" id="t">Transcript ready: Weekly planning</div>'));
      await expect(page.locator('#t')).toBeVisible();
      const toast = (await page.locator('#t').boundingBox())!;
      const field = (await message(page).boundingBox())!;
      expect(toast.x + toast.width <= field.x || toast.y + toast.height <= field.y).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    });
  });
}

test('the chat and a half-written message survive other screens, closing and (the chat) a reload', async ({ page }) => {
  core.connected = true;
  await openChat(page);
  await say(page, 'Remember this');
  core.write('I will.');
  core.end();
  await expect(log(page)).toContainText('I will.');
  await message(page).fill('Half a thou');
  await nav(page, 'Settings').click();
  await expect(message(page)).toHaveValue('Half a thou');
  await nav(page, 'Chat').click();
  await nav(page, 'Library').click();
  await nav(page, 'Chat').click();
  await expect(log(page)).toContainText('I will.');
  await expect(message(page)).toHaveValue('Half a thou');
  await page.reload();
  await nav(page, 'Chat').click();
  await expect(log(page)).toContainText('I will.');
});

test('Settings lists the messages the core logged while the app was open', async ({ page }) => {
  core.connected = true;
  await openChat(page);
  await say(page, 'Hello');
  core.end();
  await page.goto('/#/settings/storage');
  const activity = page.getByRole('region', { name: 'Network activity' });
  await expect(activity).toContainText('Agent chat (Claude Code)');
});

test('keyboard only: open, connect, write, stop, close', async ({ page }) => {
  await installShell(page);
  await page.goto('/');
  await nav(page, 'Settings').focus();
  await page.keyboard.press('Tab');
  await expect(nav(page, 'Chat')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel(page).getByRole('button', { name: 'Connect Claude Code' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(message(page)).toBeFocused();
  await page.keyboard.type('Line one');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('line two');
  await page.keyboard.press('Enter');
  await expect.poll(() => core.running()?.messages[0]?.text).toBe('Line one\nline two');
  await expect(message(page)).toHaveValue('');
  await page.keyboard.press('Shift+Tab');
  await expect(panel(page).getByRole('button', { name: 'Stop' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(log(page)).toContainText('[!] Stopped.');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(nav(page, 'Chat')).toBeFocused();
});

test('a recording goes on during a chat and is saved', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  core.connected = true;
  await openChat(page, '/#/new');
  await nav(page, 'Chat').click();
  await page.locator('#meeting-title').fill('With chat');
  await page.getByRole('button', { name: '● Start Recording' }).click();
  await expect(page.getByRole('region', { name: 'Recording in progress' })).toBeVisible();
  await nav(page, 'Chat').click();
  // P and M are recording keys; here they are letters.
  await message(page).pressSequentially('Pam, map');
  await log(page).focus();
  await page.keyboard.press('p');
  await page.keyboard.press('m');
  await message(page).press('Enter');
  await expect(log(page)).toContainText('Pam, map');
  core.write('Hello');
  await expect(log(page)).toContainText('Hello');
  await shot(page, '15-recording');
  core.end();
  expect(core.all.filter((m) => /^recording\.(pause|stop)$/.test(m))).toEqual([]);
  await page.getByRole('button', { name: '■ Stop & save' }).click();
  await page.getByRole('button', { name: 'Yes, stop & save' }).click();
  await expect(page).toHaveURL(/#\/meeting\//);
  expect(core.all.filter((m) => m === 'recording.stop')).toHaveLength(1);
  await expect(page.getByRole('region', { name: 'Recording playback' })).toBeVisible();
});

test('live text the core saved at Stop stays saved', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  core.live = true;
  core.settings['live-transcription'] = 'true';
  core.settings['live-transcription-model'] = 'base';
  await installShell(page);
  await page.goto('/#/new');
  await page.locator('#meeting-title').fill('Live');
  await page.getByRole('button', { name: '● Start Recording' }).click();
  await expect(page.getByRole('region', { name: 'Recording in progress' })).toBeVisible();
  await expect.poll(() => core.all).toContain('live.status'); // the core transcribes
  await page.getByRole('button', { name: '■ Stop & save' }).click();
  await page.getByRole('button', { name: 'Yes, stop & save' }).click();
  await expect(page).toHaveURL(/#\/meeting\//);
  // The app adds its part after the core finished; "processing" would stay for good.
  const [meeting] = (await core.call('db.getAll', { store: 'meetings' })) as Record<string, unknown>[];
  expect(meeting).toMatchObject({ title: 'Live', endedAt: expect.any(Number), stopTrace: expect.anything(), transcriptionStatus: 'completed' });
});
