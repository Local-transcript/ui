import { existsSync } from 'node:fs';
import { chmod, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { installShell, LTCD, TestCore } from './test-core';

/**
 * Meeting audio goes to a transcription server only after its entry in Network
 * activity is saved. With the real core and its real settings file; the server
 * is a stand-in that counts what reaches it.
 */
const NOT_NOTED = 'Nothing was sent, because it could not be noted in Network activity. Check that you are allowed to open and change your settings file, then try again.';
const AWAY = 'https://stt.example.test';
const HERE = 'http://localhost:9911';

test.skip(!LTCD || !existsSync(LTCD), 'set LTCD=<path to ltcd>');
let core: TestCore;
let file: string;
/** Requests with audio that reached the stand-in server. */
let sent: string[];
/** Runs before the server answers. */
let answering: () => Promise<void> | void;

/** 16 kHz speech-like sound, one burst per `seconds` with a pause after it. */
function sound(bursts: number, seconds = 4): Buffer {
  const rate = 16000;
  const n = bursts * (seconds + 1) * rate;
  const wav = Buffer.alloc(44 + n * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + n * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    if (t % (seconds + 1) < seconds) wav.writeInt16LE(Math.round(9000 * Math.sin(2 * Math.PI * 220 * t) * (0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t))), 44 + i * 2);
  }
  return wav;
}

const put = (key: string, value: unknown) => core.call('settings.set', { key, value });
const serverIs = (baseUrl: string) => put('remote-asr-config', { enabled: true, baseUrl, path: '/api/v1/audio/transcriptions', apiKey: 'sk-e2e', model: '' });
const addAudio = (id: string, wav: Buffer) =>
  core.call('recordings.writeChunk', { request: { meetingId: id, track: '', name: '000000.wav', dataBase64: wav.toString('base64') } });
const audioOf = async (id: string) => (await core.call('recordings.read', { meetingId: id, track: '' })).binary!;
const meeting = async (id: string) => (await core.call('db.get', { store: 'meetings', key: id })).result as { transcriptionStatus: string; transcriptionError?: string };
const entries = async () => (await core.networkLog()).filter((e) => /^(stt\.example\.test|localhost:9911)$/.test(e.host));

const broken = {
  'the settings file cannot be opened': async (on: boolean) => {
    await chmod(file, on ? 0 : 0o600);
  },
  'the settings folder is read-only': async (on: boolean) => {
    await chmod(dirname(file), on ? 0o500 : 0o700);
  },
};
const repair = async () => {
  for (const set of [...Object.values(broken)].reverse()) await set(false);
};

test.beforeEach(async ({ page }) => {
  test.setTimeout(60_000);
  [sent, answering] = [[], () => undefined];
  core = await TestCore.start();
  await put('setup-skipped', 'true');
  await put('wrapup-prefs', JSON.stringify({ guide: false }));
  await put('recording-prefs', JSON.stringify({ consentReminder: false }));
  await serverIs(AWAY);
  const now = Date.now();
  await core.call('db.put', {
    store: 'meetings',
    value: {
      id: 'm1', title: 'Budget talk', createdAt: now, startedAt: now, endedAt: now + 20_000, durationMs: 20_000, status: 'completed', mode: 'microphone',
      audioPath: 'meetings/m1', mimeType: 'audio/wav', transcriptionStatus: 'not_started',
    },
  });
  const dir = join(core.root, 'data');
  file = join(dir, (await readdir(dir, { recursive: true })).find((f) => f.endsWith('settings.enc'))!);
  for (const base of [AWAY, HERE]) {
    await page.route(`${base}/**`, async (route) => {
      const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      sent.push(base);
      const nth = sent.length;
      await answering();
      return route.fulfill({ status: 200, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: `Server heard part ${nth}` }) });
    });
  }
});
test.afterEach(async () => {
  await repair().catch(() => undefined);
  await core.remove();
});

const open = async (page: Page, path: string) => {
  await installShell(page, core);
  await page.goto(path);
};
const reason = (page: Page) => page.getByLabel('Failure reason');
const transcript = (page: Page) => page.locator('.transcript li').first();
const said = (page: Page) => page.getByRole('alert').filter({ hasText: NOT_NOTED });
/** The run is over: it was refused, it failed, or it made a transcript. */
const over = (page: Page) => expect(page.getByRole('alert').or(reason(page)).or(transcript(page)).first()).toBeVisible({ timeout: 20_000 });

