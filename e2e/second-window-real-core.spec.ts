import { expect, test } from './fixtures';
import { installShell, LTCD, TestCore } from './test-core';

/**
 * QA 13, bug 1, against a real core (`LTCD=<path to ltcd>`; with
 * `ALSA_CONFIG_PATH` pointing at a null device it records silence, no
 * microphone). The core records for a window that is gone; a new window shows
 * it, never offers to delete it, and its Stop saves the recording whole.
 */
test.skip(!LTCD, 'set LTCD=<path to ltcd> to run against a real core');

test('a window opened while the core records shows the recording, Stop saves it whole, nothing is deleted', async ({ page }) => {
  test.setTimeout(60_000);
  const core = await TestCore.start();
  try {
    const id = 'rejoin-1';
    const at = Date.now();
    // As the starting window left it: the row, then the core recording it.
    await core.call('db.put', {
      store: 'meetings',
      value: {
        id, title: 'Rejoined meeting', mode: 'speaker', createdAt: at, startedAt: at, durationMs: 0, audioPath: `meetings/${id}`,
        mimeType: 'audio/ogg;codecs=opus', transcriptionStatus: 'not_started', unfinished: true,
      },
    });
    await core.call('recording.start', {
      meetingId: id, mode: 'speaker', microphone: null, output: null, mirrorPath: null, live: false, startedAt: at,
    });
    await installShell(page, core);
    await page.goto('/');
    const banner = page.getByRole('region', { name: 'Recording in progress' });
    await expect(banner).toContainText('Rejoined meeting', { timeout: 15_000 });
    await expect(page.getByRole('region', { name: 'Unfinished recording' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Delete' })).toHaveCount(0);
    await expect(banner).toContainText(/00:0[2-9] recorded/);

    await banner.getByRole('button', { name: 'Stop recording' }).click();
    await expect(page).toHaveURL(new RegExp(`#/meeting/${id}`), { timeout: 15_000 });
    const status = (await core.call('recording.status', {})).result as { state: string };
    expect(status.state).toBe('idle');
    const saved = (await core.call('db.get', { store: 'meetings', key: id })).result as Record<string, unknown>;
    expect(saved).toMatchObject({ title: 'Rejoined meeting', unfinished: false });
    expect(saved.endedAt).toEqual(expect.any(Number));
    expect(Number(saved.durationMs)).toBeGreaterThan(1_500);
    const tracks = (await core.call('recordings.list', { meetingId: id })).result as { chunks: string[] }[];
    expect(tracks.flatMap((t) => t.chunks).length).toBeGreaterThanOrEqual(1);
    await page.goto('/#/');
    await expect(page.getByRole('region', { name: 'Unfinished recording' })).toHaveCount(0);
    await expect(banner).toHaveCount(0);
  } finally {
    await core.remove();
  }
});
