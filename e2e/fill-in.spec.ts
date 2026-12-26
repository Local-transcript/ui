import type { Page } from '@playwright/test';
import type { FakeCore } from './fake-core';
import { expect, test } from './fixtures';
import { installShell, lookCore } from './look-screens';
import { CHANGED_MESSAGE, NOTHING_TO_ADD, TOO_LONG_MESSAGE, UNUSABLE_MESSAGE } from '../src/app/fill-in';

/**
 * Notetaker step C, U4 (plan sections 1, 3 and 7): Fill in notes asks the core
 * (`notes.enhance`) on a press only; an AI outside this computer is warned
 * about first; the owner's lines stay as typed and in order; the AI points
 * are grey under the line they follow, each with Remove / Keep
 * (`notes.setBlock`). Built against the fake core until the core's step C.
 */
type Row = Record<string, unknown>;

const OUTSIDE = { enabled: true, preset: 'custom', baseUrl: 'https://llm.example/v1', completionsPath: '/chat/completions', apiKey: 'k', model: 'big-model', acknowledged: { custom: true } };
const NOTES = 'Budget\nHiring\n\nOffice move';

async function writeNotes(core: FakeCore, id: string, text: string): Promise<void> {
  const n = (await core.call('notes.get', { meetingId: id })) as Row;
  await core.call('notes.save', { meetingId: id, text, baseVersion: n.version });
}

async function fillCore(text = NOTES): Promise<FakeCore> {
  const core = lookCore();
  core.answers.delete('recording.status');
  await writeNotes(core, 'm1', text);
  core.takeEvents();
  return core;
}

async function open(page: Page, core: FakeCore, path = '/#/meeting/m1/notes'): Promise<void> {
  await installShell(page, core, core.subscribe());
  await page.goto(path);
  await expect(field(page)).toHaveValue(/Budget/);
}

const field = (page: Page) => page.getByRole('textbox', { name: 'Your notes' });
const fillButton = (page: Page) => page.getByRole('button', { name: 'Fill in notes' });
const result = (page: Page) => page.getByRole('region', { name: 'Notes with AI points' });
const lines = (page: Page) => result(page).locator('.fill-lines li .fill-text, .fill-lines li.fill-owner');
const enhances = (core: FakeCore): number => core.fillCalls.filter((c) => c.method === 'notes.enhance').length;
const notesText = async (core: FakeCore): Promise<string> => String(((await core.call('notes.get', { meetingId: 'm1' })) as Row).text);

