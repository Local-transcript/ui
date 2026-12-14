import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { route } from './helpers';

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
const LTCD = process.env.LTCD;
test.skip(!LTCD, 'set LTCD=<path to ltcd> to run against a real core');
test.describe.configure({ mode: 'serial' });

class CoreClient {
  private buf = Buffer.alloc(0);
  private next = 1;
  private waiting = new Map<number, (f: { header: Record<string, unknown>; binary?: Buffer }) => void>();
  constructor(private sock: Socket) {
    sock.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.drain();
    });
  }
  static open(path: string): Promise<CoreClient> {
    return new Promise((res, rej) => {
      const s = connect(path, () => res(new CoreClient(s)));
      s.once('error', rej);
    });
  }
  private drain() {
    for (;;) {
      const nl = this.buf.indexOf(10);
      if (nl < 0) return;
      const header = JSON.parse(this.buf.subarray(0, nl).toString('utf8')) as Record<string, unknown>;
      const len = typeof header.binary === 'number' ? header.binary : 0;
      if (this.buf.length < nl + 1 + len) return;
      const binary = len ? Buffer.from(this.buf.subarray(nl + 1, nl + 1 + len)) : undefined;
      this.buf = this.buf.subarray(nl + 1 + len);
      const cb = this.waiting.get(header.id as number);
      if (cb) {
        this.waiting.delete(header.id as number);
        cb({ header, binary });
      }
    }
  }
  call(method: string, params: unknown = {}, binary?: Buffer): Promise<{ result: unknown; binary?: Buffer }> {
    const id = this.next++;
    const header: Record<string, unknown> = { jsonrpc: '2.0', id, method, params };
    if (binary) header.binary = binary.length;
    return new Promise((res, rej) => {
      this.waiting.set(id, (f) => {
        if (f.header.error) rej(new Error((f.header.error as { message: string }).message));
        else res({ result: f.header.result ?? null, binary: f.binary });
      });
      this.sock.write(JSON.stringify(header) + '\n');
      if (binary) this.sock.write(binary);
    });
  }
  close() {
    this.sock.destroy();
  }
}

let root = '';
let daemon: ChildProcess | undefined;
let core: CoreClient;
let llm: Server | undefined;
const llmRequests: string[] = [];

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
  root = await mkdtemp(join(tmpdir(), 'lt-real-core-'));
  const cli = join(root, 'whisper-cli');
  // Answers every window with one line (whisper.cpp's -oj JSON).
  await writeFile(
    cli,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo fake; exit 0; fi\n' +
      'while [ $# -gt 0 ]; do [ "$1" = -of ] && base="$2"; shift; done\n' +
      'printf \'{"transcription":[{"offsets":{"from":0,"to":1500},"text":" Hello from the core"}]}\' > "$base.json"\n',
  );
  await chmod(cli, 0o755);
  await mkdir(join(root, 'models'), { recursive: true });
  await writeFile(join(root, 'models', 'ggml-base.bin'), 'fake model');
  for (const d of ['legacy-data', 'legacy-config']) await mkdir(join(root, d), { recursive: true });
  const env = {
    ...process.env,
    LTC_SOCKET: join(root, 'core.sock'),
    LTC_DATA_DIR: join(root, 'data'),
    LTC_MODELS_DIR: join(root, 'models'),
    WHISPER_CLI_PATH: cli,
    LT_LEGACY_DATA_DIR: join(root, 'legacy-data'),
    LT_LEGACY_CONFIG_DIR: join(root, 'legacy-config'),
    LTC_MIRROR_DIR: join(root, 'folders'),
  };
  daemon = spawn(LTCD!, [], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 50 && !core; i++) {
    await new Promise((r) => setTimeout(r, 100));
    core = await CoreClient.open(join(root, 'core.sock')).catch(() => undefined as unknown as CoreClient);
  }
  expect(core, 'ltcd did not start').toBeTruthy();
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
      res.end(JSON.stringify({ choices: [{ message: { content: '# TL;DR\nThe core summarized this.\n# Key points\n- Point one\n# Action items\n- Ana: ship it' } }] }));
    });
  });
  await new Promise<void>((r) => llm!.listen(0, '127.0.0.1', () => r()));
  const port = (llm.address() as { port: number }).port;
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
  await core?.call('core.shutdown', { whenIdle: false }).catch(() => undefined);
  core?.close();
  daemon?.kill();
  llm?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

