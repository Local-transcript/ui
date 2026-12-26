/**
 * local-transcript-core transport. The desktop shell forwards `core_call` /
 * `core_call_raw` to the core's socket; the core records, stores and
 * transcribes (see the core repo's `ltc api`).
 *
 * The screens still speak the desktop shell's command names
 * (`native_recorder_start`, `server_db_get`, …). While they move onto
 * `@lt/core`, `routeToCore` translates every command the core owns into its
 * API method; anything else is still answered by the shell itself.
 *
 * Core mode is detected once at startup (`detectCore`): a shell without
 * `core_call` (an older build, or the Playwright mocks of the old commands)
 * keeps the in-webview path.
 */

import followed from './core-events.json' with { type: 'json' };

/** What the shell asks the core to report (src-tauri/src/core.rs reads the same file). Each means: read this again. */
export const CORE_EVENTS: readonly string[] = followed;

interface TauriInternals {
  invoke: <T>(
    cmd: string,
    args?: Record<string, unknown> | Uint8Array,
    options?: { headers?: Record<string, string> },
  ) => Promise<T>;
}

function internals(): TauriInternals | null {
  if (typeof window === 'undefined') return null;
  const t = (window as unknown as { __TAURI_INTERNALS__?: Partial<TauriInternals> }).__TAURI_INTERNALS__;
  return t && typeof t.invoke === 'function' ? (t as TauriInternals) : null;
}

let coreMode = false;
/** The core's version as `core.hello` said it ("" when it did not say). */
let version = '';
/** Changes from before the subscription were not reported: the next poll asks for everything once. */
let unread = false;

/** True when the core does the work (decided by `detectCore`). */
export function isCoreApp(): boolean {
  return coreMode;
}

/** The version of the core in use ("" when unknown). */
export function coreVersion(): string {
  return version;
}

/** For tests. */
export function setCoreMode(on: boolean, coreVersionText = ''): void {
  coreMode = on;
  version = coreVersionText;
}

/** `have` is this version or a later one ("0.4.0" ≥ "0.4.0"); a text that is no version is not. */
export function versionAtLeast(have: string, want: string): boolean {
  const parse = (v: string): number[] | null => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const a = parse(have);
  const b = parse(want);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}

/** A core from before this method. */
export function isOldCore(err: unknown): boolean {
  return /^unknown method/i.test(err instanceof Error ? err.message : String(err));
}

/** Pauses before each new try of a call that failed at the start. After the last one the app stops trying. */
export const TRY_AGAIN_MS = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000];

/** Repeat a failed call until it works. A core that does not know the call is not asked again. */
export async function tryAgain(call: () => Promise<unknown>): Promise<void> {
  for (const pause of TRY_AGAIN_MS) {
    await new Promise((r) => setTimeout(r, pause));
    try {
      await call();
      return;
    } catch (err) {
      if (isOldCore(err)) return;
    }
  }
}

/** Subscribe through the shell's second connection, separate from request calls. */
export async function startCoreEvents(): Promise<void> {
  const t = internals();
  if (!t) return;
  await t.invoke<void>('core_events_start');
  unread = true;
}

/** Read queued core events from the shell's local event bridge. */
export async function pollCoreEvents(): Promise<Array<{ type?: string; rev?: number }>> {
  const t = internals();
  if (!t) return [];
  const events = await t.invoke<Array<{ type?: string; rev?: number }>>('core_events_poll');
  if (!unread) return events;
  unread = false;
  return [...(events ?? []), ...CORE_EVENTS.map((type) => ({ type }))];
}

/** The shell has no `core_call` at all: an older build, or a test. */
const isShellWithoutCore = (err: unknown): boolean =>
  /^(unknown command core_call|command core_call not found)/i.test(err instanceof Error ? err.message : String(err));

/**
 * Ask the shell for the core; it starts the core when needed, and answers up to 30 s later.
 * False: there is none here (a browser, a shell without one). Rejects when the core did not start.
 */
