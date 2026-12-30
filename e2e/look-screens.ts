import type { Page } from '@playwright/test';
import { nav, panel } from './chat-page';
import { FakeCore } from './fake-core';
import { fromAppearance, NIGHT_LOOK, STANDARD_LOOK, type Look } from '../src/app/look';
import { PRESETS } from '../src/app/theme';

/**
 * Every screen of the app with something on it, on a simulated core and at a
 * fixed time, so that a look can be measured or compared picture by picture.
 * All names, meetings and addresses are invented. Used by look.spec.ts.
 */
export const NOW = Date.parse('2026-12-23T10:12:00+01:00');
const DAY = 86_400_000;

const MEETINGS: [title: string, daysAgo: number, seconds: number, status: string, mode: string][] = [
  ['Budget review with finance', 0.05, 2843, 'completed', 'dual'],
  ['Weekly planning', 1, 1912, 'completed', 'speaker'],
  ['Customer call: onboarding', 1.2, 2476, 'completed', 'dual'],
  ['Design walkthrough', 5, 3310, 'not_started', 'device'],
  ['Hiring sync', 6.1, 1504, 'completed', 'speaker'],
  ['Incident follow-up', 8, 1120, 'failed', 'dual'],
];
const LINES = [
  'Thanks for joining. Three topics today: the budget, the hiring plan and the move to the new office.',
  'The first draft came in a little above last year, mostly because of the new licences.',
  'Can we split the licences into two payments? That would keep the first quarter flat.',
  'Yes. I will ask the supplier today and send the answer to everyone by Friday.',
  'Then let us agree on the plan as it stands and look at the numbers again in January.',
];
const ITEMS = ['Alex: ask the supplier about two payments by Friday', 'Sam: update the numbers for January', 'Book the room for the next review'];
const MODELS = [['tiny', 78, true], ['base', 148, true], ['small', 488, false], ['medium', 1530, false], ['large-v3-turbo', 1620, false]] as const;

/**
 * A look like the one a real agent made: white brand on a near-black page. Grey
 * that reads well on the page does not read on the brand colour, so a small text
 * that keeps its own colour under the mouse shows up here at once.
 */
export const QUIET: Look = {
  ...STANDARD_LOOK, base: 'dark', caps: false, corners: 14, dots: false, frame: 1, spacing: 1.1,
  fonts: { text: 'system', titles: 'system' }, shadow: { kind: 'none', depth: 0, color: '#000000' },
  colors: {
    accent: '#e6e6e6', bar: '#0a0a0a', barMark: '#ffffff', brand: '#ffffff', button: '#f2f2f2', dots: '#3a3a3a', dotsQuiet: '#222222',
    faint: '#8c8c8c', field: '#171717', fieldLine: '#333333', line: '#262626', link: '#9ecbff', muted: '#a3a3a3', onAccent: '#0a0a0a',
    onBar: '#ededed', onBarSoft: '#a3a3a3', onBrand: '#0a0a0a', onButton: '#0a0a0a', onSelected: '#ffffff', page: '#0a0a0a', panel: '#1a1a1a',
    rule: '#1f1f1f', selected: '#262626', surface: '#141414', text: '#ededed', wash: '#121212',
  },
};

