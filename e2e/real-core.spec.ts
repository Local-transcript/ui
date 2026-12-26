import { expect, test } from './fixtures';
import { execFileSync } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { route } from './helpers';
import { installShell, LTCD, speechWav, TestCore, withSink } from './test-core';

/**
 * The real frontend against a REAL local-transcript-core (`ltcd`): the Tauri
 * boundary is replaced by a page function that speaks the core's socket
 * protocol from Node, exactly what `src-tauri/src/core.rs` forwards. Only
 * runs with `LTCD=<path to ltcd>`; whisper is a fake CLI, data lives in a
 * temp folder (the legacy-import paths point at empty temp folders too).
 *
 * `LT_REAL_RECORD=1` adds a test that records ~4 s from this machine's
 * default microphone through the core (kept in the temp folder, deleted).
 */
test.skip(!LTCD, 'set LTCD=<path to ltcd> to run against a real core');
test.describe.configure({ mode: 'serial' });

let root = '';
let core: TestCore;
let llm: Server | undefined;
const llmRequests: string[] = [];
let llmBase = '';

/** A 4 s 16 kHz mono WAV: speech-like bursts of a falling tone. */
function wav(): Buffer {
  const rate = 16000;
  const n = rate * 4;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const on = Math.floor(t * 3) % 2 === 0 ? 1 : 0.02;
    data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * (220 + 80 * Math.sin(t * 7)) * t) * 9000 * on), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

test.beforeAll(async () => {
  core = await TestCore.start();
  root = core.root;
  // A local OpenAI-compatible assistant; the core (not the page) calls it.
  llm = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      llmRequests.push(`${req.method} ${req.url} ${body}`);
      res.setHeader('content-type', 'application/json');
      // …and a CalDAV calendar.
      if (req.url?.startsWith('/dav/me/')) {
        if (req.method === 'PUT') return void res.writeHead(201).end();
        res.setHeader('content-type', 'text/xml');
        return void res.writeHead(207).end('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"/>');
      }
      // The same server plays GitLab (the core calls it, not the page).
      if (req.url?.startsWith('/api/v4/')) {
        if (req.headers['private-token'] !== 'glpat-test') return void res.writeHead(401).end('{"message":"401"}');
        if (req.url.includes('/members/all')) return void res.end('[]');
        if (req.method === 'POST' && req.url === '/api/v4/projects/team%2Fnotes/issues')
          return void res.writeHead(201).end(JSON.stringify({ iid: 5, web_url: 'https://gitlab.test/team/notes/-/issues/5' }));
        return void res.writeHead(404).end('{"message":"404"}');
      }
      // Fill in notes (core 0.4.0): the AI answers only with `after N:` additions.
      if (body.includes('numbered note lines')) return void res.end(JSON.stringify({ choices: [{ message: { content: 'after 1: Ana ships it on Friday.' } }] }));
      res.end(JSON.stringify({ choices: [{ message: { content: '# TL;DR\nThe core summarized this.\n# Key points\n- Point one\n# Action items\n- Ana: ship it' } }] }));
    });
  });
  await new Promise<void>((r) => llm!.listen(0, '127.0.0.1', () => r()));
  const port = (llm.address() as { port: number }).port;
  llmBase = `http://127.0.0.1:${port}/v1`;
  await core.call('settings.set', {
    key: 'gitlab-config',
    value: { url: `http://127.0.0.1:${port}`, project: 'team/notes', token: 'glpat-test', target: 'wiki', branch: 'main' },
  });
  await core.call('settings.set', {
    key: 'calendar-config',
    value: {
      activeProvider: 'caldav',
      configs: { caldav: { provider: 'caldav', serverUrl: `http://127.0.0.1:${port}/dav/me/`, protocol: 'http', port: '', username: 'me', password: 'pw', token: '', calendarUrl: '', useNtlm: false } },
    },
  });
  await core.call('settings.set', { key: 'llm-config', value: { preset: 'ollama', baseUrl: `http://127.0.0.1:${port}/v1`, completionsPath: '/chat/completions', apiKey: '', model: 'llama3.1' } });
});

test.afterAll(async () => {
  await core?.remove();
  llm?.close();
});

const meetingIdFromUrl = (url: string) => decodeURIComponent(url.split('#/meeting/')[1]?.split('/')[0] ?? '');

