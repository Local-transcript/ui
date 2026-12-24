/**
 * Desktop settings file (`native_settings_load` / `native_settings_set`).
 *
 * Settings used to live in IndexedDB/localStorage, inside WebKit's profile.
 * That profile can become unreadable (a database written by a newer WebKit
 * than the AppImage bundles fails with "Unable to establish IDB database
 * file") and every setting looked lost. The desktop shell keeps them in a
 * JSON file instead; values are cached here after one load. Outside the
 * desktop shell — or when the command is missing — `loadNativeSettings`
 * resolves `null` and callers fall back to IndexedDB/localStorage.
 *
 * Another window of the app can change the file at any time, and the file can be
 * unreadable for a while. So the values loaded here are only good enough to
 * show: every save reads the file again first, one save after the other.
 */
import { isCoreApp, within } from './core';
import { invokeDesktop, isDesktopApp } from './desktop';

type SettingsMap = Record<string, unknown>;

/** One reading of the file. `readable` false: a save would be refused, for the reason in `message`. */
export interface SettingsAnswer {
  values: SettingsMap;
  readable: boolean;
  message: string | null;
}

const FRESH_MS = 10_000;
const TURN_MS = 5_000;

let cache: SettingsMap | null = null;
/** False when `cache` may not be what the file holds. */
let trusted = true;
let loading: Promise<SettingsMap | null> | null = null;
/** Ends when the saves asked for so far are done. */
let saves: Promise<unknown> = Promise.resolve();
/** Old values waiting to be moved into the file: every reader asks for it again until it is there. */
const moving = new Set<string>();
/** Values the file took while a reading is on its way: they may be newer than its answer. */
const readings = new Set<SettingsMap>();
const watchers = new Set<() => void>();

function isMap(value: unknown): value is SettingsMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The answer of `settings.get` with `withState`; an older core or shell answers with the values alone. */
export function settingsAnswer(value: unknown): SettingsAnswer | null {
  if (!isMap(value)) return null;
  if (typeof value.readable !== 'boolean' || !isMap(value.values)) return { values: value, readable: true, message: null };
  return { values: value.values, readable: value.readable, message: typeof value.message === 'string' ? value.message : null };
}

async function read(): Promise<SettingsAnswer | null> {
  const taken: SettingsMap = {};
  readings.add(taken);
  try {
    const answer = settingsAnswer(await invokeDesktop<unknown>('native_settings_load'));
    return answer && { ...answer, values: { ...answer.values, ...taken } };
  } finally {
    readings.delete(taken);
  }
}

/** Load (once) the settings file. `null` when unavailable. */
export function loadNativeSettings(): Promise<SettingsMap | null> {
  if (cache) return Promise.resolve(cache);
  if (!isDesktopApp()) return Promise.resolve(null);
  if (!loading) {
    loading = read()
      .then((answer) => {
        cache = answer && answer.values;
        trusted = answer?.readable ?? true;
        return cache;
      })
      .catch(() => null)
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

/** The reading at the start with the core: rejects, saying why, so the app never goes on with standard values instead. */
export async function openNativeSettings(ms: number): Promise<void> {
  const answer = await within(ms, read());
  if (!answer) throw new Error('Your settings could not be read.');
  cache = answer.values;
  trusted = answer.readable;
}

/** Settings already loaded (synchronous readers use this). */
export function nativeSettingsSnapshot(): SettingsMap | null {
  return cache;
}

/** False while the loaded settings may not be what the file holds, so nothing may be made from them. */
export function nativeSettingsTrusted(): boolean {
  return trusted;
}

/** Called when a reading brought other values than the ones loaded before. */
export function watchNativeSettings(changed: () => void): () => void {
  watchers.add(changed);
  return () => watchers.delete(changed);
}

const differ = (a: SettingsMap, b: SettingsMap): boolean =>
  Object.keys({ ...a, ...b }).some((key) => JSON.stringify(a[key] ?? null) !== JSON.stringify(b[key] ?? null));

/** Read the file again; rejects, saying why, while it cannot be read. */
async function freshNativeSettings(): Promise<void> {
  const answer = await within(FRESH_MS, read());
  if (!answer) throw new Error('Desktop settings are unavailable');
  const other = !trusted || !cache || differ(cache, answer.values);
  trusted = answer.readable;
  if (!trusted) throw new Error(answer.message ?? 'Your settings file cannot be read, so nothing was saved.');
  cache = answer.values;
  if (other) watchers.forEach((changed) => changed());
}

async function store(key: string, value: unknown): Promise<void> {
  const stored = value === undefined ? null : value;
  try {
    await invokeDesktop<void>('native_settings_set', { key, value: stored });
  } catch (err) {
    trusted = false;
    throw err;
  }
  for (const map of [cache, ...readings]) if (map) map[key] = stored;
}

/** One save at a time, in the order asked: a value is made from what the save before it left. */
function inTurn(save: () => Promise<void>): Promise<void> {
  const mine = saves.then(save);
  saves = saves.then(() => within(TURN_MS, mine)).catch(() => undefined); // a lost call must not hold up the next ones
  return mine;
}

/** Store a value made from what the file holds: `make` runs once that is known. */
export async function changeNativeSetting(key: string, make: (settings: SettingsMap) => unknown): Promise<void> {
  if (!(await loadNativeSettings())) throw new Error('Desktop settings are unavailable');
  await inTurn(async () => {
    await freshNativeSettings();
    await store(key, await make(cache!));
  });
}

/**
 * Store one value; `undefined` deletes (kept as a `null` tombstone so a
 * deleted key is not migrated back from IndexedDB).
 */
export function setNativeSetting(key: string, value: unknown): Promise<void> {
  return changeNativeSetting(key, () => value);
}

/** Move an old value of this browser into the file, unless the file has one or could not be read. Best-effort. */
export async function moveToNativeSettings(key: string, value: unknown): Promise<void> {
  if (!cache || !trusted || key in cache || moving.has(key)) return;
  moving.add(key);
  await inTurn(async () => {
    await freshNativeSettings();
    if (!(key in cache!)) await store(key, value);
  }).catch(() => undefined);
  moving.delete(key);
}

/** Read one value again that the core changes by itself (its network log). */
export async function reloadNativeSetting(key: string): Promise<void> {
  if (!cache || !isCoreApp()) return;
  if (!trusted) return freshNativeSettings();
  const answer = await read();
  if (answer?.readable) cache[key] = answer.values[key] ?? null;
}

/** Test hook. */
export function resetNativeSettingsCache(): void {
  cache = null;
  trusted = true;
  loading = null;
  moving.clear();
  saves = Promise.resolve();
}
