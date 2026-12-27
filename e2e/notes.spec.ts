import type { Page } from '@playwright/test';
import type { FakeCore } from './fake-core';
import { expect, test } from './fixtures';
import { installShell, lookCore } from './look-screens';
import { CONFLICT_MESSAGE, DELETED_MESSAGE, MERGE_HEADING, NOTES_MAX_CHARS, OLD_CORE_LINE, TOO_LONG_NOTES_MESSAGE } from '../src/app/notes';

/**
 * Notetaker step A (plan sections 1 and 7): Take notes starts a Call recording
 * with the live draft; the notes field saves itself (1.5 s after typing stops,
 * at the latest 2 s), survives a closed window, and two windows typing keep
 * both texts. The meeting opens on Notes; an older summary is read-only.
 */
type Row = Record<string, unknown>;

/** The look screens' core, recording for real; the live switch off; every recording.start kept. */
function notesCore(): FakeCore & { starts: Row[]; methods: string[] } {
  const core = lookCore() as FakeCore & { starts: Row[]; methods: string[] };
  core.methods = [];
  core.answers.delete('recording.status');
  core.settings['live-transcription'] = 'false';
  core.starts = [];
  const call = core.call.bind(core);
  core.call = async (method: string, params: Row = {}) => {
    if (method === 'recording.start') core.starts.push(params);
    core.methods.push(method);
    return call(method, params);
  };
  return core;
}

async function open(page: Page, core: FakeCore, path = '/#/'): Promise<void> {
  await installShell(page, core, core.subscribe());
  await page.goto(path);
}

/** A meeting the core records for a window that is gone. */
async function recordingElsewhere(core: FakeCore, id = 'rec1', title = 'Design review'): Promise<void> {
  const at = Date.now() - 65_000;
  core.put('meetings', {
    id, title, mode: 'dual', createdAt: at, startedAt: at, durationMs: 0, audioPath: `meetings/${id}`,
    mimeType: 'audio/ogg;codecs=opus', transcriptionStatus: 'not_started', unfinished: true,
  });
  await core.call('recording.start', { meetingId: id, mode: 'dual' });
  core.takeEvents();
}

const field = (page: Page) => page.getByRole('textbox', { name: 'Your notes' });
const notesOf = async (core: FakeCore, id: string): Promise<string> =>
  String(((await core.call('notes.get', { meetingId: id })) as Row).text);
/** Lines with text, without the merge heading. */
const linesOf = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter((l) => l && l !== MERGE_HEADING);

