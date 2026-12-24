/**
 * Small synchronous preferences (save-to-disk, update checks). On desktop
 * they live in the settings file (see native-settings.ts) so they survive
 * updates and webview-profile problems; localStorage is the fallback and the
 * migration source.
 */
import { changeNativeSetting, moveToNativeSettings, nativeSettingsSnapshot, watchNativeSettings } from './native-settings';
import { ownSave } from './save-refusal';

/** Values on their way to the settings file: shown until it takes or refuses them. */
const saving = new Map<string, { value: string; made: boolean }>();
const watchers = new Set<() => void>();

/** How often the settings were read again: a value made from the ones before that is made again. */
let readings = 0;
watchNativeSettings(() => {
  readings += 1;
  for (const [key, mine] of saving) if (mine.made) saving.delete(key);
  // After the waiting saves have made their values again, so that no old value flashes up.
  setTimeout(() => watchers.forEach((changed) => changed()), 0);
});

/** Called when a save was accepted or refused or the file was read again, so when `getPref` may give another value. */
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
  if (settings && local !== null) void moveToNativeSettings(key, local);
  return local;
}

function writeLocal(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* best-effort */
  }
}

/** A new value, or how to make it from the present one (a function that reads `getPref`). */
type Next = string | (() => string);

/** Rejects when it was refused; nothing is said. */
export function savePref(key: string, next: Next): Promise<void> {
  const make = typeof next === 'function' ? next : () => next;
  if (!nativeSettingsSnapshot()) {
    writeLocal(key, make());
    return Promise.resolve();
  }
  const mine = { value: make(), made: typeof next === 'function' };
  let made = readings;
  saving.set(key, mine);
  return changeNativeSetting(key, () => {
    if (mine.made && made !== readings) {
      made = readings;
      mine.value = make();
      saving.set(key, mine);
    }
    return mine.value;
  })
    // Only now: a refused value left here would show as saved, and be migrated later.
    .then(() => writeLocal(key, mine.value))
    .finally(() => {
      if (saving.get(key) === mine) saving.delete(key);
      watchers.forEach((changed) => changed());
    });
}

/** Save a person's own choice. Refused: the app says so, and `getPref` gives the former value again. */
export function setPref(key: string, value: Next): Promise<boolean> {
  return ownSave(savePref(key, value));
}

/** Save something the app keeps by itself: a refusal stays silent. */
export function setPrefQuietly(key: string, value: Next): void {
  void savePref(key, value).catch(() => undefined);
}