export async function detectCore(): Promise<boolean> {
  const t = internals();
  if (!t) return (coreMode = false);
  try {
    const hello = await t.invoke<{ name?: string; version?: unknown }>('core_call', { method: 'core.hello', params: {} });
    coreMode = hello?.name === 'local-transcript-core';
    version = coreMode && typeof hello?.version === 'string' ? hello.version : '';
  } catch (err) {
    if (!isShellWithoutCore(err)) throw err;
    coreMode = false;
  }
  if (coreMode) void startCoreEvents().catch((err) => (isOldCore(err) ? undefined : tryAgain(startCoreEvents)));
  return coreMode;
}

/** Call a core method; returns its result. */
export async function coreCall<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const t = internals();
  if (!t) throw new Error('Not running in the desktop app');
  return t.invoke<T>('core_call', { method, params });
}

/** Call a core method with binary parts; resolves to the reply's bytes. */
export async function coreCallRaw(
  method: string,
  params: Record<string, unknown> = {},
  body: Uint8Array = new Uint8Array(0),
): Promise<ArrayBuffer> {
  const t = internals();
  if (!t) throw new Error('Not running in the desktop app');
  return t.invoke<ArrayBuffer>('core_call_raw', body, {
    headers: { 'x-method': method, 'x-params': encodeURIComponent(JSON.stringify(params)) },
  });
}

/** A call without an answer in time. Whether the core did it is unknown; a later answer is dropped. */
export class NoAnswer extends Error {
  constructor() {
    super('The background part of the app did not answer. Try again.');
  }
}

/** A lost call may never end (the core stopped just before it): wait so long, not longer. */
export function within<T>(ms: number, call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NoAnswer()), ms);
  });
  return Promise.race([call, limit]).finally(() => clearTimeout(timer));
}

type Args = Record<string, unknown> | undefined;
type Route = (args: Args) => Promise<unknown>;

const call = (method: string, pick?: (a: Record<string, unknown>) => Record<string, unknown>): Route =>
  (args) => coreCall(method, pick ? pick(args ?? {}) : (args ?? {}));

/** Root of the meeting folders (the core writes them). */
async function mirrorRoot(): Promise<string | null> {
  return coreCall<{ path: string }>('mirror.dir')
    .then((r) => r.path)
    .catch(() => null);
}

function joinPath(root: string, rel: string): string {
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  return root.replace(/[\\/]+$/, '') + sep + rel.split(/[\\/]+/).join(sep);
}

