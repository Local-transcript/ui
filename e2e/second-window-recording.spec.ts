import type { Page } from '@playwright/test';
import type { FakeCore } from './fake-core';
import { expect, test } from './fixtures';
import { installShell, lookCore } from './look-screens';

/**
 * QA 13, bug 1: the core keeps recording after the window that started it is
 * gone (closed, reloaded, replaced by an update). A window opened then must
 * show that recording as running, with a Stop that works, and never offer to
 * delete it. Run against a core with the 0.3.1 refusal and an older one without.
 */
const ACTIVE = 'This meeting is still recording. Stop it first.';
const ALREADY = 'A recording is already running. Stop it on Home first.';
const NO_CHECK = 'Could not check the recording. Try again.';
const banner = (page: Page) => page.getByRole('region', { name: 'Recording in progress' });
const unfinished = (page: Page) => page.getByRole('region', { name: 'Unfinished recording' });

/** A meeting the core records for a window that is gone; its row as the starting window wrote it. */
async function recordingElsewhere(core: FakeCore, id = 'rec1', title = 'Weekly sync'): Promise<void> {
  const at = Date.now() - 65_000;
  core.put('meetings', {
    id, title, mode: 'speaker', createdAt: at, startedAt: at, durationMs: 0, audioPath: `meetings/${id}`,
    mimeType: 'audio/ogg;codecs=opus', transcriptionStatus: 'not_started', unfinished: true,
  });
  await core.call('recording.start', { meetingId: id, mode: 'speaker' });
  core.takeEvents();
}

/** A recording that really was cut off: the core records nothing. */
function cutOff(core: FakeCore, id = 'cut1'): void {
  const at = Date.now() - 3_600_000;
  core.put('meetings', {
    id, title: 'Cut off', mode: 'speaker', createdAt: at, startedAt: at, durationMs: 42_000, audioPath: `meetings/${id}`,
    mimeType: 'audio/ogg;codecs=opus', transcriptionStatus: 'not_started', unfinished: true,
  });
}

/** The look screens' core, recording for real (its fixed recording answer has no meeting). */
function simCore(refusal: boolean): FakeCore {
  const core = lookCore();
  core.answers.delete('recording.status');
  core.refuseWhileRecording = refusal;
  return core;
}

async function open(page: Page, core: FakeCore, path = '/#/'): Promise<void> {
  await installShell(page, core, core.subscribe());
  await page.goto(path);
}

/** Like open, with the core's events held back from this window until release(): it has not heard yet. */
async function openHeld(page: Page, core: FakeCore): Promise<{ hold: () => void; release: () => void }> {
  const take = core.subscribe();
  let held = false;
  await installShell(page, core, () => (held ? [] : take()));
  await page.goto('/#/');
  // The start-up refreshes (two) are over: none of them can see a recording started from here on.
  let last = -1;
  let since = Date.now();
  await expect.poll(() => {
    const n = times(core, 'recording.status');
    if (n !== last) [last, since] = [n, Date.now()];
    return n >= 2 && Date.now() - since >= 1000;
  }, { timeout: 15_000, intervals: [100] }).toBe(true);
  return { hold: () => (held = true), release: () => (held = false) };
}

/** Nothing of the meeting is gone, and the core still records it. */
async function keptRecording(core: FakeCore, id: string): Promise<void> {
  expect(await meeting(core, id)).toMatchObject({ title: 'Cut off' });
  expect(core.all).not.toContain('db.deleteMeeting');
  expect(core.all).not.toContain('recordings.delete');
  expect(core.recordingId()).toBe(id);
}

const times = (core: FakeCore, method: string): number => core.all.filter((m) => m === method).length;
const meeting = (core: FakeCore, id: string) => core.call('db.get', { store: 'meetings', key: id }) as Promise<Record<string, unknown> | null>;

