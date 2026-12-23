import { afterEach, expect, it, vi } from 'vitest';
import { setCoreMode } from './core';
import { loadNativeSettings, resetNativeSettingsCache } from './native-settings';
import { logNetwork, networkLog, refreshNetworkLog } from './network-log';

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

it('keeps both of two entries made at the same moment, also after a lost call', async () => {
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
    logNetwork('c.example', '3', '');
    await vi.advanceTimersByTimeAsync(6_000);
    expect((JSON.parse(String(stored['network-log'])) as { why: string }[]).map((e) => e.why)).toEqual(['3', '2', '1']);
  } finally {
    vi.useRealTimers();
  }
});
