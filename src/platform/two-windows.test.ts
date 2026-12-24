import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/**
 * Two windows of the app: the same modules loaded twice, on one settings file.
 * (e2e/two-windows.spec.ts does the forms with the real core.)
 */
let file: Record<string, unknown>;
let calls: string[];
/** Refuses the save of this value, once. */
let refuse: unknown;

async function openWindow() {
  vi.resetModules();
  const [core, native, prefs, log, sections, theme, preferences, shortcuts] = await Promise.all([
    import('./core'), import('./native-settings'), import('./prefs'), import('./network-log'),
    import('../app/components/Section'), import('../app/theme'), import('../app/preferences'), import('../app/shortcuts'),
  ]);
  core.setCoreMode(true);
  await native.loadNativeSettings();
  return { ...native, ...prefs, ...log, ...sections, ...theme, ...preferences, ...shortcuts };
}
const inFile = (key: string) => JSON.parse(String(file[key])) as unknown;
const settle = () => new Promise((r) => setTimeout(r, 40));

beforeEach(() => {
  [file, calls, refuse] = [{ 'network-log': '[]', 'collapsed-sections': '["agenda"]', appearance: '{}', shortcuts: '{}', 'export-prefs': '{}' }, [], undefined];
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {
      invoke: async (_: string, { method, params }: { method: string; params: { key: string; value: unknown } }) => {
        if (method.startsWith('settings.')) calls.push(method === 'settings.set' ? `set ${params.key}` : 'read');
        await new Promise((r) => setTimeout(r, 1));
        if (method === 'settings.get') return { values: structuredClone(file), readable: true, message: null };
        if (method === 'settings.set') {
          if (refuse !== undefined && params.value === refuse) {
            refuse = undefined;
            throw 'No room.';
          }
          file[params.key] = params.value;
        }
        return null;
      },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

it('keeps the network entries of both', async () => {
  const [a, b] = [await openWindow(), await openWindow()];
  a.logNetwork('a.example', 'By A', '');
  await settle();
  b.logNetwork('b.example', 'By B', '');
  await settle();
  expect((inFile('network-log') as { why: string }[]).map((e) => e.why)).toEqual(['By B', 'By A']);
});

it('keeps the sections closed in both, and the last word on one of them', async () => {
  const [a, b] = [await openWindow(), await openWindow()];
  a.setSectionsOpen(['notes'], false);
  await settle();
  b.setSectionsOpen(['people'], false);
  await settle();
  expect(inFile('collapsed-sections')).toEqual(['agenda', 'notes', 'people']);
  b.setSectionsOpen(['notes'], true);
  await settle();
  a.setSectionsOpen(['agenda'], true);
  await settle();
  expect(inFile('collapsed-sections')).toEqual(['people']);
});

it('keeps both colours on a core without looks', async () => {
  const [a, b] = [await openWindow(), await openWindow()];
  a.saveAppearance({ brand: '#aaccee' });
  await settle();
  b.saveAppearance({ accent: '#ffcc00' });
  await settle();
  expect(inFile('appearance')).toMatchObject({ brand: '#aaccee', accent: '#ffcc00' });
});

it('saves a quick series one by one, each after a reading, and shows every value at once', async () => {
  const a = await openWindow();
  calls = [];
  for (const text of ['w', 'we', 'wee', 'week']) {
    a.setExportPrefs({ fileName: text });
    expect(a.exportPrefs().fileName).toBe(text);
  }
  a.setExportPrefs({ formats: { json: true } });
  a.setExportPrefs({ formats: { txt: true } });
  await vi.waitFor(() => expect(calls).toHaveLength(12)); // six saves can take longer than settle() on a slow computer
  await settle();
  expect(calls).toEqual(Array.from({ length: 6 }, () => ['read', 'set export-prefs']).flat());
  expect(inFile('export-prefs')).toMatchObject({ fileName: 'week', formats: { md: true, json: true, txt: true } });
});

it('a refused change in a series is not saved along with the next one', async () => {
  const a = await openWindow();
  refuse = JSON.stringify({ ...a.shortcuts(), moment: 'K' });
  a.setShortcut('moment', 'K');
  a.setShortcut('pause', 'J');
  await settle();
  expect(inFile('shortcuts')).toMatchObject({ moment: 'M', pause: 'J' });
  expect(a.shortcuts()).toMatchObject({ moment: 'M', pause: 'J' });
});

it('two values changed from what the other window saved are both right, also while they wait', async () => {
  const [a, b] = [await openWindow(), await openWindow()];
  a.setShortcut('search', 'X');
  await settle();
  b.setShortcut('moment', 'K');
  b.setShortcut('pause', 'J');
  await settle();
  expect(inFile('shortcuts')).toMatchObject({ search: 'X', moment: 'K', pause: 'J' });
});