for (const newer of [true, false]) {
  const what = newer ? 'core with the refusal' : 'older core';
  const make = (): FakeCore => simCore(newer);

  test(`${what}: a second window shows the running recording, never Recover or Delete, and Stop saves it whole`, async ({ page }) => {
    const core = make();
    await recordingElsewhere(core);
    await open(page, core);
    await expect(banner(page)).toBeVisible();
    await expect(banner(page)).toContainText('Recording in progress.');
    await expect(banner(page)).toContainText('Weekly sync');
    await expect(banner(page)).toContainText('keeps going in the background');
    // The recorded time follows the core.
    await expect(banner(page)).toContainText(/00:0[2-9] recorded/);
    await expect(unfinished(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Delete' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Recover Recording' })).toHaveCount(0);

    await banner(page).getByRole('button', { name: 'Stop recording' }).click();
    await expect(page).toHaveURL(/#\/meeting\/rec1/);
    expect(times(core, 'recording.stop')).toBe(1);
    expect(core.recordingId()).toBeNull();
    const saved = await meeting(core, 'rec1');
    expect(saved).toMatchObject({ unfinished: false, chunkCount: 1 });
    expect(saved?.endedAt).toEqual(expect.any(Number));
    expect(Number(saved?.durationMs)).toBeGreaterThan(2_000);
    expect(core.all).not.toContain('recordings.delete');
    expect(core.all).not.toContain('db.deleteMeeting');
    await page.goto('/#/');
    await expect(banner(page)).toHaveCount(0);
    await expect(unfinished(page)).toHaveCount(0);
  });

  test(`${what}: Record in the second window says a recording is running and starts nothing`, async ({ page }) => {
    const core = make();
    await recordingElsewhere(core);
    await open(page, core);
    await expect(banner(page)).toBeVisible();
    await page.getByRole('button', { name: /^● Start recording/ }).click();
    await expect(page.getByText(ALREADY)).toBeVisible();
    await expect(page.getByText(/MediaRecorder/)).toHaveCount(0);
    expect(times(core, 'recording.start')).toBe(1);
    expect(core.recordingId()).toBe('rec1');
    expect(core.all).not.toContain('db.deleteMeeting');
    expect(await meeting(core, 'rec1')).toMatchObject({ title: 'Weekly sync' });
  });

  test(`${what}: a real unfinished recording is still deleted from the banner`, async ({ page }) => {
    const core = make();
    cutOff(core);
    await open(page, core);
    await expect(banner(page)).toHaveCount(0);
    await expect(unfinished(page)).toBeVisible();
    await unfinished(page).getByRole('button', { name: 'Delete' }).click();
    await unfinished(page).getByRole('button', { name: 'Yes, delete this audio' }).click();
    await expect(unfinished(page)).toHaveCount(0);
    expect(await meeting(core, 'cut1')).toBeNull();
    expect(core.all).toContain('recordings.delete');
  });

  test(`${what}: a recording that starts elsewhere before Delete is confirmed: the banner goes, nothing is deleted`, async ({ page }) => {
    const core = make();
    cutOff(core, 'rec1');
    const events = await openHeld(page, core);
    await expect(unfinished(page)).toBeVisible();
    events.hold();
    await unfinished(page).getByRole('button', { name: 'Delete' }).click();
    await expect(unfinished(page).getByRole('button', { name: 'Yes, delete this audio' })).toBeVisible();
    // Another window (or `ltc`) starts recording this very meeting; this window hears it before the confirm.
    await core.call('recording.start', { meetingId: 'rec1', mode: 'speaker' });
    core.takeEvents();
    events.release();
    await expect(banner(page)).toContainText('Cut off');
    await expect(unfinished(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Yes, delete this audio' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Delete' })).toHaveCount(0);
    await keptRecording(core, 'rec1');
  });

  test(`${what}: a recording that starts elsewhere unheard, then Delete confirmed: refused, nothing is deleted`, async ({ page }) => {
    const core = make();
    cutOff(core, 'rec1');
    const events = await openHeld(page, core);
    await expect(unfinished(page)).toBeVisible();
    // Another window (or `ltc`) starts recording this very meeting; this window has not heard yet.
    events.hold();
    await core.call('recording.start', { meetingId: 'rec1', mode: 'speaker' });
    core.takeEvents();
    await unfinished(page).getByRole('button', { name: 'Delete' }).click();
    const asked = times(core, 'recording.status');
    await unfinished(page).getByRole('button', { name: 'Yes, delete this audio' }).click();
    // The confirm ran: the window asked the core and refused. Its own refresh then shows the
    // meeting as recording, without Delete (the window still has heard nothing).
    await expect(banner(page)).toContainText('Cut off');
    await expect(unfinished(page)).toHaveCount(0);
    expect(times(core, 'recording.status')).toBeGreaterThan(asked);
    await keptRecording(core, 'rec1');
    events.release();
    await expect(banner(page)).toContainText('Cut off');
    await keptRecording(core, 'rec1');
  });

  test(`${what}: Delete is refused when the core does not answer whether it records`, async ({ page }) => {
    const core = make();
    cutOff(core, 'rec1');
    const events = await openHeld(page, core);
    await expect(unfinished(page)).toBeVisible();
    events.hold();
    await core.call('recording.start', { meetingId: 'rec1', mode: 'speaker' });
    core.takeEvents();
    const answer = core.call.bind(core);
    core.call = async (method, params) => {
      if (method === 'recording.status') throw 'The background part of the app did not answer. Try again.';
      return answer(method, params);
    };
    await unfinished(page).getByRole('button', { name: 'Delete' }).click();
    await unfinished(page).getByRole('button', { name: 'Yes, delete this audio' }).click();
    await expect(unfinished(page).getByRole('alert')).toHaveText(NO_CHECK);
    expect(core.all).not.toContain('recordings.delete');
    expect(core.all).not.toContain('db.deleteMeeting');
    expect(await answer('db.get', { store: 'meetings', key: 'rec1' })).toMatchObject({ title: 'Cut off' });
    expect(core.recordingId()).toBe('rec1');
  });
}