for (const [what, breakIt] of Object.entries(broken)) {
  test(`${what}: Transcribe sends nothing and says why; after the repair the same button works`, async ({ page }) => {
    const wav = sound(3);
    await addAudio('m1', wav);
    await open(page, '/#/meeting/m1');
    const start = page.getByRole('button', { name: 'Transcribe', exact: true });
    await expect(start).toBeVisible();
    await breakIt(true);
    await start.click();
    await over(page);
    expect(sent, 'after Transcribe').toHaveLength(0);
    await expect(page.getByText(NOT_NOTED)).toHaveCount(1);
    await start.click();
    await page.waitForTimeout(1_000);
    expect(sent, 'after the second try').toHaveLength(0);
    await expect(page.getByText(NOT_NOTED)).toHaveCount(1);

    await breakIt(false);
    expect((await audioOf('m1')).equals(wav)).toBe(true);
    expect((await meeting('m1')).transcriptionStatus).toBe('not_started');
    expect(await entries()).toEqual([]);
    let noted = -1;
    answering = async () => void (noted = (await entries()).length);
    await start.click();
    await expect(transcript(page)).toContainText('Server heard part');
    await expect(said(page)).toHaveCount(0);
    expect(noted, 'the entry is there when the audio arrives').toBe(1);
    expect(await entries()).toMatchObject([{ host: 'stt.example.test', why: 'Transcribed "Budget talk" on the transcription server' }]);
    expect((await meeting('m1')).transcriptionStatus).toBe('completed');
  });

  test(`${what}: Retry sends nothing and says why; after the repair it works`, async ({ page }) => {
    await core.call('db.patch', { store: 'meetings', key: 'm1', patch: { transcriptionStatus: 'failed', transcriptionError: 'Server was off' } });
    await addAudio('m1', sound(3));
    await open(page, '/#/meeting/m1');
    await expect(reason(page)).toHaveText('Reason: Server was off');
    await breakIt(true);
    await page.getByRole('button', { name: 'Retry' }).click();
    await page.waitForTimeout(1_500);
    expect(sent).toHaveLength(0);
    await expect(said(page)).toHaveCount(1);
    await expect(reason(page)).toHaveText('Reason: Server was off');
    await breakIt(false);
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(transcript(page)).toContainText('Server heard part');
    expect(await entries()).toHaveLength(1);
  });

  test(`${what}: Transcribe in the list on Home sends nothing and says why`, async ({ page }) => {
    await addAudio('m1', sound(3));
    await open(page, '/#/');
    const start = page.getByRole('button', { name: 'Transcribe', exact: true });
    await expect(start).toBeVisible();
    await breakIt(true);
    await start.click();
    await page.waitForTimeout(1_500);
    expect(sent).toHaveLength(0);
    await expect(said(page)).toHaveCount(1);
  });

  test(`${what}: Test connection sends nothing and says why`, async ({ page }) => {
    await open(page, '/#/settings/models');
    const card = page.getByRole('region', { name: 'Transcription server' });
    await expect(card.getByLabel('Server address')).toHaveValue(AWAY);
    await breakIt(true);
    await card.getByRole('button', { name: 'Test connection' }).click();
    await expect(card.getByRole('status')).toBeVisible();
    expect(sent).toHaveLength(0);
    await expect(page.getByText(NOT_NOTED)).toHaveCount(1);
    await breakIt(false);
    await card.getByRole('button', { name: 'Test connection' }).click();
    await expect(card.getByRole('status')).toHaveText('Transcription server answered.');
    expect(sent).toHaveLength(1);
    expect(await entries()).toMatchObject([{ why: 'Tested the transcription server' }]);
  });

  test(`${what}: transcription after Stop sends nothing and says why`, async ({ page }) => {
    await put('auto-transcribe', 'true');
    // Everything is the real core's except the microphone.
    let id = '';
    let stopped = false;
    const real = core.call.bind(core);
    core.call = async (method, params, binary) => {
      const p = (params ?? {}) as { meetingId?: string; key?: string };
      if (method === 'recording.devices') return { result: { host: 'Fake', inputs: [{ id: 'mic', name: 'USB Mic', isDefault: true }], outputs: [], systemAudio: true } };
      if (method === 'recording.start') {
        id = p.meetingId!;
        return { result: { mimeType: 'audio/wav', inputs: ['USB Mic'] } };
      }
      if (method === 'recording.status') return { result: { state: 'recording', elapsedMs: 5000, chunks: 1, unsavedChunks: 0, levels: [-24], mirrorOk: true } };
      if (method === 'recording.stop') {
        await addAudio(id, sound(3));
        stopped = true;
        return { result: { mimeType: 'audio/wav', durationMs: 5000, chunkCount: 1, unsavedChunks: 0, mirrorOk: true, diagnostics: { inputs: [], events: [] } } };
      }
      // The recording is saved by now; the trouble starts with the entry.
      if (stopped && p.key === 'network-log') {
        stopped = false;
        await breakIt(true);
      }
      return real(method, params, binary);
    };
    await open(page, '/#/new');
    await page.locator('#meeting-title').fill('After Stop');
    await page.getByRole('button', { name: '● Start Recording' }).click();
    await page.getByRole('button', { name: '■ Stop & save' }).click();
    await page.getByRole('button', { name: 'Yes, stop & save' }).click();
    await expect(page).toHaveURL(/#\/meeting\//);
    await over(page);
    await page.waitForTimeout(500);
    expect(sent).toHaveLength(0);
    await expect(said(page)).toHaveCount(1);
    await breakIt(false);
    expect((await audioOf(id)).equals(sound(3))).toBe(true);
    await page.getByRole('button', { name: 'Transcribe', exact: true }).click();
    await expect(transcript(page)).toContainText('Server heard part');
    expect(await entries()).toHaveLength(1);
  });
}

test('a server on this computer is still used without an entry', async ({ page }) => {
  await serverIs(HERE);
  await addAudio('m1', sound(3));
  await open(page, '/#/meeting/m1');
  const start = page.getByRole('button', { name: 'Transcribe', exact: true });
  await expect(start).toBeVisible();
  await broken['the settings file cannot be opened'](true);
  await start.click();
  await expect(transcript(page)).toContainText('Server heard part');
  await expect(said(page)).toHaveCount(0);
});

/** One entry stands for one run: it says where the speech of that meeting goes, and it is saved before the first piece. */
for (const [what, breakIt] of Object.entries(broken)) {
  test(`${what} after the first piece: that run goes on under its entry, the next one sends nothing`, async ({ page }) => {
    await addAudio('m1', sound(40));
    await open(page, '/#/meeting/m1');
    answering = async () => {
      if (sent.length === 1) await breakIt(true);
    };
    await page.getByRole('button', { name: 'Transcribe', exact: true }).click();
    await over(page);
    const first = sent.length;
    expect(first).toBeGreaterThan(3); // more than are sent at once
    await breakIt(false);
    expect(await entries()).toHaveLength(1);
    await breakIt(true);

    // In a read-only folder the transcript could not be saved either, and Retry is offered.
    const noTranscript = await reason(page).isVisible();
    expect(noTranscript).toBe(what === 'the settings folder is read-only');
    const again = async () => {
      if (noTranscript) return page.getByRole('button', { name: 'Retry' }).click();
      return page.getByRole('button', { name: 'Re-transcribe' }).click();
    };
    await again();
    await page.waitForTimeout(1_500);
    expect(sent.length - first, 'the next run').toBe(0);
    await expect(said(page)).toHaveCount(1);

    await breakIt(false);
    await again();
    await expect.poll(() => sent.length, { timeout: 20_000 }).toBe(2 * first);
    await expect.poll(async () => (await meeting('m1')).transcriptionStatus).toBe('completed');
    expect(await entries()).toHaveLength(2);
  });
}

test('while the entry is being saved nothing is sent, and Cancel stops it', async ({ page }) => {
  await addAudio('m1', sound(3));
  let save!: () => void;
  const saving = new Promise<void>((done) => (save = done));
  const real = core.call.bind(core);
  core.call = async (method, params, binary) => {
    if (method === 'settings.set' && (params as { key: string }).key === 'network-log') await saving;
    return real(method, params, binary);
  };
  await open(page, '/#/meeting/m1');
  const start = page.getByRole('button', { name: 'Transcribe', exact: true });
  await start.click();
  await page.waitForTimeout(1_500);
  expect(sent).toHaveLength(0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  save();
  await expect(start).toBeVisible();
  await page.waitForTimeout(500);
  expect(sent).toHaveLength(0);
  await start.click();
  await expect(transcript(page)).toContainText('Server heard part');
});

test('a request made by the core has its entry from the core alone: GitLab projects, a test summary', async ({ page }) => {
  // Addresses that do not exist: the entry comes before the request.
  await put('gitlab-config', { url: 'https://git.invalid', project: 'team/notes', token: 't' });
  await put('llm-config', { enabled: true, preset: 'custom', baseUrl: 'https://llm.invalid/v1', apiKey: 'k', model: 'm', acknowledged: { custom: true } });
  const { result } = await core.call('db.get', { store: 'meetings', key: 'm1' });
  await core.call('db.put', { store: 'meetings', value: { ...(result as object), transcriptionStatus: 'completed' } });
  const why = async (host: string) => (await core.networkLog()).filter((e) => e.host === host).map((e) => e.why);
  await open(page, '/#/settings/integrations');
  await page.getByRole('button', { name: 'Load my projects & groups' }).click();
  await expect(page.locator('.warn[role=alert]').first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300); // time for an entry that must not come
  expect(await why('git.invalid')).toEqual(['Listed GitLab groups']);
  await page.goto('/#/settings/summaries');
  await page.getByRole('button', { name: 'Test on "Budget talk"' }).click();
  await expect(page.getByLabel('Test summary')).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  expect(await why('llm.invalid')).toHaveLength(1);
});
