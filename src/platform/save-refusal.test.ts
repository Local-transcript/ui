import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadNativeSettings, resetNativeSettingsCache } from './native-settings';
import { getPref, setPref, setPrefQuietly, watchSaved } from './prefs';
import { dismissSaveRefusal, ownSave, saveRefusal, watchSaveRefusal } from './save-refusal';

const REFUSED = 'Your settings file cannot be read, so nothing was saved. Check that you are allowed to open it, then try again.';
const answered = () => new Promise((r) => setTimeout(r, 0));
let file: Record<string, unknown>;
let refusing: boolean;
let local: Map<string, string>;

beforeEach(async () => {
  file = { theme: 'old' };
  refusing = true;
  local = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => local.get(k) ?? null,
    setItem: (k: string, v: string) => void local.set(k, v),
  });
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: { key: string; value: unknown }) => {
        if (cmd === 'native_settings_load') return { ...file };
        if (refusing) throw REFUSED; // as the shell does: a string
        file[args.key] = args.value;
        return null;
      },
    },
  });
  resetNativeSettingsCache();
  dismissSaveRefusal();
  await loadNativeSettings();
});
afterEach(() => {
  resetNativeSettingsCache();
  vi.unstubAllGlobals();
});

it('says a refused change in the words of the core, and gives the former value again', async () => {
  const seen: (string | null)[] = [];
  const stop = watchSaved(() => seen.push(getPref('theme'), getPref('new')));
  setPref('theme', 'new');
  setPref('new', 'x');
  expect(getPref('theme')).toBe('new'); // while it is being saved
  await answered();
  stop();
  expect(saveRefusal()).toBe(REFUSED);
  expect(getPref('theme')).toBe('old');
  expect(getPref('new')).toBeNull();
  expect(local.size).toBe(0); // nothing left that would be migrated as if it was saved
  expect(seen.slice(-2)).toEqual(['old', null]);
});

it('says it once while it shows, again after Dismiss, and again after saving worked', async () => {
  const said: (string | null)[] = [];
  const stop = watchSaveRefusal(() => said.push(saveRefusal()));
  for (const v of ['a', 'ab', 'abc']) setPref('name', v);
  await answered();
  expect(said).toEqual([REFUSED]);
  dismissSaveRefusal();
  setPref('name', 'abcd');
  await answered();
  expect(said).toEqual([REFUSED, null, REFUSED]);
  refusing = false;
  setPref('name', 'abcde');
  await answered();
  expect([saveRefusal(), getPref('name'), file.name]).toEqual([null, 'abcde', 'abcde']);
  refusing = true;
  setPref('name', 'x');
  await answered();
  stop();
  expect(said).toEqual([REFUSED, null, REFUSED, null, REFUSED]);
  expect(getPref('name')).toBe('abcde');
});

it('keeps silent about what the app saves by itself, also while a message shows', async () => {
  local.set('older', 'value');
  expect(getPref('older')).toBe('value'); // migrates it
  setPrefQuietly('last-check', '1');
  await answered();
  expect(saveRefusal()).toBeNull();
  setPref('theme', 'new');
  await answered();
  refusing = false;
  setPrefQuietly('last-check', '2');
  await answered();
  expect(saveRefusal()).toBe(REFUSED);
});

it('keeps the message when a save that began before the refusal is accepted after it', async () => {
  let accept = (): void => undefined;
  const slow = ownSave(new Promise<void>((done) => (accept = done)));
  expect(await ownSave(Promise.reject(new Error('No.')))).toBe(false);
  accept();
  expect(await slow).toBe(true);
  expect(saveRefusal()).toBe('No.');
});