test('core with the refusal: a delete refused while recording shows the message and keeps everything', async ({ page }) => {
  const core = simCore(true);
  cutOff(core, 'rec1');
  await open(page, core);
  await expect(unfinished(page)).toBeVisible();
  await core.call('recording.start', { meetingId: 'rec1', mode: 'speaker' });
  core.takeEvents();
  // The window's own check answers late, from before the start: only the core's refusal is left.
  const answer = core.call.bind(core);
  core.call = async (method, params) => {
    if (method === 'recording.status') return { state: 'idle', meetingId: null, elapsedMs: 0 };
    return answer(method, params);
  };
  await unfinished(page).getByRole('button', { name: 'Delete' }).click();
  await unfinished(page).getByRole('button', { name: 'Yes, delete this audio' }).click();
  await expect(unfinished(page).getByRole('alert')).toHaveText(ACTIVE);
  expect(await answer('db.get', { store: 'meetings', key: 'rec1' })).toMatchObject({ title: 'Cut off' });
  expect(core.all).toContain('recordings.delete');
  expect(core.all).not.toContain('db.deleteMeeting');
  expect(core.recordingId()).toBe('rec1');
});

test('the window reopened while recording (an update, a reload) shows the recording and stops it; nothing is offered for delete', async ({ page }) => {
  const core = simCore(false);
  await open(page, core, '/#/new');
  await page.locator('#meeting-title').fill('Through an update');
  await page.getByRole('button', { name: '● Start Recording' }).click();
  await expect(page.getByRole('button', { name: '■ Stop & save' })).toBeVisible();
  const id = core.recordingId()!;
  // The window goes away and comes back; the core keeps recording.
  await page.goto('/#/');
  await page.reload();
  await expect(banner(page)).toContainText('Through an update');
  await expect(unfinished(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Delete' })).toHaveCount(0);
  await banner(page).getByRole('button', { name: 'Stop recording' }).click();
  await expect(page).toHaveURL(new RegExp(`#/meeting/${id}`));
  expect(await meeting(core, id)).toMatchObject({ title: 'Through an update', unfinished: false });
  expect(times(core, 'recording.stop')).toBe(1);
  expect(core.all).not.toContain('db.deleteMeeting');
  expect(core.all).not.toContain('recordings.delete');
});

test('two windows: the second stops the recording, the first leaves its recording screen with the meeting saved', async ({ browser }) => {
  const core = simCore(true);
  const first = await (await browser.newContext()).newPage();
  const second = await (await browser.newContext()).newPage();
  await open(first, core, '/#/new');
  await first.locator('#meeting-title').fill('Two windows');
  await first.getByRole('button', { name: '● Start Recording' }).click();
  await expect(first.getByRole('button', { name: '■ Stop & save' })).toBeVisible();
  const id = core.recordingId();
  expect(id).toBeTruthy();

  await open(second, core);
  await expect(banner(second)).toContainText('Two windows');
  await expect(unfinished(second)).toHaveCount(0);
  await banner(second).getByRole('button', { name: 'Stop recording' }).click();
  await expect(second).toHaveURL(new RegExp(`#/meeting/${id}`));

  // The first window hears it and leaves the recording screen; nothing is lost or deleted.
  await expect(first).toHaveURL(new RegExp(`#/meeting/${id}`));
  await first.goto('/#/');
  await expect(unfinished(first)).toHaveCount(0);
  await expect(banner(first)).toHaveCount(0);
  const saved = await meeting(core, id!);
  expect(saved).toMatchObject({ title: 'Two windows', unfinished: false });
  expect(saved?.endedAt).toEqual(expect.any(Number));
  expect(times(core, 'recording.stop')).toBe(1);
  expect(core.all).not.toContain('db.deleteMeeting');
  await first.context().close();
  await second.context().close();
});