/** The shell's command names the core answers, and how. */
export const CORE_ROUTES: Record<string, Route> = {
  // storage (server edition's contract, kept by the core)
  server_db_get: call('db.get'),
  server_db_get_all: call('db.getAll'),
  server_db_get_by_index: call('db.getByIndex'),
  server_db_put: call('db.put'),
  server_db_delete: call('db.delete'),
  server_db_patch: call('db.patch'),
  server_db_put_if_unchanged: call('db.putIfUnchanged'),
  server_db_commit_transcript: call('db.commitTranscript'),
  server_db_set_segment_speakers: call('db.setSegmentSpeakers'),
  server_db_delete_meeting: call('db.deleteMeeting'),
  native_recording_write: call('recordings.writeChunk'),
  native_recording_write_meta: call('recordings.writeMeta'),
  native_recording_read_meta: call('recordings.readMeta'),
  native_recording_list: call('recordings.list'),
  native_recording_read: (a) => coreCallRaw('recordings.read', { meetingId: a?.meetingId, track: a?.track ?? '' }),
  native_recording_delete: call('recordings.delete'),
  native_settings_load: () => coreCall('settings.get', { withState: true }),
  // host work (the core does it while it records, window or not)
  native_audio_diag_start: async () => {
    // The core already logs while it records: keep that log, start one otherwise.
    const running = await coreCall<{ start?: unknown } | null>('audio.soundLogPeek');
    return running?.start ?? coreCall('audio.soundLogStart');
  },
  native_audio_diag_peek: call('audio.soundLogPeek'),
  native_audio_diag_stop: call('audio.soundLogStop'),
  native_keep_awake: (a) => coreCall('power.keepAwake', { on: !!a?.on }),
  native_storage_usage: call('storage.usage'),
  // calendar requests (allow-listed and logged by the core)
  native_calendar_test: (a) => coreCall('calendar.test', { request: a?.request }),
  native_calendar_probe: (a) => coreCall('calendar.probe', { request: a?.request }),
  native_calendar_create: (a) => coreCall('calendar.send', { request: a?.request }),
  native_calendar_fetch: (a) => coreCall('calendar.send', { request: a?.request }),
  native_calendar_thunderbird: call('calendar.thunderbird'),
  // meeting folders
  native_storage_dir: async () => (await coreCall<{ path: string }>('mirror.dir')).path,
  native_save_file: (a) => coreCall('mirror.writeFile', (a?.request as Record<string, unknown>) ?? {}),
  native_storage_file_size: (a) => coreCall('mirror.fileSize', { relativePath: a?.relativePath }),
  native_set_storage_dir: async (a) =>
    (await coreCall<{ path: string }>('mirror.setDir', { path: a?.path ?? '', moveFiles: !!a?.moveFiles })).path,
  native_open_storage_dir: async () => {
    const path = await mirrorRoot();
    return internals()!.invoke('native_open_storage_dir', path ? { path } : {});
  },
  native_settings_set: call('settings.set'),
  // recording
  native_recorder_devices: call('recording.devices'),
  native_recorder_start: async (a) => {
    const r = { ...((a?.request as Record<string, unknown>) ?? {}) };
    if (typeof r.mirrorPath === 'string' && r.mirrorPath) {
      const root = await mirrorRoot();
      r.mirrorPath = root ? joinPath(root, r.mirrorPath) : null;
    }
    return coreCall('recording.start', r);
  },
  native_recorder_pause: call('recording.pause'),
  native_recorder_resume: call('recording.resume'),
  native_recorder_retry: call('recording.retry'),
  native_recorder_poll: call('recording.status', (a) => ({ diagnostics: !!a.diagnostics })),
  native_recorder_live_take: () => coreCallRaw('recording.liveTake'),
  native_recorder_stop: call('recording.stop'),
  native_level_monitor_start: call('recording.monitorStart'),
  native_level_monitor_poll: call('recording.monitorPoll'),
  native_level_monitor_stop: call('recording.monitorStop'),
  // transcription + models
  native_asr_status: call('models.status'),
  native_asr_models: call('models.list'),
  native_asr_download_model: call('models.download'),
  native_asr_download_progress: call('models.progress'),
  native_asr_transcribe: call('asr.transcribe'),
  native_asr_cancel: call('asr.cancel'),
  native_live_transcribe: call('live.transcribe'),
  native_live_cancel: call('live.cancel'),
  // speakers
  native_diarize_status: call('diarize.status'),
  native_diarize_progress: call('diarize.progress'),
  native_diarize_cancel: call('diarize.cancel'),
};

/** Raw-body commands the core answers (`invokeDesktopRaw`). */
export const CORE_RAW_ROUTES: Record<string, (body: Uint8Array, headers: Record<string, string>) => Promise<unknown>> = {
  native_audio_decode: (body, h) => coreCallRaw('audio.decode', { rate: Number(h['x-sample-rate'] ?? 16000) }, body),
  native_diarize_run: async (body, h) => {
    const speakers = Number(h['x-num-speakers'] ?? 0);
    // No binary part in the reply: the shell hands back the JSON result.
    const bytes = await coreCallRaw('diarize.run', speakers > 0 ? { speakers } : {}, body);
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  },
};