export function lookCore(): FakeCore {
  const core = new FakeCore();
  core.lookState = { look: { ...NIGHT_LOOK }, name: 'Night', id: 'night', rev: 1 };
  core.lookEntries = [
    { id: 'standard', name: 'Standard look', readyMade: true, look: { ...STANDARD_LOOK } },
    { id: 'night', name: 'Night', readyMade: true, look: { ...NIGHT_LOOK } },
    ...PRESETS.slice(1).map((preset) => ({
      id: preset.name.toLowerCase(), name: preset.name, readyMade: true,
      look: { ...fromAppearance({ brand: preset.brand, accent: preset.accent, depth: 1, halftone: true, motion: true }) },
    })),
  ];
  MEETINGS.forEach(([title, ago, seconds, status, mode], i) => {
    const id = `m${i}`;
    const at = NOW - ago * DAY;
    core.put('meetings', {
      id, title, mode, createdAt: at, startedAt: at, endedAt: at + seconds * 1000, durationMs: seconds * 1000,
      audioPath: `meetings/${id}`, mimeType: 'audio/wav', transcriptionStatus: status,
      ...(status === 'failed' ? { transcriptionError: 'The model could not be read.' } : {}),
      ...(i === 0 ? {
        moments: [{ id: 'a', atMs: 372_000, label: 'Decision: two payments' }],
        agenda: { items: [{ id: 'g1', title: 'Budget', minutes: 20, owner: 'Alex' }, { id: 'g2', title: 'Hiring', minutes: 10 }], updatedAt: at },
        participants: [{ name: 'Alex Example', email: 'alex@example.com', source: 'manual' }, { name: 'Sam Example', source: 'manual' }],
        summary: {
          text: 'The budget is agreed. Licences are paid in two parts, and the numbers are checked again in January.',
          keyPoints: ['Budget is slightly above last year', 'Licences split into two payments'], actionItems: ITEMS,
          decisions: ['Pay the licences in two parts'], openQuestions: ['Who books the new office?'], model: 'llama3.1', createdAt: at,
        },
        wrapUp: { steps: { summary: 'done' }, routes: { [ITEMS[0]!]: { gitlab: true, calendar: true }, [ITEMS[1]!]: { gitlab: true, calendar: false } }, updatedAt: at },
        gitlabActionIssues: [{ item: ITEMS[1], url: 'https://gitlab.example/team/notes/-/issues/7', iid: 7, createdAt: at }],
      } : {}),
    });
    if (status === 'completed') LINES.forEach((text, k) => core.put('segments', {
      id: `${id}-${k}`, meetingId: id, sequence: k, startMs: k * 62_000 + 4_000, endMs: k * 62_000 + 58_000, text, speaker: k % 2 ? 'Others' : 'Me',
    }));
  });
  Object.assign(core.settings, {
    'setup-skipped': 'true',
    'wrapup-prefs': JSON.stringify({ guide: false, steps: { calendar: true } }),
    'llm-config': { preset: 'ollama', baseUrl: 'http://localhost:11434/v1', completionsPath: '/chat/completions', apiKey: '', model: 'llama3.1' },
    'gitlab-config': { url: 'https://gitlab.example', project: 'team/notes', token: 'x', target: 'issue', branch: 'main', labels: 'meeting' },
    'calendar-config': {
      provider: 'caldav', serverUrl: 'https://cal.example/dav/me/', protocol: 'https', port: '', username: 'me', password: 'x', token: '',
      calendarUrl: '', useNtlm: false,
    },
  });
  const events = [
    ['Team stand-up', '20261223T100000Z', '20261223T101500Z', 'https://meet.google.com/abc'],
    ['Supplier call', '20261223T130000Z', '20261223T140000Z', 'Room 2'],
    ['Year-end lunch', '20261224T110000Z', '20261224T123000Z', ''],
  ].map(([title, start, end, where], i) => `BEGIN:VEVENT\nUID:e${i}\nSUMMARY:${title}\nDTSTART:${start}\nDTEND:${end}\nLOCATION:${where}\nEND:VEVENT`);
  core.answers.set('calendar.list', { provider: 'caldav', raw: `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop><c:calendar-data>BEGIN:VCALENDAR\n${events.join('\n')}\nEND:VCALENDAR</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>` });
  const models = MODELS.map(([name, mb, installed]) => ({
    name, engine: 'whisper', installed, downloadable: true, path: installed ? `/models/${name}.bin` : null, sizeBytes: mb * 1e6, accuracy: 3,
    recommended: name === 'base', detail: 'Runs on this computer.',
  }));
  core.answers.set('models.list', models).set('models.status', {
    available: true, backend: 'whisper-cli', binaryPath: '/lt-whisper', version: '1.7', engines: ['whisper'], acceleration: null, modelDir: '/models',
    installHint: null, bundled: true, recommendedModel: 'base', gpu: { available: false, active: false, backend: null, devices: [], hint: null }, models,
  });
  core.answers.set('storage.usage', { audioBytes: 2.4e9, modelBytes: 9e8, textBytes: 4e6, freeBytes: 6e10, folder: '/tmp/Local Transcribe' });
  core.answers.set('recording.status', { state: 'recording', elapsedMs: 1_458_000, chunks: 1, unsavedChunks: 0, levels: [-18], mirrorOk: true });
  core.answers.set('recording.monitorPoll', [0.4]);
  core.answers.set('diarize.status', { available: true, dir: '/models' });
  core.addChat('Older question', 'What can you do here?', 'I can answer questions about the app.');
  core.addChat('Make it calm', 'Make the app calm, with rounded corners.', 'Done. Use Undo if you want the earlier look back.');
  for (const chat of core.chats) Object.assign(chat, { createdAt: NOW - DAY, updatedAt: NOW - DAY });
  return core;
}

