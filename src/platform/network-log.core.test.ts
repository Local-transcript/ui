import { afterEach, expect, it, vi } from 'vitest';
import { setCoreMode } from './core';
import { loadNativeSettings, resetNativeSettingsCache } from './native-settings';
import { logNetwork, networkLog, noteFirst, NOT_NOTED, refreshNetworkLog } from './network-log';

afterEach(() => {
  setCoreMode(false);
  resetNativeSettingsCache();
  vi.unstubAllGlobals();
});

it("keeps the entries the core added after the app started", async () => {
  const stored: Record<string, unknown> = {};
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {
      invoke: async (_: string, { method, params }: { method: string; params: { key?: string; value?: unknown } }) => {
        if (method === 'settings.set') stored[params.key!] = params.value;
        if (method === 'settings.get') return params.key ? (stored[params.key] ?? null) : { ...stored };
        return null;
      },
    },
  });
  setCoreMode(true);
  await loadNativeSettings();
  const at = Date.now();
  stored['network-log'] = JSON.stringify([{ at, host: 'Anthropic', why: 'Chat', sent: 'Your message' }]); // by the core
  expect(networkLog()).toEqual([]);
  await refreshNetworkLog();
  expect(networkLog().map((e) => e.why)).toEqual(['Chat']);

  stored['network-log'] = JSON.stringify([{ at, host: 'Anthropic', why: 'Chat 2', sent: '' }, { at, host: 'Anthropic', why: 'Chat', sent: '' }]);
  logNetwork('github.com', 'Checked for updates', 'App version', at);
  await vi.waitFor(() => expect(JSON.parse(String(stored['network-log']))).toHaveLength(3));
  expect(networkLog().map((e) => e.why)).toEqual(['Checked for updates', 'Chat 2', 'Chat']);
});

it('keeps both of two entries made at the same moment, and a lost call does not hold up the next ones', async () => {
  vi.useFakeTimers();
  try {
    const stored: Record<string, unknown> = {};
    let lost = 0;
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: async (_: string, { method, params }: { method: string; params: { key?: string; value?: unknown } }) => {
          await new Promise((r) => setTimeout(r, 2));
          if (lost-- > 0) return new Promise(() => undefined);
          if (method === 'settings.set') stored[params.key!] = params.value;
          if (method === 'settings.get') return params.key ? (stored[params.key] ?? null) : { ...stored };
          return null;
        },
      },
    });
    setCoreMode(true);
    const loaded = loadNativeSettings();
    await vi.advanceTimersByTimeAsync(2);
    await loaded;
    logNetwork('a.example', '1', '');
    logNetwork('b.example', '2', '');
    await vi.advanceTimersByTimeAsync(20);
    expect((JSON.parse(String(stored['network-log'])) as { why: string }[]).map((e) => e.why)).toEqual(['2', '1']);
    lost = 1;
    logNetwork('c.example', 'lost', '');
    logNetwork('c.example', '3', '');
    await vi.advanceTimersByTimeAsync(6_000);
    expect((JSON.parse(String(stored['network-log'])) as { why: string }[]).map((e) => e.why)).toEqual(['3', '2', '1']);
  } finally {
    vi.useRealTimers();
  }
});

it('noteFirst waits for the save, and rejects when it is refused or gets no answer', async () => {
  vi.useFakeTimers();
  try {
    const stored: Record<string, unknown> = {};
    let how: 'saves' | 'refuses' | 'is lost' = 'saves';
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: async (_: string, { method, params }: { method: string; params: { key?: string; value?: unknown } }) => {
          if (method === 'settings.get') return params.key ? (stored[params.key] ?? null) : { ...stored };
          if (method !== 'settings.set') return null;
          await new Promise((r) => setTimeout(r, 50));
          if (how === 'refuses') throw 'Your settings file cannot be read, so nothing was saved.';
          if (how === 'is lost') return new Promise(() => undefined);
          stored[params.key!] = params.value;
          return null;
        },
      },
    });
    setCoreMode(true);
    await loadNativeSettings();
    const saved = () => (JSON.parse(String(stored['network-log'] ?? '[]')) as { why: string }[]).map((e) => e.why);
    const note = async (url: string, why: string) => {
      const end = noteFirst(url, why, 'Speech audio').then((noted) => ({ noted, saved: saved() }), (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(11_000);
      return end;
    };
    expect(await note('https://stt.example', '1')).toEqual({ noted: true, saved: ['1'] });
    for (how of ['refuses', 'is lost'] as const) {
      expect(await note('https://stt.example', '2')).toBe(NOT_NOTED);
      expect(await note('http://localhost:9000', '3')).toEqual({ noted: false, saved: ['1'] });
    }
    how = 'saves';
    expect(await note('https://stt.example', '4')).toEqual({ noted: true, saved: ['4', '1'] });
  } finally {
    vi.useRealTimers();
  }
});
