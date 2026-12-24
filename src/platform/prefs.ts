/**
 * Small synchronous preferences (save-to-disk, update checks). On desktop
 * they live in the settings file (see native-settings.ts) so they survive
 * updates and webview-profile problems; localStorage is the fallback and the
 * migration source.
 */
import { changeNativeSetting, moveToNativeSettings, nativeSettingsSnapshot, watchNativeSettings } from './native-settings';
import { ownSave } from './save-refusal';

/** Values on their way to the settings file, in order: shown until it takes or refuses them. */
interface Saving {
  key: string;
  make: () => string;
  value: string;
}
let saving: Saving[] = [];
const watchers = new Set<() => void>();

/** Make the waiting values again, each from the ones before it: what they were made from has changed. */
function makeAgain(waiting: Saving[]): void {
  saving = [];
  for (const mine of waiting) {
    mine.value = mine.make();
    saving.push(mine);
  }
}

watchNativeSettings(() => {
  makeAgain(saving);
  watchers.forEach((changed) => changed());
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
  const next = saving.filter((s) => s.key === key).at(-1);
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
  const mine: Saving = { key, make, value: make() };
  saving.push(mine);
  const others = (): Saving[] => saving.filter((s) => s !== mine);
  return changeNativeSetting(key, () => mine.value)
    .then(
      () => {
        saving = others();
        // Only now: a refused value left here would show as saved, and be migrated later.
        writeLocal(key, mine.value);
      },
      (err: unknown) => {
        makeAgain(others()); // without the refused change
        throw err;
      },
    )
    .finally(() => watchers.forEach((changed) => changed()));
}

/** Save a person's own choice. Refused: the app says so, and `getPref` gives the former value again. */
export function setPref(key: string, value: Next): Promise<boolean> {
  return ownSave(savePref(key, value));
}

/** Save something the app keeps by itself: a refusal stays silent. */
export function setPrefQuietly(key: string, value: Next): void {
  void savePref(key, value).catch(() => undefined);
}