/** The desktop shell's bridge to a simulated core. Recordings are a short tone. */
export async function installShell(page: Page, core: FakeCore, events: () => unknown[] = () => core.takeEvents()): Promise<void> {
  await page.exposeFunction('__core', (method: string, params: Record<string, unknown>) =>
    core.call(method, params).then((result) => ({ result }), (error: unknown) => ({ error: String(error) })));
  await page.exposeFunction('__pollCoreEvents', events);
  await page.addInitScript(() => {
    const w = window as unknown as { __core: (m: string, p: unknown) => Promise<{ result?: unknown; error?: string }>; __pollCoreEvents: () => Promise<unknown>; __TAURI_INTERNALS__: unknown };
    const tone = (seconds: number): ArrayBuffer => {
      const rate = 8000;
      const n = rate * seconds;
      const v = new DataView(new ArrayBuffer(44 + n * 2));
      const word = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
      word(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); word(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); word(36, 'data'); v.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin(i / 8) * 12000 * Math.abs(Math.sin(i / 6000)), true);
      return v.buffer;
    };
    w.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args?: { method: string; params?: unknown }, options?: { headers?: Record<string, string> }) => {
        if (cmd === 'core_events_start') return undefined;
        if (cmd === 'core_events_poll') return w.__pollCoreEvents();
        if (cmd === 'core_call_raw') return options?.headers?.['x-method'] === 'recordings.read' ? tone(4) : new ArrayBuffer(0);
        if (cmd === 'native_system_info') return { os: 'linux', osVersion: '1', arch: 'x86_64', cpus: 8, memoryBytes: 16e9, freeDiskBytes: 6e10, appVersion: '1.0.0' };
        if (cmd === 'native_logs') return ['10:12:00 started', '10:12:01 core ready'];
        // Desktop exports: the shell writes Downloads and returns the path.
        if (cmd === 'native_export_file') {
          const name = decodeURIComponent(options?.headers?.['x-file-name'] ?? '');
          const bytes = args as unknown as Uint8Array;
          const bag = window as unknown as { __exports?: { name: string; bytes: number; head: string }[]; __revealed?: string[] };
          bag.__exports = bag.__exports ?? [];
          bag.__exports.push({ name, bytes: bytes.length, head: new TextDecoder().decode(bytes.slice(0, 80)) });
          return `/home/me/Downloads/${name}`;
        }
        if (cmd === 'native_reveal_export') {
          const bag = window as unknown as { __revealed?: string[] };
          bag.__revealed = bag.__revealed ?? [];
          bag.__revealed.push((args as unknown as { path: string }).path);
          return null;
        }
        // The folder dialog: a test sets the folder the owner picks (`window.__pickFolder`).
        if (cmd === 'native_pick_folder') return (window as unknown as { __pickFolder?: string | null }).__pickFolder ?? null;
        if (cmd !== 'core_call') return null;
        const r = await w.__core(args!.method, args!.params ?? {});
        if (r.error !== undefined) throw r.error;
        return r.result;
      },
    };
  });
}

export interface Screen {
  name: string;
  path: string;
  /** Changes to the core before the app starts. */
  core?: (core: FakeCore) => void;
  /** From the opened page to the screen. */
  then?: (page: Page, core: FakeCore) => Promise<unknown>;
  /** The whole page, not only the window. */
  full?: boolean;
}

const openChat = async (page: Page): Promise<void> => {
  await nav(page, 'Chat').click();
  await panel(page).waitFor();
  await page.waitForTimeout(200);
};
const record = async (page: Page): Promise<void> => {
  await page.locator('#meeting-title').fill('Budget follow-up');
  await page.getByRole('button', { name: /Start recording/i }).first().click();
  await page.getByRole('region', { name: 'Recording in progress' }).waitFor();
};
/** The model groups that start closed. */
const openLists = (page: Page) => page.evaluate(() => document.querySelectorAll('details').forEach((d) => { d.open = true; }));
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).first();

