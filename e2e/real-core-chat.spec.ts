import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { access, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expectFits, log, message, nav, panel, say, shot, SIZES } from './chat-page';
import {
  blockedCompany, blockedHelper, blockedSettings, NO_ACCOUNT, NOTICE, OTHER_ACCOUNT, REFUSAL_URL, unreadableCompany, unreadableSettings,
} from './fake-core';
import { installShell, LTCD, speechWav, TestCore, withSink } from './test-core';

/**
 * Chat on a REAL core (`LTCD=<path to ltcd>`) with a fake agent
 * (`fake-agent.mjs`): the click path of the feature. States that a real core
 * cannot be put into are in agent-chat.spec.ts.
 *
 * `LT_REAL_LIVE=1` adds a recording during a chat (needs PulseAudio/PipeWire;
 * no microphone).
 */
test.skip(!LTCD, 'set LTCD=<path to ltcd> to run against a real core');
test.describe.configure({ mode: 'parallel' }); // each test has its own core

let core: TestCore;
test.beforeEach(async () => {
  core = await TestCore.start();
  const missing = await core.call('agent.status').then(() => false, (err: Error) => /^Unknown method/.test(err.message));
  test.skip(missing, 'this core is older than chat: it does not know agent.status');
});
test.afterEach(() => core?.remove());

const connect = (page: Page) => panel(page).getByRole('button', { name: 'Connect Claude Code' });
const stop = (page: Page) => panel(page).getByRole('button', { name: 'Stop' });
const REPLY = 'This reply came in pieces.';

/** With the fake agent there and connected. */
async function openConnected(page: Page, path = '/'): Promise<void> {
  await core.installAgent();
  await core.call('agent.connect');
  await installShell(page, core);
  await page.goto(path);
  await nav(page, 'Chat').click();
  await expect(message(page)).toBeVisible();
}

const conversations = async () => (await core.agentRuns()).filter((r) => r.args[0] === '-p');
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