test.describe('U4 Fill in notes', () => {
  test('4a: a local AI: nothing is sent before the press; progress, a read-only field, then the points', async ({ page }) => {
    const core = await fillCore();
    core.fillWait = 1500;
    await open(page, core);
    await expect(fillButton(page)).toBeVisible();
    await expect(page.getByText('Uses llama3.1 on this computer.')).toBeVisible();
    await page.waitForTimeout(500);
    expect(enhances(core)).toBe(0);
    await fillButton(page).click();
    await expect(page.getByRole('status').filter({ hasText: 'Filling in your notes with llama3.1' })).toBeVisible();
    await expect(page.getByRole('progressbar', { name: 'Filling in notes' })).toBeVisible();
    await expect(field(page)).toHaveAttribute('readonly', '');
    await expect(fillButton(page)).toBeDisabled();
    await expect(result(page)).toBeVisible();
    await expect(field(page)).not.toHaveAttribute('readonly', '');
    expect(enhances(core)).toBe(1);
    expect(core.fillCalls[0]!.params).toMatchObject({ meetingId: 'm1', config: { preset: 'ollama', model: 'llama3.1' } });
  });

  test('4a: an AI outside this computer: the warning first; Cancel sends nothing, Yes sends once', async ({ page }) => {
    const core = await fillCore();
    core.settings['llm-config'] = OUTSIDE;
    await open(page, core);
    await fillButton(page).click();
    const ask = page.getByRole('group', { name: 'Your notes and the full transcript are sent to https://llm.example/v1.' });
    await expect(ask).toBeVisible();
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await page.waitForTimeout(300);
    expect(enhances(core)).toBe(0);
    await fillButton(page).click();
    await page.getByRole('button', { name: 'Yes, send' }).click();
    await expect(result(page)).toBeVisible();
    expect(enhances(core)).toBe(1);
    expect(core.fillCalls[0]!.params).toMatchObject({ config: { baseUrl: 'https://llm.example/v1', model: 'big-model' } });
  });

  test('4b: the owner lines stay as typed and in order, with the AI points in grey under theirs', async ({ page }) => {
    const core = await fillCore();
    core.fillReply = [{ after: 0, text: 'The budget was moved to March.' }, { after: 2, text: 'The move is on 3 February.' }, { after: 2, text: 'Ann books the van.' }];
    await open(page, core);
    await fillButton(page).click();
    await expect(lines(page)).toHaveText(['Budget', 'The budget was moved to March.', 'Hiring', 'Office move', 'The move is on 3 February.', 'Ann books the van.']);
    await expect(result(page).getByText('with 3 AI points in grey from llama3.1')).toBeVisible();
    expect(await notesText(core)).toBe(NOTES);
    await expect(field(page)).toHaveValue(NOTES);
    const grey = await result(page).locator('.fill-ai').first().evaluate((e) => getComputedStyle(e).color);
    const owner = await result(page).locator('.fill-owner').first().evaluate((e) => getComputedStyle(e).color);
    expect(grey).not.toBe(owner);
  });

  test('4c: a changed or dropped line: nothing is added and the notes stay as they were', async ({ page }) => {
    const core = await fillCore();
    core.failNext.set('notes.enhance', 'The AI reply could not be used, so nothing was added');
    await open(page, core);
    await fillButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(UNUSABLE_MESSAGE);
    await expect(result(page)).toHaveCount(0);
    expect(await notesText(core)).toBe(NOTES);
    await expect(field(page)).toHaveValue(NOTES);
    // Pressing again works.
    await fillButton(page).click();
    await expect(result(page)).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('4c: notes changed while the AI worked: the plain message, nothing added', async ({ page }) => {
    const core = await fillCore();
    core.fillWait = 800;
    await open(page, core);
    await fillButton(page).click();
    await writeNotes(core, 'm1', `${NOTES}\nFrom the other window`);
    await expect(page.getByRole('alert')).toHaveText(CHANGED_MESSAGE);
    await expect(result(page)).toHaveCount(0);
    await expect(field(page)).toHaveValue(/From the other window/);
  });

  test('4d: Remove and Keep a point; the choice is kept after a reload', async ({ page }) => {
    const core = await fillCore();
    await open(page, core);
    await fillButton(page).click();
    const point = result(page).locator('.fill-ai');
    await page.getByRole('button', { name: 'Remove AI point: The budget was moved to March.' }).click();
    await expect(point).toHaveClass(/removed/);
    await expect(point.locator('s')).toHaveText('The budget was moved to March.');
    expect(core.fillCalls.at(-1)).toMatchObject({ method: 'notes.setBlock', params: { meetingId: 'm1', index: 1, removed: true } });
    expect(await notesText(core)).toBe(NOTES);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Keep AI point: The budget was moved to March.' })).toBeVisible();
    await page.getByRole('button', { name: 'Keep AI point: The budget was moved to March.' }).click();
    await expect(point).not.toHaveClass(/removed/);
    await expect(page.getByRole('button', { name: 'Remove AI point: The budget was moved to March.' })).toBeVisible();
  });

  test('4d: a point whose line was changed moves to the end under AI points', async ({ page }) => {
    const core = await fillCore();
    core.fillReply = [{ after: 0, text: 'Under Budget' }, { after: 1, text: 'Under Hiring' }];
    await open(page, core);
    await fillButton(page).click();
    await expect(lines(page)).toHaveText(['Budget', 'Under Budget', 'Hiring', 'Under Hiring', 'Office move']);
    await writeNotes(core, 'm1', 'Budget 2027\nHiring\nOffice move');
    await expect(page.getByRole('heading', { name: 'AI points' })).toBeVisible();
    await expect(lines(page)).toHaveText(['Budget 2027', 'Hiring', 'Under Hiring', 'Office move', 'Under Budget']);
  });

  test('nothing to add is a normal result', async ({ page }) => {
    const core = await fillCore();
    core.fillReply = 'nothing';
    await open(page, core);
    await fillButton(page).click();
    await expect(page.getByRole('status').filter({ hasText: NOTHING_TO_ADD })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(result(page)).toHaveCount(0);
  });

  test('too long a meeting: the plain size-cap message', async ({ page }) => {
    const core = await fillCore();
    core.failNext.set('notes.enhance', 'This meeting is too long for Fill in notes in this version');
    await open(page, core);
    await fillButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(TOO_LONG_MESSAGE);
    expect(await notesText(core)).toBe(NOTES);
  });

  test('no AI set up: says so and leads to Settings, without a Fill in notes button', async ({ page }) => {
    const core = await fillCore();
    core.settings['llm-config'] = { ...(core.settings['llm-config'] as Row), enabled: false };
    await open(page, core);
    await expect(page.getByText(/Fill in notes needs an AI \(summaries are off\)/)).toBeVisible();
    await expect(fillButton(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Set up AI' }).click();
    await expect(page).toHaveURL(/#\/settings\/summaries/);
    expect(enhances(core)).toBe(0);
  });

  test('a meeting not transcribed yet: transcribe first', async ({ page }) => {
    const core = await fillCore();
    const at = Date.now() - 3_600_000;
    core.put('meetings', { id: 'nt', title: 'Not transcribed', mode: 'dual', createdAt: at, startedAt: at, endedAt: at + 60_000, durationMs: 60_000, audioPath: 'meetings/nt', mimeType: 'audio/wav', transcriptionStatus: 'not_started' });
    await writeNotes(core, 'nt', 'Budget');
    await open(page, core, '/#/meeting/nt/notes');
    await expect(page.getByText('Transcribe the meeting first.')).toBeVisible();
    await expect(fillButton(page)).toHaveCount(0);
  });

  test('an older core: no Fill in notes', async ({ page }) => {
    const core = lookCore();
    core.answers.delete('recording.status');
    core.noNotes = true;
    await installShell(page, core, core.subscribe());
    await page.goto('/#/meeting/m1/notes');
    await expect(page.getByText(/Notes need a newer background part/)).toBeVisible();
    await expect(fillButton(page)).toHaveCount(0);
  });
});