test('the old webview data moves into the core; play, transcribe, reopen, delete run there', async ({ page }) => {
  test.setTimeout(120_000);
  page.on('dialog', (d) => void d.accept());
  await installShell(page, core, true);

  // 1. An "old" app: no core. Seed a meeting + transcript + OPFS recording.
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  const audio = wav().toString('base64');
  await page.evaluate(async (wavB64) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open('local-transcribe');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const put = (store: string, value: unknown) =>
      new Promise<void>((res, rej) => {
        const t = db.transaction(store, 'readwrite');
        t.objectStore(store).put(value);
        t.oncomplete = () => res();
        t.onerror = () => rej(t.error);
      });
    const now = Date.now() - 3_600_000;
    await put('meetings', {
      id: 'legacy-1', title: 'Legacy standup', mode: 'mic', createdAt: now, startedAt: now, endedAt: now + 4000,
      durationMs: 4000, audioPath: 'meetings/legacy-1', mimeType: 'audio/wav', transcriptionStatus: 'completed',
    });
    await put('segments', { id: 'legacy-1-seg-0', meetingId: 'legacy-1', sequence: 0, startMs: 0, endMs: 4000, text: 'Old transcript line' });
    await put('kv', { key: 'e2e-legacy-kv', value: { kept: true } });
    db.close();
    const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('meetings', { create: true }))
      .getDirectoryHandle('legacy-1', { create: true });
    const file = await (await dir.getFileHandle('000001.wav', { create: true })).createWritable();
    await file.write(Uint8Array.from(atob(wavB64), (c) => c.charCodeAt(0)));
    await file.close();
    localStorage.setItem('e2e-core', '1');
  }, audio);

  // 2. Same profile, now with the core: the import runs before first render.
  await page.reload();
  await expect(page.getByText('Legacy standup').first()).toBeVisible({ timeout: 15_000 });
  const inCore = (await core.call('db.get', { store: 'meetings', key: 'legacy-1' })).result as { title: string };
  expect(inCore.title).toBe('Legacy standup');
  expect((await core.call('db.getByIndex', { store: 'segments', index: 'by-meeting', key: 'legacy-1' })).result).toHaveLength(1);
  expect((await core.call('db.get', { store: 'kv', key: 'e2e-legacy-kv' })).result).toMatchObject({ value: { kept: true } });
  const tracks = (await core.call('recordings.list', { meetingId: 'legacy-1' })).result as { chunks: string[] }[];
  expect(tracks.flatMap((t) => t.chunks)).toEqual(['000001.wav']);
  expect((await core.call('settings.get', { key: 'migrate.webviewImportedAt' })).result).toBeTruthy();

  // 3. Open it: the transcript comes from the core; Play reads the core's audio.
  await page.getByText('Legacy standup').first().click();
  await expect(page).toHaveURL(/#\/meeting\//);
  expect(meetingIdFromUrl(page.url())).toBe('legacy-1');
  await expect(page.getByText('Old transcript line')).toBeVisible();
  const playback = page.getByRole('region', { name: 'Recording playback' });
  await playback.getByRole('button', { name: 'Play' }).click();
  await expect(playback.getByRole('button', { name: 'Pause' })).toBeVisible({ timeout: 15_000 });
  await playback.getByRole('button', { name: 'Pause' }).click();
  await expect(playback.getByLabel('Playback position')).toHaveText(/\/ 0:04$/);

  // 4. Re-transcribe through the core's engine (fake whisper-cli).
  await page.getByRole('button', { name: 'Re-transcribe' }).click();
  await expect(page.getByText('Hello from the core').first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Old transcript line')).toHaveCount(0);
  const meeting = (await core.call('db.get', { store: 'meetings', key: 'legacy-1' })).result as {
    transcriptionStatus: string;
  };
  expect(meeting.transcriptionStatus).toBe('completed');

  // The core copied the transcript to the meeting folder by itself.
  await expect
    .poll(() => readFile(join(root, 'folders', 'Legacy-standup-legacy-1', 'transcript.txt'), 'utf8').catch(() => ''))
    .toContain('Hello from the core');

  // 4b. Fill in notes (core 0.4.0): the owner's line stays; the core sends it
  // with the transcript to the assistant and places its point, grey, under it.
  await page.getByRole('tab', { name: /Notes/ }).click();
  await expect(page.getByRole('button', { name: 'Summarize with LLM' })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Your notes' }).fill('Ship plan');
  await page.getByRole('button', { name: 'Fill in notes' }).click();
  const filled = page.getByRole('region', { name: 'Notes with AI points' });
  await expect(filled.locator('.fill-ai')).toHaveText(/Ana ships it on Friday\./, { timeout: 15_000 });
  await expect(filled.locator('.fill-owner')).toHaveText(['Ship plan']);
  const enhance = llmRequests.find((r) => r.startsWith('POST /v1/chat/completions') && r.includes('numbered note lines'))!;
  expect(enhance).toContain('Hello from the core');
  expect(enhance).toContain('1: Ship plan');
  const notes = (await core.call('notes.get', { meetingId: 'legacy-1' })).result as { text: string; enhanced: { blocks: { kind: string; text: string }[] } };
  expect(notes.text).toBe('Ship plan');
  expect(notes.enhanced.blocks).toEqual([{ kind: 'owner', text: 'Ship plan' }, { kind: 'ai', text: 'Ana ships it on Friday.' }]);
  // The assistant is on this computer (127.0.0.1): nothing goes in the network log.
  expect((await core.networkLog()).filter((e) => /notes/i.test(e.sent))).toEqual([]);
  await filled.getByRole('button', { name: 'Remove AI point: Ana ships it on Friday.' }).click();
  await expect(filled.getByRole('button', { name: 'Keep AI point: Ana ships it on Friday.' })).toBeVisible();

  // 4c. The core's summary still works (Summarize stays for older cores): it
  // reads the transcript and calls the assistant; the Notes tab shows it read-only.
  await core.call('summary.run', { meetingId: 'legacy-1', config: { preset: 'ollama', baseUrl: llmBase, completionsPath: '/chat/completions', apiKey: '', model: 'llama3.1' } });
  expect(llmRequests.some((r) => r.startsWith('POST /v1/chat/completions') && !r.includes('numbered note lines') && r.includes('Hello from the core'))).toBe(true);
  const summarized = (await core.call('db.get', { store: 'meetings', key: 'legacy-1' })).result as {
    summary: { keyPoints: string[]; actionItems: string[] };
  };
  expect(summarized.summary.keyPoints).toEqual(['Point one']);
  expect(summarized.summary.actionItems).toEqual(['Ana: ship it']);

  // 5. Reopen: still there (from the core, not the webview).
  await page.reload();
  await expect(page.getByText('The core summarized this.')).toBeVisible();

  // 5b. An action item becomes a GitLab issue: the core makes the request,
  // records the issue on the meeting and logs it.
  await route(page, 'ship it', 'GitLab');
  await page.getByRole('tab', { name: /GitLab/ }).click();
  await page.getByRole('button', { name: 'Create 1 issue' }).click();
  await expect(page.getByRole('link', { name: '#5' })).toBeVisible({ timeout: 15_000 });
  const issue = llmRequests.find((r) => r.startsWith('POST /api/v4/projects/team%2Fnotes/issues'))!;
  expect(JSON.parse(issue.slice(issue.indexOf('{')))).toMatchObject({ title: 'ship it', labels: 'local-transcribe,action-item' });
  const withIssue = (await core.call('db.get', { store: 'meetings', key: 'legacy-1' })).result as { gitlabActionIssues: { iid: number }[] };
  expect(withIssue.gitlabActionIssues.map((i) => i.iid)).toEqual([5]);
  const log = ((await core.call('settings.get', {})).result as Record<string, string>)['network-log'];
  expect(JSON.parse(log).filter((e: { why: string }) => e.why.startsWith('Created 1 issue')).length).toBe(1);

  // 5c. The same item becomes a calendar event: the core builds the .ics,
  // sends it to the (local, private-address) CalDAV server and records it.
  await page.getByRole('tab', { name: /Notes/ }).click();
  await route(page, 'ship it', 'Calendar');
  await page.getByRole('tab', { name: /Calendar/ }).click();
  const card = page.getByRole('region', { name: 'Calendar event' });
  await card.getByRole('button', { name: 'Add 1 event' }).click();
  await expect(card.getByRole('list', { name: 'Created calendar events' })).toContainText('ship it', { timeout: 15_000 });
  const put = llmRequests.find((r) => r.startsWith('PUT /dav/me/legacy-1-'))!;
  expect(put).toContain('SUMMARY:ship it');
  const withEvent = (await core.call('db.get', { store: 'meetings', key: 'legacy-1' })).result as { calendarEvents: { item?: string }[] };
  expect(withEvent.calendarEvents.map((e) => e.item)).toEqual(['Ana: ship it']);

  // 6. Delete: gone from the core — record, lines and audio.
  await page.getByRole('tab', { name: /Export/ }).click();
  await page.getByRole('button', { name: 'Delete meeting' }).click();
  await page.getByRole('button', { name: 'Yes, delete' }).click();
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
  expect((await core.call('db.get', { store: 'meetings', key: 'legacy-1' })).result).toBeNull();
  expect((await core.call('db.getByIndex', { store: 'segments', index: 'by-meeting', key: 'legacy-1' })).result).toEqual([]);
  const left = (await core.call('recordings.list', { meetingId: 'legacy-1' })).result as { chunks: string[] }[] | null;
  expect((left ?? []).flatMap((t) => t.chunks)).toEqual([]);

  // 7. The import ran once: a reload does not bring the old meeting back.
  await page.reload();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await page.waitForTimeout(1_000);
  expect((await core.call('db.get', { store: 'meetings', key: 'legacy-1' })).result).toBeNull();
});

test('records through the core and plays it back', async ({ page }) => {
  test.skip(process.env.LT_REAL_RECORD !== '1', 'set LT_REAL_RECORD=1 to record from this machine');
  test.setTimeout(90_000);
  page.on('dialog', (d) => void d.accept());
  await installShell(page, core, true);
  // Transcribe after recording: the core does it on its own after Stop.
  await core.call('settings.set', { key: 'auto-transcribe', value: 'true' });
  await page.goto('/');
  await page.evaluate(() => {
    localStorage.setItem('e2e-core', '1');
  });
  await page.goto('/#/new');
  await page.reload(); // a hash change alone does not restart the app
  await page.locator('#meeting-title').fill('Core recording');
  await page.getByRole('button', { name: '● Start Recording' }).click();
  await expect(page.getByRole('region', { name: 'Recording in progress' })).toBeVisible();
  const status = (await core.call('recording.status', { diagnostics: false })).result as { state?: string };
  expect(JSON.stringify(status)).toMatch(/record/i);
  await page.waitForTimeout(4_000);
  await page.getByRole('button', { name: '■ Stop & save' }).click();
  await page.getByRole('button', { name: 'Yes, stop & save' }).click();
  await expect(page).toHaveURL(/#\/meeting\//);
  const id = meetingIdFromUrl(page.url());
  const tracks = (await core.call('recordings.list', { meetingId: id })).result as { chunks: string[] }[];
  expect(tracks.flatMap((t) => t.chunks).length).toBeGreaterThanOrEqual(1);
  // The audio went straight into the meeting folder while recording.
  const folders = await readdir(join(root, 'folders'));
  const folder = folders.find((f) => f.startsWith('Core-recording-'));
  expect(folder).toBeTruthy();
  expect((await readFile(join(root, 'folders', folder!, 'audio.ogg'))).subarray(0, 4).toString()).toBe('OggS');
  const playback = page.getByRole('region', { name: 'Recording playback' });
  await playback.getByRole('button', { name: 'Play' }).click();
  await expect(playback.getByRole('button', { name: 'Pause' })).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(async () => ((await core.call('db.get', { store: 'meetings', key: id })).result as { transcriptionStatus: string }).transcriptionStatus, { timeout: 30_000 })
    .toBe('completed');
  // (The test machine's microphone may be silent: the run counts, not its text.)
  expect(((await core.call('db.get', { store: 'meetings', key: id })).result as { transcriptSource?: { kind: string } }).transcriptSource?.kind).toBe('file');
  await core.call('settings.set', { key: 'auto-transcribe', value: 'false' });
  await core.call('db.deleteMeeting', { id });
  await core.call('recordings.delete', { meetingId: id });
});

test('transcribes live through the core and keeps the live text', async ({ page }) => {
  test.skip(process.env.LT_REAL_LIVE !== '1', 'set LT_REAL_LIVE=1 (needs PulseAudio/PipeWire: a temporary null sink is the "system sound")');
  test.setTimeout(120_000);
  page.on('dialog', (d) => void d.accept());
  await withSink(async (sink) => {
    const wav = join(root, 'speech.wav');
    await writeFile(wav, speechWav());
    for (const [key, value] of [
      ['live-transcription', 'true'],
      ['live-transcription-model', 'base'],
      ['last-recording-mode', 'device'],
      ['audio-system-output', sink],
    ]) await core.call('settings.set', { key, value });
    await installShell(page, core, true);
    await page.goto('/');
    await page.evaluate(() => localStorage.setItem('e2e-core', '1'));
    await page.goto('/#/new');
    await page.reload();
    await page.locator('#meeting-title').fill('Live core');
    await page.getByRole('button', { name: '● Start Recording' }).click();
    await expect(page.getByRole('region', { name: 'Recording in progress' })).toBeVisible();
    execFileSync('paplay', [`--device=${sink}`, wav]);
    // The core transcribed while recording; the room shows its text.
    await expect(page.getByText('Hello from the core').first()).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: '■ Stop & save' }).click();
    await page.getByRole('button', { name: 'Yes, stop & save' }).click();
    await expect(page).toHaveURL(/#\/meeting\//);
    const id = meetingIdFromUrl(page.url());
    await expect
      .poll(async () => ((await core.call('db.get', { store: 'meetings', key: id })).result as { transcriptionStatus: string }).transcriptionStatus, { timeout: 30_000 })
      .toBe('completed');
    const m = (await core.call('db.get', { store: 'meetings', key: id })).result as { transcriptSource: { kind: string; model: string } };
    expect(m.transcriptSource).toMatchObject({ kind: 'live', model: 'base' });
    await expect(page.getByText('Hello from the core').first()).toBeVisible({ timeout: 15_000 });
    await core.call('settings.set', { key: 'live-transcription', value: 'false' });
    await core.call('db.deleteMeeting', { id });
    await core.call('recordings.delete', { meetingId: id });
  });
});
