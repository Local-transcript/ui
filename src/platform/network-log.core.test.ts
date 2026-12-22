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