export const SCREENS: Screen[] = [
  { name: 'home', path: '/', full: true },
  { name: 'home-empty', path: '/', core: (c) => { c.answers.set('db.getAll', []); } },
  { name: 'theme', path: '/', then: (p) => button(p, 'Theme').click() },
  { name: 'library', path: '/#/library', full: true },
  { name: 'month', path: '/#/library/month', full: true },
  { name: 'month-warning', path: '/#/library/month', core: (c) => { c.answers.set('calendar.list', null); }, full: true },
  ...(['transcript', 'notes', 'gitlab', 'calendar', 'export'].map((tab): Screen => ({ name: `meeting-${tab}`, path: `/#/meeting/m0/${tab}`, full: true }))),
  { name: 'meeting-failed', path: '/#/meeting/m5', full: true },
  { name: 'meeting-export-menu', path: '/#/meeting/m0', then: (p) => button(p, 'Export ▾').click() },
  ...(['models', 'recording', 'after', 'summaries', 'integrations', 'storage', 'appearance', 'chat', 'app'].map((tab): Screen => ({ name: `settings-${tab}`, path: `/#/settings/${tab}`, full: true, then: openLists }))),
  ...([1, 2, 3, 4, 5, 6, 7, 20].map((n): Screen => ({
    name: `setup-${n}`, path: `/#/setup/${n}`, full: true, ...(n === 2 ? { then: (p: Page) => p.getByText(/clearly/).first().waitFor() } : {}),
  }))),
  { name: 'first-run', path: '/', core: (c) => { delete c.settings['setup-skipped']; c.answers.set('db.getAll', []); }, full: true },
  ...(['transcribe', 'summary', 'gitlab', 'calendar', 'export'].map((step): Screen => ({
    name: `wrapup-${step}`, path: `/#/wrapup/m0/${step}`, full: true, core: (c) => { c.settings['wrapup-prefs'] = JSON.stringify({ guide: true, steps: { calendar: true } }); },
  }))),
  { name: 'wrapup-failed', path: '/#/wrapup/m5/transcribe', full: true, core: (c) => { c.settings['wrapup-prefs'] = JSON.stringify({ guide: true, steps: { calendar: true } }); } },
  { name: 'chat-connect', path: '/', then: openChat },
  { name: 'chat-refused', path: '/', core: (c) => { c.agent = 'blocked-settings'; }, then: openChat },
  { name: 'chat', path: '/', core: (c) => { c.connected = true; }, then: openChat },
  { name: 'chat-list', path: '/', core: (c) => { c.connected = true; }, then: async (p) => { await openChat(p); await panel(p).getByRole('button', { name: /^Chats/ }).click(); } },
  { name: 'chat-error', path: '/', core: (c) => { c.connected = true; }, then: async (p, c) => {
    await openChat(p);
    c.failNext.set('agent.send', 'The agent is busy with another reply. Wait for it to finish, or stop it.');
    await panel(p).getByRole('textbox', { name: 'Message' }).fill('Hello');
    await panel(p).getByRole('button', { name: 'Send' }).click();
  } },
  { name: 'recording', path: '/', then: record, full: true },
  { name: 'recording-stop', path: '/', then: async (p) => { await record(p); await button(p, /Stop/).click(); } },
];

export const WIDTHS = [{ width: 1180, height: 800 }, { width: 375, height: 720 }];

/** Open a screen and let it settle: fixed time, nothing moving. */
export async function show(page: Page, screen: Screen, core = lookCore()): Promise<FakeCore> {
  screen.core?.(core);
  await page.clock.setFixedTime(NOW);
  await installShell(page, core);
  await page.goto(screen.path);
  await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' });
  await page.locator('#root > *').first().waitFor();
  await page.waitForTimeout(400);
  await screen.then?.(page, core);
  await page.mouse.move(0, 0);
  // Settled: two pictures in a row are the same.
  for (let last = '', i = 0; i < 12; i++) {
    await page.waitForTimeout(200);
    const now = (await page.screenshot({ fullPage: true })).toString('base64');
    if (now === last) break;
    last = now;
  }
  return core;
}