async function append(page: Page, text: string): Promise<void> {
  await field(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

test.describe('U1 Take notes', () => {
  test('1a: starts a Call recording with live text, also with the live switch off', async ({ page }) => {
    const core = notesCore();
    await open(page, core);
    await page.locator('#meeting-title').fill('Design review');
    await page.getByRole('button', { name: '✎ Take notes' }).click();
    await expect(page).toHaveURL(/#\/active/);
    expect(core.starts).toHaveLength(1);
    expect(core.starts[0]).toMatchObject({ mode: 'dual', live: true, liveModel: 'base' });
    // The switch stays as it was.
    expect(core.settings['live-transcription']).toBe('false');
    await expect(page.getByRole('region', { name: 'Notes' })).toBeVisible();
    await expect(field(page)).toBeEditable();
    expect(await core.call('db.get', { store: 'meetings', key: String(core.starts[0]!.meetingId) })).toMatchObject({ title: 'Design review', mode: 'dual' });
  });

  test('1a: Start recording keeps live text off when the switch is off', async ({ page }) => {
    const core = notesCore();
    await open(page, core);
    await page.getByRole('button', { name: /^● Start recording/ }).click();
    await expect(page).toHaveURL(/#\/active/);
    expect(core.starts[0]).toMatchObject({ live: false });
  });

  test('1b: no live model: offers to download base and starts nothing', async ({ page }) => {
    const core = notesCore();
    const models = [{ name: 'base', engine: 'whisper', installed: false, downloadable: true, path: null, sizeBytes: 148e6, accuracy: 2, recommended: true, detail: '' }];
    core.answers.set('models.list', models).set('models.status', { ...(core.answers.get('models.status') as Row), models });
    await open(page, core);
    await page.getByRole('button', { name: '✎ Take notes' }).click();
    const offer = page.getByRole('alert', { name: 'Live speech model' });
    await expect(offer).toContainText('Take notes needs a speech model for the live text.');
    await expect(offer).toContainText('Nothing was recorded yet.');
    expect(core.starts).toHaveLength(0);
    await expect(page).not.toHaveURL(/#\/active/);
    await offer.getByRole('button', { name: 'Download base' }).click();
    // The core fetches the model (the shell would without a core).
    await expect.poll(() => core.methods).toContain('models.download');
    expect(core.starts).toHaveLength(0);
  });

  test('1c: the "starts now" reminder has Take notes, named after the event', async ({ page }) => {
    const core = notesCore();
    const ics = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    const start = new Date(Date.now() + 30_000);
    const end = new Date(Date.now() + 1_800_000);
    core.answers.set('calendar.list', {
      provider: 'caldav',
      raw: `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop><c:calendar-data>BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:now1\nSUMMARY:Roadmap call\nDTSTART:${ics(start)}\nDTEND:${ics(end)}\nLOCATION:https://meet.example/x\nEND:VEVENT\nEND:VCALENDAR</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>`,
    });
    await open(page, core);
    const toast = page.getByRole('status', { name: 'Meeting starting' });
    await expect(toast).toContainText('Roadmap call starts now.', { timeout: 15_000 });
    await toast.getByRole('button', { name: '✎ Take notes' }).click();
    await expect(page).toHaveURL(/#\/active/);
    expect(core.starts[0]).toMatchObject({ mode: 'dual', live: true });
    expect(await core.call('db.get', { store: 'meetings', key: String(core.starts[0]!.meetingId) })).toMatchObject({ title: 'Roadmap call' });
  });

  test('L5: a core without notes hides Take notes and the notes field, with one plain line', async ({ page }) => {
    const core = notesCore();
    core.version = '0.3.1';
    core.noNotes = true;
    await open(page, core);
    await expect(page.getByText(OLD_CORE_LINE).first()).toBeVisible();
    await expect(page.getByRole('button', { name: '✎ Take notes' })).toHaveCount(0);
    await page.goto('/#/meeting/m1/notes');
    await expect(page.getByRole('region', { name: 'Notes' })).toContainText(OLD_CORE_LINE);
    await expect(field(page)).toHaveCount(0);
    expect(core.all).not.toContain('notes.save');
  });

  test('L5: a new version without notes.get is treated as old', async ({ page }) => {
    const core = notesCore();
    core.noNotes = true;
    await open(page, core);
    await expect(page.getByText(OLD_CORE_LINE).first()).toBeVisible();
    await expect(page.getByRole('button', { name: '✎ Take notes' })).toHaveCount(0);
  });
});

test.describe('U2 notes while recording', () => {
  test('2a: typed notes survive closing the window', async ({ browser }) => {
    const core = notesCore();
    await recordingElsewhere(core);
    const first = await browser.newPage();
    await open(first, core);
    await expect(field(first)).toBeEditable();
    await append(first, 'Decide on the launch date\nAsk legal about the logo');
    await first.waitForTimeout(3_000);
    await first.close();
    expect(await notesOf(core, 'rec1')).toBe('Decide on the launch date\nAsk legal about the logo');
    const second = await browser.newPage();
    await open(second, core);
    await expect(field(second)).toHaveValue('Decide on the launch date\nAsk legal about the logo');
    await second.close();
  });

  test('2b: typing nonstop, a window closed abruptly loses at most the last seconds', async ({ browser }) => {
    test.setTimeout(60_000);
    const core = notesCore();
    await recordingElsewhere(core);
    const page = await browser.newPage();
    await open(page, core);
    await expect(field(page)).toBeEditable();
    await field(page).click();
    const typed: Array<{ at: number; text: string }> = [];
    let text = '';
    const until = Date.now() + 10_000;
    for (let n = 0; Date.now() < until; n++) {
      const word = n % 12 === 11 ? '\n' : `w${n} `;
      await page.keyboard.type(word);
      text += word;
      typed.push({ at: Date.now(), text });
      await page.waitForTimeout(60);
    }
    const closedAt = Date.now();
    // Typing never stopped for 1.5 s: only the 2 s rule saved meanwhile.
    expect(core.noteSaves.filter((s) => s.meetingId === 'rec1').length).toBeGreaterThanOrEqual(3);
    await page.close();
    const saved = await notesOf(core, 'rec1');
    const due = [...typed].reverse().find((t) => t.at <= closedAt - 3_000)!;
    expect(saved.startsWith(due.text)).toBe(true);
    expect(text.startsWith(saved)).toBe(true);
  });

  test('2c: two windows typing in turns for 30 s keep every line once', async ({ browser }) => {
    test.setTimeout(90_000);
    const core = notesCore();
    await recordingElsewhere(core);
    const a = await browser.newPage();
    const b = await browser.newPage();
    await open(a, core);
    await open(b, core);
    await expect(field(a)).toBeEditable();
    await expect(field(b)).toBeEditable();
    const lines: string[] = [];
    const until = Date.now() + 30_000;
    for (let n = 0; Date.now() < until; n++) {
      const page = n % 2 ? b : a;
      const line = `${n % 2 ? 'B' : 'A'} point ${n}`;
      await append(page, `${n ? '\n' : ''}${line}`);
      lines.push(line);
      await page.waitForTimeout(2_500);
    }
    await expect.poll(() => notesOf(core, 'rec1'), { timeout: 10_000 }).toContain(lines.at(-1)!);
    const saved = await notesOf(core, 'rec1');
    expect(linesOf(saved).sort()).toEqual([...lines].sort());
    await expect(field(a)).toHaveValue(saved);
    await expect(field(b)).toHaveValue(saved);
    await a.close();
    await b.close();
  });

  test('2c: both windows typing at once keep both texts and say so', async ({ browser }) => {
    const core = notesCore();
    await recordingElsewhere(core);
    await core.call('notes.save', { meetingId: 'rec1', text: 'Agenda', baseVersion: 0 });
    core.takeEvents();
    const a = await browser.newPage();
    const b = await browser.newPage();
    await open(a, core);
    await open(b, core);
    await expect(field(a)).toHaveValue('Agenda');
    await expect(field(b)).toHaveValue('Agenda');
    // Both type before either saved.
    await append(a, '\nFrom the first window');
    await append(b, '\nFrom the second window');
    await expect.poll(() => notesOf(core, 'rec1'), { timeout: 10_000 }).toMatch(/first window[\s\S]*second window|second window[\s\S]*first window/);
    const saved = await notesOf(core, 'rec1');
    expect(linesOf(saved).sort()).toEqual(['Agenda', 'From the first window', 'From the second window']);
    expect(saved).toContain(MERGE_HEADING);
    expect(core.noteSaves.some((s) => s.result === 'conflict')).toBe(true);
    const said = (await a.getByText(CONFLICT_MESSAGE).count()) + (await b.getByText(CONFLICT_MESSAGE).count());
    expect(said).toBe(1);
    await expect(field(a)).toHaveValue(saved);
    await expect(field(b)).toHaveValue(saved);
    await a.close();
    await b.close();
  });

  test('L4: the meeting was deleted in another window: the text stays, saving stops', async ({ page }) => {
    const core = notesCore();
    await open(page, core, '/#/meeting/m1/notes');
    await expect(field(page)).toBeEditable();
    await core.call('meetings.delete', { id: 'm1' });
    await append(page, 'Still mine');
    await expect(page.getByText(DELETED_MESSAGE)).toBeVisible({ timeout: 10_000 });
    await expect(field(page)).toHaveValue('Still mine');
    await expect(page.getByRole('button', { name: 'Copy your notes' })).toBeVisible();
    const saves = core.noteSaves.length;
    await page.waitForTimeout(3_000);
    expect(core.noteSaves.length).toBe(saves);
  });
});

test.describe('Review 1 finding 2: notes over the core limit', () => {
  for (const width of [375, 1180]) {
    test(`${width} px: pasted notes that are too long say so, are not sent, and save once shortened`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      const core = notesCore();
      await open(page, core, '/#/meeting/m1/notes');
      await expect(field(page)).toBeEditable();
      const big = `${'x'.repeat(NOTES_MAX_CHARS)}y`;
      await field(page).fill(big);
      await expect(page.getByText(TOO_LONG_NOTES_MESSAGE)).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: 'Not saved: too long' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Copy your notes' })).toBeVisible();
      await field(page).blur();
      await page.waitForTimeout(4_000);
      expect(core.noteSaves.length).toBe(0);
      await expect(field(page)).toHaveValue(big);
      await page.screenshot({ path: test.info().outputPath('too-long.png') });
      await field(page).press('End');
      await field(page).press('Backspace');
      await expect(page.getByText(TOO_LONG_NOTES_MESSAGE)).toBeHidden({ timeout: 5_000 });
      await expect.poll(async () => (await notesOf(core, 'm1')).length, { timeout: 5_000 }).toBe(NOTES_MAX_CHARS);
      await expect(page.getByRole('button', { name: 'Copy your notes' })).toBeHidden();
    });
  }
});

test.describe('U3 Notes tab', () => {
  test('3a: Stop opens the meeting on Notes, and there is no Summary tab', async ({ page }) => {
    const core = notesCore();
    await open(page, core);
    await page.getByRole('button', { name: '✎ Take notes' }).click();
    await expect(page).toHaveURL(/#\/active/);
    await append(page, 'Ship on Monday');
    await page.getByRole('button', { name: /Stop & save/ }).click();
    await page.getByRole('button', { name: 'Yes, stop & save' }).click();
    await expect(page).toHaveURL(/#\/meeting\/[^/]+\/notes/);
    await expect(page.getByRole('tab', { name: /Notes/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab', { name: /Summary/ })).toHaveCount(0);
    await expect(field(page)).toHaveValue('Ship on Monday');
    expect(await notesOf(core, String(core.starts[0]!.meetingId))).toBe('Ship on Monday');
  });

  test('3a: with the guided wrap-up, Stop opens its Notes step', async ({ page }) => {
    const core = notesCore();
    core.settings['wrapup-prefs'] = JSON.stringify({ guide: true, steps: { calendar: true } });
    await open(page, core);
    await page.getByRole('button', { name: '✎ Take notes' }).click();
    await append(page, 'Owner: Sam');
    await page.getByRole('button', { name: /Stop & save/ }).click();
    await page.getByRole('button', { name: 'Yes, stop & save' }).click();
    await expect(page).toHaveURL(/#\/wrapup\/[^/]+\/summary/);
    const step = page.getByRole('region', { name: 'Notes' }).first();
    await expect(step).toContainText('Notes');
    await expect(field(page)).toHaveValue('Owner: Sam');
    await expect(page.getByRole('navigation', { name: 'Wrap-up steps' })).toContainText('Notes');
    await expect(page.getByRole('navigation', { name: 'Wrap-up steps' })).not.toContainText('Summary');
    // Nothing summarizes by itself.
    expect(core.all.filter((m) => m.startsWith('llm.') || m.includes('summar'))).toEqual([]);
  });

  test('3b: an earlier summary is shown read-only under the notes', async ({ page }) => {
    const core = notesCore();
    await open(page, core, '/#/meeting/m0/summary');
    await expect(page).toHaveURL(/#\/meeting\/m0\/notes/);
    const earlier = page.getByRole('region', { name: 'Earlier summary' });
    await expect(earlier).toContainText('The budget is agreed.');
    await expect(earlier).toContainText('Licences split into two payments');
    for (const name of [/Edit summary/, /Regenerate/, /Summarize/, /Write a summary/, /Write it yourself/]) {
      await expect(page.getByRole('button', { name })).toHaveCount(0);
    }
    await earlier.getByText('The budget is agreed.').dblclick();
    await expect(page.getByRole('textbox', { name: /TL;DR|Summary/i })).toHaveCount(0);
    // Its action items keep their GitLab / calendar choices.
    await expect(earlier.getByRole('region', { name: 'Action items' })).toBeVisible();
    await expect(field(page)).toBeEditable();
    await page.getByRole('button', { name: 'Read the transcript →' }).click();
    await expect(page).toHaveURL(/#\/meeting\/m0\/transcript/);
  });

  test('3b: a meeting with notes or a summary opens on Notes, one without on Transcript', async ({ page }) => {
    const core = notesCore();
    await core.call('notes.save', { meetingId: 'm2', text: 'Ask Sam about the room', baseVersion: 0 });
    await open(page, core, '/#/meeting/m1');
    await expect(page.getByRole('tab', { name: /Transcript/ })).toHaveAttribute('aria-selected', 'true');
    await page.goto('/#/meeting/m2');
    await expect(page.getByRole('tab', { name: /Notes/ })).toHaveAttribute('aria-selected', 'true');
    await expect(field(page)).toHaveValue('Ask Sam about the room');
    await expect(page.getByRole('region', { name: 'Earlier summary' })).toHaveCount(0);
    await page.goto('/#/meeting/m0');
    await expect(page.getByRole('tab', { name: /Notes/ })).toHaveAttribute('aria-selected', 'true');
  });
});
