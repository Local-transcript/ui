import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import { FakeCore } from './fake-core';
import { installShell, lookCore } from './look-screens';

async function openApp(page: Page, core: FakeCore, path = '/#/'): Promise<void> {
  await installShell(page, core, core.subscribe());
  await page.goto(path);
}

test.describe('Notetaker (Mind Flow)', () => {
  test('Ctrl+Shift+M toggles Mind Flow in the background, processes to ready, and stays separate from Library', async ({ page }) => {
    const core = lookCore();
    core.notetakerProcessDelayMs = 60;
    await openApp(page, core);

    // 1) Pressing Ctrl+Shift+M from Home starts Mind Flow in the background without navigating away.
    await expect(page).toHaveURL(/#\/$/);
    await page.keyboard.press('Control+Shift+M');

    const topbar = page.getByRole('navigation', { name: 'Main' });
    const pill = topbar.getByRole('button', { name: /MIND FLOW/i });
    await expect(pill).toBeVisible();
    await expect(page).toHaveURL(/#\/$/);

    // 2) Pressing Ctrl+Shift+M again stops Mind Flow, processes in background, and shows ready toast.
    await page.keyboard.press('Control+Shift+M');
    const toast = page.getByRole('status', { name: 'Mind Flow ready' });
    await expect(toast).toBeVisible();
    await expect(pill).toHaveCount(0);

    // 3) Opening the Notetaker tab shows the note with Comprehensive + Raw tabs, rename, and delete.
    await topbar.getByRole('button', { name: 'Notetaker', exact: true }).click();
    await expect(page).toHaveURL(/#\/notetaker/);

    const reader = page.getByRole('region', { name: 'Mind Flow reader' });
    await expect(reader.getByRole('tab', { name: 'Comprehensive Transcript' })).toHaveAttribute('aria-selected', 'true');
    await expect(reader.getByText('First thought captured in Mind Flow.')).toBeVisible();

    await reader.getByRole('tab', { name: /Raw Transcript/ }).click();
    await expect(reader.getByText('Second point to organize into a comprehensive transcript.')).toBeVisible();

    // Rename
    await reader.getByRole('button', { name: 'Rename' }).click();
    const titleInput = reader.getByRole('textbox', { name: 'Note title' });
    await titleInput.fill('Architecture brain dump');
    await reader.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(reader.getByRole('heading', { name: 'Architecture brain dump' })).toBeVisible();

    // 4) Meetings Library remains completely separate (does not show the Notetaker note).
    await topbar.getByRole('button', { name: 'Library', exact: true }).click();
    await expect(page).toHaveURL(/#\/library/);
    await expect(page.getByText('Architecture brain dump')).toHaveCount(0);

    // Return to Notetaker and delete the note.
    await topbar.getByRole('button', { name: 'Notetaker', exact: true }).click();
    await expect(reader.getByRole('heading', { name: 'Architecture brain dump' })).toBeVisible();
    await expect(reader.getByRole('button', { name: 'Export .md' })).toBeVisible();
    // Without an attached Obsidian vault, Obsidian export controls stay hidden.
    await expect(reader.getByRole('button', { name: 'Export to Obsidian' })).toHaveCount(0);
    await expect(page.getByText('Obsidian export', { exact: true })).toHaveCount(0);

    await reader.getByRole('button', { name: 'Delete', exact: true }).click();
    await reader.getByRole('button', { name: 'Confirm delete', exact: true }).click();
    await expect(page.getByText('NO MIND FLOW NOTES YET')).toBeVisible();
  });

  test('shows manual Obsidian export and collapsible auto-export config only when an Obsidian vault is attached', async ({ page }) => {
    const core = lookCore();
    core.notetakerProcessDelayMs = 40;
    core.settings['obsidian-config'] = {
      enabled: false,
      vaultDir: '/tmp/my-vault',
      subfolder: 'Meetings',
      notetakerAutoExport: false,
      notetakerSubfolder: 'Notetaker',
    };
    await openApp(page, core, '/#/notetaker');

    // Capture a quick note so the reader has content.
    await page.getByRole('button', { name: /Start Mind Flow/ }).click();
    await page.getByRole('button', { name: /Stop Mind Flow/ }).click();
    const reader = page.getByRole('region', { name: 'Mind Flow reader' });
    await expect(reader.getByText('First thought captured in Mind Flow.')).toBeVisible();

    // Manual Export to Obsidian button is visible and writes via notetaker.exportObsidian.
    await expect(reader.getByRole('button', { name: 'Export .md' })).toBeVisible();
    await reader.getByRole('button', { name: 'Export to Obsidian' }).click();
    await expect(reader.getByText('[x] Saved to Obsidian')).toBeVisible();

    // Collapsible Obsidian export configuration panel allows toggling auto-export and changing subfolder.
    await page.getByText('Obsidian export', { exact: true }).click();
    const autoToggle = page.getByRole('checkbox', { name: 'Auto-export Mind Flow notes to Obsidian' });
    await expect(autoToggle).not.toBeChecked();
    await autoToggle.check();
    await expect(autoToggle).toBeChecked();

    const subInput = page.getByRole('textbox', { name: 'Obsidian Mind Flow subfolder' });
    await subInput.fill('Inbox/MindFlow');
    await subInput.press('Enter');
    await expect(page.getByText('/tmp/my-vault/Inbox/MindFlow/')).toBeVisible();
  });

  test('Export .md saves through the desktop shell and says where the file went', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const core = lookCore();
    core.notetakerProcessDelayMs = 40;
    await openApp(page, core, '/#/notetaker');

    await page.getByRole('button', { name: /Start Mind Flow/ }).click();
    await page.getByRole('button', { name: /Stop Mind Flow/ }).click();
    const reader = page.getByRole('region', { name: 'Mind Flow reader' });
    await expect(reader.getByText('First thought captured in Mind Flow.')).toBeVisible();

    await reader.getByRole('button', { name: 'Copy Markdown' }).click();
    await expect(reader.getByRole('button', { name: 'Copy Markdown' })).toHaveText('[x] Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('First thought captured in Mind Flow.');

    await reader.getByRole('button', { name: 'Export .md' }).click();
    const saved = reader.getByRole('status', { name: 'Export saved' });
    await expect(saved).toContainText('/home/me/Downloads/');
    await expect(saved).toContainText('.md');
    await saved.getByRole('button', { name: 'Show in folder' }).click();

    const result = await page.evaluate(() => {
      const w = window as unknown as { __exports: { name: string; bytes: number; head: string }[]; __revealed: string[] };
      return { exports: w.__exports, revealed: w.__revealed };
    });
    expect(result.exports).toHaveLength(1);
    expect(result.exports[0]!.name).toMatch(/\.md$/);
    expect(result.exports[0]!.head).toMatch(/^# /);
    expect(result.exports[0]!.bytes).toBeGreaterThan(40);
    expect(result.revealed[0]).toBe(`/home/me/Downloads/${result.exports[0]!.name}`);
  });
});