for (const size of SIZES) {
  test.describe(`${size.width} px`, () => {
    test.use({ viewport: size });

    test('from no agent to a stopped reply, other screens, and a deleted chat', async ({ page }) => {
      test.setTimeout(90_000);
      await installShell(page, core);

      // 1. Chat is there; no agent runs.
      await page.goto('/');
      await expect(nav(page, 'Chat')).toBeVisible();
      expect(await core.agentRuns()).toEqual([]);

      // 2. No agent on this computer.
      await nav(page, 'Chat').click();
      await expect(panel(page)).toContainText('Claude Code was not found on this computer.');
      await expect(panel(page).getByRole('button', { name: 'How to install' })).toBeVisible();
      await expectFits(page);
      await shot(page, 'real-02-missing');

      // 3. Now there is one.
      await core.installAgent();
      await panel(page).getByRole('button', { name: 'Check again' }).click();
      await expect(connect(page)).toBeFocused();
      await expect(panel(page)).toContainText('2.1.0');
      await expect(panel(page)).toContainText(NOTICE);
      await expectFits(page);
      await shot(page, 'real-03-found');
      expect(await conversations()).toEqual([]);

      // 4. Connect and say hello: the reply grows on screen.
      await connect(page).click();
      await expect(message(page)).toBeFocused();
      await page.evaluate(() => {
        const w = window as unknown as { __seen: Set<string> };
        w.__seen = new Set();
        new MutationObserver(() => {
          const text = document.querySelector('.chat-msg.is-agent .pre-wrap')?.textContent;
          if (text) w.__seen.add(text);
        }).observe(document.body, { childList: true, characterData: true, subtree: true });
      });
      await say(page, 'hello');
      await expect(log(page)).toContainText(`A new chat. Your message has 5 characters. ${REPLY}`);
      await expect(stop(page)).toHaveCount(0);
      expect(await page.evaluate(() => (window as unknown as { __seen: Set<string> }).__seen.size)).toBeGreaterThan(2);
      const [first] = await conversations();
      expect(first!.args[first!.args.indexOf('--tools') + 1]).toBe('');
      expect(first!.args.join(' ')).not.toContain('hello');

      // 5. A long reply, stopped.
      await say(page, 'a slow one\nplease');
      await expect(log(page)).toContainText('Still the same chat. 1, 2, 3,');
      await expectFits(page);
      await shot(page, 'real-05-streaming');
      await stop(page).click();
      await expect(log(page)).toContainText('[!] Stopped.');
      await expect(log(page)).toContainText('Still the same chat. 1, 2, 3,');
      expect(alive((await conversations())[1]!.pid)).toBe(false);
      await shot(page, 'real-05-stopped');

      // 6. Other screens, closed and opened, reloaded, and a new core.
      const still = async () => {
        await expect(log(page)).toContainText(REPLY);
        await expect(log(page)).toContainText('[!] Stopped.');
      };
      await nav(page, 'Settings').click();
      if (size.width > 980) await nav(page, 'Chat').click();
      await expect(panel(page)).toHaveCount(0);
      await nav(page, 'Chat').click();
      await still();
      await page.reload();
      await nav(page, 'Chat').click();
      await still();
      await core.stop();
      await page.reload();
      await nav(page, 'Chat').click();
      await still();

      // 7. A new chat; the old one opened, then deleted after a question.
      await panel(page).getByRole('button', { name: 'New chat' }).click();
      await say(page, 'something else');
      await expect(log(page)).toContainText(`A new chat. Your message has 14 characters. ${REPLY}`);
      await panel(page).getByRole('button', { name: 'Chats (2)' }).click();
      await panel(page).getByRole('button', { name: /^hello/ }).click();
      await still();
      await panel(page).getByRole('button', { name: 'Chats (2)' }).click();
      await panel(page).getByRole('button', { name: 'Delete hello' }).click();
      await expect(panel(page).getByRole('group', { name: 'Delete this chat for good?' })).toBeVisible();
      await expectFits(page);
      await shot(page, 'real-07-delete');
      expect((await core.call('agent.chats')).result).toHaveLength(2);
      await panel(page).getByRole('button', { name: 'Delete chat' }).click();
      await expect(panel(page).getByRole('button', { name: 'Chats (1)' })).toBeVisible();
      await expect(panel(page).getByRole('button', { name: /^hello/ })).toHaveCount(0);
      expect((await core.call('agent.chats')).result).toMatchObject([{ title: 'something else' }]);
      // The agent's own copy too: that chat's folder and nothing else.
      expect((await core.agentRuns()).filter((r) => r.args[0] === 'purge').map((r) => r.args)).toEqual([['purge', '--yes', first!.cwd]]);
    });

    const env = { env: { SECRET_NAME: 'secret-value' } };
    for (const [title, problem, name, block, blocked, unreadable] of [
      ['blocked-settings', 'blocked-settings', '.claude.json', env, blockedSettings, unreadableSettings],
      ['blocked-company', 'blocked-company', '.claude/remote-settings.json', env, blockedCompany, unreadableCompany],
      ['blocked-helper', 'blocked-company', '.claude/remote-settings.json', { policyHelpers: [{ path: 'secret-value' }] }, blockedHelper, unreadableCompany],
    ] as const) {
      test(`${title}: refused before connecting and while connected, then the chat works`, async ({ page }) => {
        test.setTimeout(60_000);
        const file = join(core.home, name);
        // A helper program that says so when it is run.
        const helper = join(core.root, 'secret-value');
        await writeFile(helper, `#!/bin/sh\n: > '${core.root}/helper-ran'\n`, { mode: 0o755 });
        const content = JSON.stringify(block).replace('"path":"secret-value"', `"path":${JSON.stringify(helper)}`);
        const p = panel(page);
        const button = (label: string | RegExp) => p.getByRole('button', { name: label });
        const sends: unknown[] = [];
        const call = core.call.bind(core);
        core.call = (method, params, binary) => {
          if (method === 'agent.send') sends.push(params);
          return call(method, params, binary);
        };
        const refused = async (text: string) => {
          await expect(p.getByText(text, { exact: true })).toHaveCount(1);
          await expect(p.getByText(text, { exact: true })).toBeInViewport({ ratio: 1 });
          await expect(p.getByText('Chat is off')).toHaveCount(1);
          await expect(button('Check again')).toHaveCount(1);
          await expect(button(/^(Connect|Send|New chat|How to install)/)).toHaveCount(0);
          expect(await page.content()).not.toMatch(/SECRET_NAME|secret-value/);
          expect((await call('agent.status')).result).toMatchObject({ agents: [{ usable: false, problem, help: text, helpUrl: REFUSAL_URL }] });
          await expectFits(page);
        };

        // Before connecting: a block, then a file that is not understood, then none.
        await core.installAgent();
        await writeFile(file, content);
        await installShell(page, core);
        await page.goto('/');
        await nav(page, 'Chat').click();
        await refused(blocked(file));
        await shot(page, `real-${title}-before`);
        await writeFile(file, '{ "env": { "SECRET_NAME": "secret-value"');
        await button('Check again').click();
        await refused(unreadable(file));
        await shot(page, `real-${title}-unreadable`);
        await rm(file);
        await button('Check again').click();
        await connect(page).click();
        for (const text of ['hello', 'something else']) {
          if (text !== 'hello') await button('New chat').click();
          await say(page, text);
          await expect(log(page)).toContainText(REPLY);
          await expect(stop(page)).toHaveCount(0);
        }

        // While connected: one refused send, nothing started, noted or changed.
        await writeFile(file, content);
        const before = (await call('agent.chats')).result;
        await message(page).fill('Not sent yet');
        await message(page).press('Enter');
        await refused(blocked(file));
        await message(page).press('Enter');
        await expect(message(page)).toHaveValue('Not sent yet');
        await shot(page, `real-${title}-connected`);
        expect(sends).toHaveLength(3);
        expect(await conversations()).toHaveLength(2);
        expect(await core.networkLog()).toHaveLength(2);
        expect((await call('agent.chats')).result).toEqual(before);

        // The chats open and can be deleted; also after Disconnect.
        await button('Chats (2)').click();
        await button(/^hello/).click();
        await expect(log(page)).toContainText('Your message has 5 characters.');
        await button('Chats (2)').click();
        await button('Delete something else').click();
        await button('Delete chat').click();
        await expect(button('Chats (1)')).toBeVisible();
        expect((await call('agent.chats')).result).toMatchObject([{ title: 'hello' }]);
        await button('Disconnect').click();
        await expect(button('Disconnect')).toHaveCount(0);
        await refused(blocked(file));
        expect((await call('agent.status')).result).toMatchObject({ connected: null });

        // An empty block is no reason to refuse.
        await writeFile(file, '{ "env": {}, "policyHelper": {}, "policyHelpers": [] }');
        await button('Check again').click();
        await connect(page).click();
        await expect(message(page)).toHaveValue('Not sent yet');
        await expect(log(page)).toContainText('Your message has 5 characters.');
        await button('Send').click();
        await expect(log(page)).toContainText(`Still the same chat. Your message has 12 characters. ${REPLY}`);
        expect(sends).toHaveLength(4);
        await expect(access(join(core.root, 'helper-ran'))).rejects.toThrow();
      });
    }

    test('Omarchy accounts: a chat stays with its own, and no answer from the switcher refuses', async ({ page }) => {
      test.setTimeout(60_000);
      const p = panel(page);
      const button = (label: string) => p.getByRole('button', { name: label });
      const state = async () => [await conversations(), await core.networkLog(), (await core.call('agent.chats')).result];
      await core.installAgent({ omarchy: true });
      await core.useAccount(null);
      await installShell(page, core);
      await page.goto('/');
      await nav(page, 'Chat').click();
      await expect(p.getByText(NO_ACCOUNT, { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(connect(page)).toHaveCount(0);
      expect(await core.agentRuns()).toEqual([]);
      await expectFits(page);
      await shot(page, 'real-no-account-before');

      await core.useAccount('main');
      await button('Check again').click();
      await connect(page).click();
      await say(page, 'hello');
      await expect(log(page)).toContainText(REPLY);
      await expect(stop(page)).toHaveCount(0);

      // Another account: nothing is sent, the text stays, the chat can be read.
      await core.useAccount('second');
      let before = await state();
      await message(page).fill('Not sent yet');
      await message(page).press('Enter');
      await expect(p.getByRole('alert')).toContainText(OTHER_ACCOUNT);
      await expect(p.getByText(OTHER_ACCOUNT)).toBeInViewport({ ratio: 1 });
      await expect(message(page)).toHaveValue('Not sent yet');
      await expect(log(page)).toContainText('Your message has 5 characters.');
      expect(await state()).toEqual(before);
      await expectFits(page);
      await shot(page, 'real-other-account');
      await button('New chat').click();
      await button('Send').click();
      await expect(log(page)).toContainText(`A new chat. Your message has 12 characters. ${REPLY}`);
      await expect(stop(page)).toHaveCount(0);

      // Back again: the first chat goes on.
      await core.useAccount('main');
      await button('Chats (2)').click();
      await button('hello').first().click();
      await say(page, 'and now?');
      await expect(log(page)).toContainText('Still the same chat. Your message has 8 characters.');
      await expect(stop(page)).toHaveCount(0);

      // The switcher fails while connected.
      await core.useAccount(null);
      before = await state();
      await message(page).fill('Not sent either');
      await message(page).press('Enter');
      await expect(p.getByText(NO_ACCOUNT, { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(p.getByText('Chat is off')).toHaveCount(1);
      await expect(message(page)).toHaveValue('Not sent either');
      expect((await core.call('agent.status')).result).toMatchObject({ agents: [{ usable: false, problem: 'blocked-settings', help: NO_ACCOUNT, helpUrl: REFUSAL_URL }] });
      expect(await state()).toEqual(before);
      await expectFits(page);
      await shot(page, 'real-no-account-connected');
    });

    test('Disconnect during a reply ends it; connected again, the chats are there', async ({ page }) => {
      await openConnected(page);
      await say(page, 'a slow one');
      await expect(log(page)).toContainText('A new chat. 1, 2,');
      await panel(page).getByRole('button', { name: 'Disconnect' }).click();
      await expect(connect(page)).toBeFocused();
      await expect(panel(page).getByRole('button', { name: 'Disconnect' })).toHaveCount(0);
      const [run] = await conversations();
      await expect.poll(() => alive(run!.pid)).toBe(false);
      await expectFits(page);
      await shot(page, 'real-disconnected');
      await connect(page).click();
      await expect(log(page)).toContainText('A new chat. 1, 2,');
      await expect(log(page)).toContainText('[!] Stopped.');
      await expect(panel(page).getByRole('button', { name: 'Chats (1)' })).toBeVisible();
      await say(page, 'and now?');
      await expect(log(page)).toContainText(REPLY);
      expect(await conversations()).toHaveLength(2);
    });
  });
}

test('with no agent connected, the panel starts no conversation and logs no connection', async ({ page }) => {
  await installShell(page, core);
  await page.goto('/');
  const openAndClose = async (text: string) => {
    for (let i = 0; i < 3; i++) {
      await nav(page, 'Chat').click();
      await expect(panel(page)).toContainText(text);
      await panel(page).getByRole('button', { name: 'Close chat' }).click();
      await expect(panel(page)).toHaveCount(0);
    }
    await page.waitForTimeout(1_000);
  };
  await openAndClose('was not found');
  expect(await core.agentRuns()).toEqual([]);
  await core.installAgent();
  await openAndClose('Messages go to Anthropic');
  // Only what the agent is: `--version` and `--help`.
  expect([...new Set((await core.agentRuns()).map((r) => r.args.join(' ')))].sort()).toEqual(['--help', '--version']);
  expect(await core.networkLog()).toEqual([]);
  expect((await core.call('agent.chats')).result).toEqual([]);
});

test('an agent that is too old, that fails, and that has tools', async ({ page }) => {
  await core.installAgent({ old: true });
  await installShell(page, core);
  await page.goto('/');
  await nav(page, 'Chat').click();
  await expect(panel(page)).toContainText('cannot be restricted to chat only');
  await expect(connect(page)).toHaveCount(0);
  await core.installAgent();
  await panel(page).getByRole('button', { name: 'Check again' }).click();
  await connect(page).click();
  await say(page, 'please crash');
  await expect(log(page)).toContainText('[!] Failed. Claude Code (version 2.1.0) could not finish the reply.');
  await say(page, 'use your tools');
  await expect(log(page)).toContainText('did not confirm that all its tools are off, so it was stopped.');
  expect((await conversations()).filter((r) => alive(r.pid))).toEqual([]);
  await say(page, 'and now?');
  await expect(log(page)).toContainText(REPLY);
});

test('one reply at a time: a refused message stays in the field', async ({ page }) => {
  await openConnected(page);
  const other = (await core.call('agent.send', { text: 'slow, from another window' })).result as { chatId: string };
  await message(page).fill('Me too');
  await message(page).press('Enter');
  await expect(panel(page).getByRole('alert')).toContainText('busy');
  await expect(message(page)).toHaveValue('Me too');
  await panel(page).getByRole('button', { name: 'Open it' }).click();
  await expect(log(page)).toContainText('A new chat. 1, 2,');
  await core.call('agent.stop', { chatId: other.chatId });
  await expect(log(page)).toContainText('[!] Stopped.');
  await expect(panel(page).getByRole('button', { name: 'Send' })).toBeEnabled();
});

test('the core stops during a send: not sent again, said so, and the chat works on', async ({ page }) => {
  await openConnected(page);
  await say(page, 'hello');
  await expect(log(page)).toContainText(REPLY);
  await expect(stop(page)).toHaveCount(0); // the text is there a moment before the reply has ended
  core.freeze();
  await message(page).fill('once only');
  await message(page).press('Enter');
  await expect(panel(page).getByRole('button', { name: 'Sending…' })).toBeVisible();
  await page.waitForTimeout(300);
  core.kill();
  await expect(panel(page).getByRole('alert')).toContainText('It is unclear whether your message was sent.');
  await expectFits(page);
  await shot(page, 'real-09-unclear');
  await expect(message(page)).toHaveValue('once only');
  await expect(log(page)).toContainText(REPLY);
  expect(await conversations()).toHaveLength(1); // "hello"
  await message(page).press('Enter');
  await expect(log(page)).toContainText(`Still the same chat. Your message has 9 characters. ${REPLY}`);
  expect(await conversations()).toHaveLength(2);
});

test('Settings lists each message sent, without its text', async ({ page }) => {
  await openConnected(page);
  for (const text of ['a private word', 'one more']) {
    await say(page, text);
    await expect(stop(page)).toBeVisible();
    await expect(stop(page)).toHaveCount(0);
  }
  await nav(page, 'Settings').click();
  await page.getByRole('button', { name: 'Storage & privacy' }).or(page.getByRole('link', { name: 'Storage & privacy' })).first().click();
  const rows = page.getByRole('region', { name: 'Network activity' }).getByRole('row').filter({ hasText: 'Agent chat (Claude Code)' });
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('api.anthropic.com');
  expect(JSON.stringify(await core.networkLog())).not.toContain('private word');
});

test('keyboard only: open, connect, write, stop, close', async ({ page }) => {
  await core.installAgent();
  await installShell(page, core);
  await page.goto('/');
  await nav(page, 'Settings').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(connect(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(message(page)).toBeFocused();
  await page.keyboard.type('slow, please');
  await page.keyboard.press('Enter');
  await expect(log(page)).toContainText('A new chat. 1,');
  await page.keyboard.press('Shift+Tab');
  await expect(stop(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(log(page)).toContainText('[!] Stopped.');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(nav(page, 'Chat')).toBeFocused();
});

test('a recording during a reply is saved complete', async ({ page }) => {
  test.skip(process.env.LT_REAL_LIVE !== '1', 'set LT_REAL_LIVE=1 (needs PulseAudio/PipeWire: a temporary null sink is the "system sound")');
  test.setTimeout(90_000);
  page.on('dialog', (d) => void d.accept());
  await withSink(async (sink) => {
    const speech = join(core.root, 'speech.wav');
    await writeFile(speech, speechWav());
    for (const [key, value] of [['last-recording-mode', 'device'], ['audio-system-output', sink]]) await core.call('settings.set', { key, value });
    await openConnected(page, '/#/new');
    await nav(page, 'Chat').click();
    await page.locator('#meeting-title').fill('With chat');
    await page.getByRole('button', { name: '● Start Recording' }).click();
    await expect(page.getByRole('region', { name: 'Recording in progress' })).toBeVisible();
    await nav(page, 'Chat').click();
    await say(page, 'a slow one');
    execFileSync('paplay', [`--device=${sink}`, speech]); // 10.5 s
    await expect(log(page)).toContainText(' 20,');
    await shot(page, 'real-08-recording');
    await page.getByRole('button', { name: '■ Stop & save' }).click();
    await page.getByRole('button', { name: 'Yes, stop & save' }).click();
    await expect(page).toHaveURL(/#\/meeting\//);
    // The reply went on; the recording did not wait for it.
    await expect(stop(page)).toBeVisible();
    await stop(page).click();

    const id = decodeURIComponent(page.url().split('#/meeting/')[1]!.split('/')[0]!);
    const meeting = (await core.call('db.get', { store: 'meetings', key: id })).result as { durationMs: number };
    expect(meeting.durationMs).toBeGreaterThan(10_500);
    const folder = (await readdir(join(core.root, 'folders'))).find((f) => f.startsWith('With-chat-'))!;
    const audio = await readFile(join(core.root, 'folders', folder, 'audio.ogg'));
    if (process.env.CHAT_SHOTS) await writeFile(join(process.env.CHAT_SHOTS, 'real-08-recording.ogg'), audio);
    // The last Ogg page says how many 48 kHz samples the file holds.
    const seconds = Number(audio.readBigInt64LE(audio.lastIndexOf('OggS') + 6)) / 48_000;
    expect(Math.abs(seconds - meeting.durationMs / 1000)).toBeLessThan(0.5);
  });
});
