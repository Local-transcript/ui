import type { Page } from '@playwright/test';
import type { FakeCore } from './fake-core';
import { expect, test } from './fixtures';
import { installShell, lookCore } from './look-screens';
import { OBSIDIAN_OLD_CORE_LINE, SAVED_TEXT, SIDE_COPY_TEXT, SYNC_CAVEAT } from '../src/app/obsidian';

/**
 * Notetaker step B, UI (U5, plan sections 1, 3 and 7): Settings → After
 * recording → Save to Obsidian. Off by default; the folder is checked by the
 * core (`obsidian.setVault`); the core writes the notes and says so in
 * `obsidian.written`, which the app shows. The app never writes a file.
 */
type Row = Record<string, unknown>;

function obsidianCore(): FakeCore {
  const core = lookCore();
  core.answers.delete('recording.status');
  core.obsidianFolders.set('/home/sam/Vault', { isVault: true });
  core.obsidianFolders.set('/home/sam/Plain folder', { isVault: false });
  core.obsidianFolders.set('/home/sam/Linked', { link: true });
  core.obsidianFolders.set('/home/sam/Locked', { writable: false });
  return core;
}

async function open(page: Page, core: FakeCore, path = '/#/settings/integrations'): Promise<void> {
  await installShell(page, core, core.subscribe());
  await page.goto(path);
}

const card = (page: Page) => page.getByRole('region', { name: 'Save to Obsidian' });
const toggle = (page: Page) => card(page).getByRole('checkbox', { name: 'Save meetings to Obsidian' });
const obsidianCalls = (core: FakeCore) => core.all.filter((m) => m.startsWith('obsidian.'));
const config = (core: FakeCore) => core.settings['obsidian-config'] as Row | undefined;

async function pick(page: Page, folder: string | null): Promise<void> {
  await page.evaluate((f) => { (window as unknown as { __pickFolder: string | null }).__pickFolder = f; }, folder);
  await card(page).getByRole('button', { name: /^(Pick|Change) folder…$/ }).click();
}

