/**
 * Small synchronous preferences (save-to-disk, update checks). On desktop
 * they live in the settings file (see native-settings.ts) so they survive
 * updates and webview-profile problems; localStorage is the fallback and the
 * migration source.
 */
import { nativeSettingsSnapshot, setNativeSetting } from './native-settings';
import { ownSave } from './save-refusal';

/** Values on their way to the settings file: shown until it takes or refuses them. */
const saving = new Map<string, { value: string }>();
const watchers = new Set<() => void>();

/** Called when a save was accepted or refused, so when `getPref` may give another value. */
export function watchSaved(changed: () => void): () => void {
  watchers.add(changed);
  return () => watchers.delete(changed);
}

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function getPref(key: string): string | null {
  const next = saving.get(key);
  if (next) return next.value;
  const settings = nativeSettingsSnapshot();
  if (settings && key in settings) {
    const value = settings[key];
    return typeof value === 'string' ? value : null;
  }
  const local = readLocal(key);
  // Migrate a value only localStorage knows about.
  if (settings && local !== null) void setNativeSetting(key, local).catch(() => undefined);
  return local;
}

function writeLocal(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* best-effort */
  }
}

function save(key: string, value: string): Promise<void> {
  if (!nativeSettingsSnapshot()) {
    writeLocal(key, value);
    return Promise.resolve();
  }
  const mine = { value };
  saving.set(key, mine);
  return setNativeSetting(key, value)
    // Only now: a refused value left here would show as saved, and be migrated later.
    .then(() => writeLocal(key, value))
    .finally(() => {
      if (saving.get(key) === mine) saving.delete(key);
      watchers.forEach((changed) => changed());
    });
}

/** Save a person's own choice. Refused: the app says so, and `getPref` gives the former value again. */
export function setPref(key: string, value: string): Promise<boolean> {
  return ownSave(save(key, value));
}

/** Save something the app keeps by itself: a refusal stays silent. */
export function setPrefQuietly(key: string, value: string): void {
  void save(key, value).catch(() => undefined);
}