/** The desktop shell, minus Rust: `core_call(_raw)` go to the real core. */
async function installShell(page: Page) {
  await page.exposeFunction('__core', async (method: string, params: unknown, body: string | null) => {
    const r = await core.call(method, params ?? {}, body ? Buffer.from(body, 'base64') : undefined);
    return { result: r.result, binary: r.binary ? r.binary.toString('base64') : null };
  });
  await page.addInitScript((storageDir) => {
    type Reply = { result: unknown; binary: string | null };
    const w = window as unknown as {
      __core: (m: string, p: unknown, b: string | null) => Promise<Reply>;
      __TAURI_INTERNALS__: unknown;
    };
    const b64 = (u: Uint8Array) => {
      let s = '';
      for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
      return btoa(s);
    };
    const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;
    // Before the core is "installed", behave like an old shell (no core_call).
    const coreOn = localStorage.getItem('e2e-core') === '1';
    w.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args?: unknown, opts?: { headers?: Record<string, string> }) => {
        if (cmd === 'core_call' && coreOn) {
          const a = args as { method: string; params?: unknown };
          return (await w.__core(a.method, a.params ?? {}, null)).result;
        }
        if (cmd === 'core_call_raw' && coreOn) {
          const h = opts?.headers ?? {};
          const params = JSON.parse(decodeURIComponent(h['x-params'] ?? '%7B%7D')) as unknown;
          const body = args instanceof Uint8Array && args.length ? b64(args) : null;
          const r = await w.__core(h['x-method']!, params, body);
          return r.binary !== null ? bytes(r.binary) : new TextEncoder().encode(JSON.stringify(r.result)).buffer;
        }
        if (cmd === 'core_call' || cmd === 'core_call_raw') throw new Error(`unknown command ${cmd}`);
        if (cmd === 'native_storage_dir') return storageDir;
        if (cmd === 'native_save_file' || cmd === 'native_storage_file_size') return null;
        if (cmd === 'native_system_audio_status') return { available: false };
        return null;
      },
    };
  }, join(root, 'Documents'));
}

const meetingIdFromUrl = (url: string) => decodeURIComponent(url.split('#/meeting/')[1]?.split('/')[0] ?? '');

test('the old webview data moves into the core; play, transcribe, reopen, delete run there', async ({ page }) => {
  test.setTimeout(120_000);
  page.on('dialog', (d) => void d.accept());
  await installShell(page);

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

  // 4b. Summarize: the core reads the transcript and calls the assistant.
  await page.getByRole('tab', { name: /Summary/ }).click();
  await page.getByRole('button', { name: 'Summarize with LLM' }).click();
  await expect(page.getByText('The core summarized this.')).toBeVisible({ timeout: 15_000 });
  expect(llmRequests.some((r) => r.startsWith('POST /v1/chat/completions') && r.includes('Hello from the core'))).toBe(true);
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
  await page.getByRole('tab', { name: /Summary/ }).click();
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
  await installShell(page);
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

/** A 48 kHz mono WAV: three 1.5 s speech-like bursts (syllable-rate envelope) between pauses. */
function speechWav(): Buffer {
  const rate = 48000;
  const samples: number[] = [];
  for (const on of [0, 1, 0, 1, 0, 1, 0]) {
    for (let i = 0; i < rate * 1.5; i++) {
      const t = i / rate;
      samples.push(on ? Math.sin(2 * Math.PI * 220 * t) * 0.3 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t)) : 0);
    }
  }
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(Math.round(v * 32767), i * 2));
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

test('transcribes live through the core and keeps the live text', async ({ page }) => {
  test.skip(process.env.LT_REAL_LIVE !== '1', 'set LT_REAL_LIVE=1 (needs PulseAudio/PipeWire: a temporary null sink is the "system sound")');
  test.setTimeout(120_000);
  page.on('dialog', (d) => void d.accept());
  const sink = 'ltc_e2e_live';
  const module = execFileSync('pactl', ['load-module', 'module-null-sink', `sink_name=${sink}`, `sink_properties=device.description=${sink}`]).toString().trim();
  try {
    const wav = join(root, 'speech.wav');
    await writeFile(wav, speechWav());
    for (const [key, value] of [
      ['live-transcription', 'true'],
      ['live-transcription-model', 'base'],
      ['last-recording-mode', 'device'],
      ['audio-system-output', sink],
    ]) await core.call('settings.set', { key, value });
    await installShell(page);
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
  } finally {
    execFileSync('pactl', ['unload-module', module]);
  }
});