test.describe('U5 Save to Obsidian', () => {
  test('5a: a fresh install is off, and Stop writes nothing to any vault', async ({ page }) => {
    const core = obsidianCore();
    await open(page, core);
    await expect(card(page)).toContainText('No folder picked yet.');
    await expect(card(page)).toContainText('Nothing written yet.');
    await expect(card(page)).toContainText(SYNC_CAVEAT);
    await expect(toggle(page)).not.toBeChecked();
    await expect(toggle(page)).toBeDisabled();
    await expect(card(page).getByText('On', { exact: true })).toHaveCount(0);
    // A recording, stopped and saved.
    await page.goto('/#/');
    await page.locator('#meeting-title').fill('Budget follow-up');
    await page.getByRole('button', { name: /^● Start recording/ }).click();
    await expect(page).toHaveURL(/#\/active/);
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: /Stop & save/ }).click();
    await page.getByRole('button', { name: 'Yes, stop & save' }).click();
    await expect(page).toHaveURL(/#\/meeting\//);
    await page.waitForTimeout(800);
    expect(obsidianCalls(core)).toEqual([]);
    expect(config(core)).toBeUndefined();
    await expect(page.getByRole('status', { name: 'Obsidian' })).toHaveCount(0);
  });

  test('picking a vault: checked by the core, then the switch can be turned on', async ({ page }) => {
    const core = obsidianCore();
    await open(page, core);
    await pick(page, '/home/sam/Vault');
    await expect(card(page)).toContainText('/home/sam/Vault');
    await expect(card(page)).toContainText('Notes go to /home/sam/Vault/Meetings/');
    await expect(card(page).getByRole('note')).toHaveCount(0);
    expect(obsidianCalls(core)).toEqual(['obsidian.setVault']);
    expect(config(core)).toMatchObject({ enabled: false, vaultDir: '/home/sam/Vault' });
    await expect(toggle(page)).toBeEnabled();
    await toggle(page).check();
    await expect(card(page).getByText('On', { exact: true })).toBeVisible();
    await expect.poll(() => config(core)).toEqual({ enabled: true, vaultDir: '/home/sam/Vault', subfolder: 'Meetings' });
    // Off again.
    await toggle(page).uncheck();
    await expect.poll(() => config(core)?.enabled).toBe(false);
    // The app never asked the core to write: it does that by itself.
    expect(obsidianCalls(core)).toEqual(['obsidian.setVault']);
  });

  test('a folder without .obsidian is used, with a short note', async ({ page }) => {
    const core = obsidianCore();
    await open(page, core);
    await pick(page, '/home/sam/Plain folder');
    await expect(card(page).getByRole('note')).toContainText('no .obsidian folder');
    await expect(toggle(page)).toBeEnabled();
  });

  test('a closed dialog changes nothing', async ({ page }) => {
    const core = obsidianCore();
    await open(page, core);
    await pick(page, null);
    await page.waitForTimeout(300);
    expect(obsidianCalls(core)).toEqual([]);
    await expect(card(page)).toContainText('No folder picked yet.');
  });

  for (const [folder, plain] of [
    ['/home/sam/Gone', /vault folder is gone.*never creates the vault folder/],
    ['/home/sam/Linked', /is a link to somewhere else.*does not follow links/],
    ['/home/sam/Locked', /cannot write in that folder/],
  ] as const) {
    test(`a refused folder (${folder}) says why in plain words and stores nothing`, async ({ page }) => {
      const core = obsidianCore();
      await open(page, core);
      await pick(page, folder);
      await expect(card(page).getByRole('alert')).toHaveText(plain);
      await expect(card(page)).toContainText('No folder picked yet.');
      await expect(toggle(page)).toBeDisabled();
      expect(config(core)).toBeUndefined();
    });
  }

  test('the subfolder: a plain name is saved, a way out of the vault is refused', async ({ page }) => {
    const core = obsidianCore();
    await open(page, core);
    await pick(page, '/home/sam/Vault');
    const sub = card(page).getByRole('textbox', { name: 'Subfolder' });
    await expect(sub).toHaveValue('Meetings');
    await sub.fill('../Elsewhere');
    await sub.press('Enter');
    await expect(card(page).getByRole('alert')).toContainText('must stay inside the vault');
    expect(config(core)?.subfolder).toBe('Meetings');
    await sub.fill('Work/Meetings');
    await sub.blur();
    await expect.poll(() => config(core)?.subfolder).toBe('Work/Meetings');
    await expect(card(page).getByRole('alert')).toHaveCount(0);
    await expect(card(page)).toContainText('Notes go to /home/sam/Vault/Work/Meetings/');
  });

  test('a stored setting is shown as stored, with the last write of a meeting', async ({ page }) => {
    const core = obsidianCore();
    core.settings['obsidian-config'] = { enabled: true, vaultDir: '/home/sam/Vault', subfolder: 'Calls' };
    const row = (await core.call('db.get', { store: 'meetings', key: 'm1' })) as Row;
    core.put('meetings', { ...row, obsidian: { path: '/home/sam/Vault/Calls/2026-12-20 10-00 Roadmap.md', hash: 'x', writtenAt: Date.now() - 3_600_000 } });
    await open(page, core);
    await expect(toggle(page)).toBeChecked();
    await expect(card(page).getByRole('textbox', { name: 'Subfolder' })).toHaveValue('Calls');
    await expect(card(page)).toContainText(/Last saved .+: \/home\/sam\/Vault\/Calls\/2026-12-20 10-00 Roadmap\.md/);
    expect(obsidianCalls(core)).toEqual([]);
  });

  test('obsidian.written: saved, side copy once per meeting, failed, and a bare event', async ({ page }) => {
    const core = obsidianCore();
    core.settings['obsidian-config'] = { enabled: true, vaultDir: '/home/sam/Vault', subfolder: 'Meetings' };
    await open(page, core);
    await expect(toggle(page)).toBeChecked();
    const notice = page.getByRole('status', { name: 'Obsidian' });
    const alarm = page.getByRole('alert', { name: 'Obsidian' });

    core.emit('obsidian.written', { meetingId: 'm1', path: '/home/sam/Vault/Meetings/2026-12-26 09-00 Standup.md', status: 'written' });
    await expect(notice).toContainText(SAVED_TEXT);
    await expect(card(page)).toContainText(/Last saved .+: \/home\/sam\/Vault\/Meetings\/2026-12-26 09-00 Standup\.md/);
    await notice.getByRole('button', { name: 'Dismiss' }).click();
    await expect(notice).toHaveCount(0);

    // Nothing for "unchanged", "off" and a bare event.
    core.emit('obsidian.written', { meetingId: 'm1', path: '/x.md', status: 'unchanged' });
    core.emit('obsidian.written', { meetingId: 'm1', path: '', status: 'off' });
    core.emit('obsidian.written');
    await page.waitForTimeout(600);
    await expect(notice).toHaveCount(0);
    await expect(alarm).toHaveCount(0);

    const copy = { meetingId: 'm1', path: '/home/sam/Vault/Meetings/2026-12-26 09-00 Standup (app copy).md', status: 'side-copy' };
    core.emit('obsidian.written', copy);
    await expect(notice).toContainText(SIDE_COPY_TEXT);
    await expect(card(page)).toContainText('as an app copy beside your edited note');
    await notice.getByRole('button', { name: 'Dismiss' }).click();
    core.emit('obsidian.written', copy);
    await page.waitForTimeout(600);
    await expect(notice).toHaveCount(0);

    core.emit('obsidian.written', { meetingId: 'm2', path: '', status: 'failed', error: 'The note file is a symlink' });
    await expect(alarm).toContainText('is a link to somewhere else');
    await expect(card(page)).toContainText('Last save failed: That folder or note is a link');
    expect(obsidianCalls(core)).toEqual([]);
  });

  test('L5: a core without notes shows one plain line instead of the card', async ({ page }) => {
    const core = obsidianCore();
    core.version = '0.3.1';
    core.noNotes = true;
    await open(page, core);
    await expect(card(page)).toHaveText(new RegExp(OBSIDIAN_OLD_CORE_LINE.replace(/[.()]/g, '\\$&')));
    await expect(toggle(page)).toHaveCount(0);
    await expect(card(page).getByRole('button')).toHaveCount(0);
    expect(obsidianCalls(core)).toEqual([]);
  });
});
