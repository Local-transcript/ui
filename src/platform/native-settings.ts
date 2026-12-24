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
 * The file itself can be unreadable for a while. What was read then (nothing,
 * or an older backup) is good enough to show, but nothing is saved from it or
 * moved into it: a save reads the file again first (`freshNativeSettings`).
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

let cache: SettingsMap | null = null;
/** False when `cache` may not be what the file holds. */
let trusted = true;
let loading: Promise<SettingsMap | null> | null = null;
let refreshing: Promise<void> | null = null;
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

/** Settings already loaded (synchronous readers use this). */
export function nativeSettingsSnapshot(): SettingsMap | null {
  return cache;
}

/** False while the loaded settings may not be what the file holds, so nothing may be made from them. */
export function nativeSettingsTrusted(): boolean {
  return trusted;
}

/** Called when the file could be read again and its values replaced the ones loaded before. */
export function watchNativeSettings(changed: () => void): () => void {
  watchers.add(changed);
  return () => watchers.delete(changed);
}

/** Read the file again when the loaded values may be wrong; rejects, saying why, while it cannot be read. */
export function freshNativeSettings(): Promise<void> {
  if (trusted) return Promise.resolve();
  refreshing ??= within(FRESH_MS, read()) // a lost call must not hold up every later save
    .then((answer) => {
      if (!answer) throw new Error('Desktop settings are unavailable');
      if (!answer.readable) throw new Error(answer.message ?? 'Your settings file cannot be read, so nothing was saved.');
      cache = answer.values;
      trusted = true;
      watchers.forEach((changed) => changed());
    })
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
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

/** Store a value made from what the file holds: `make` runs once that is known. */
export async function changeNativeSetting(key: string, make: (settings: SettingsMap) => unknown): Promise<void> {
  if (!(await loadNativeSettings())) throw new Error('Desktop settings are unavailable');
  await freshNativeSettings();
  await store(key, make(cache!));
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
  if (cache && trusted && !(key in cache)) await store(key, value).catch(() => undefined);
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
  refreshing = null;
}
