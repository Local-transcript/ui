import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectCore, isCoreApp, setCoreMode } from './core';
import { invokeDesktop, invokeDesktopRaw } from './desktop';

type Invoke = (cmd: string, args?: unknown, opts?: { headers?: Record<string, string> }) => Promise<unknown>;

function shell(invoke: Invoke) {
  (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: { invoke } };
}

afterEach(() => {
  setCoreMode(false);
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('core mode', () => {
  it('is on only when the shell answers core.hello from the core', async () => {
    shell(async (cmd) => (cmd === 'core_call' ? { name: 'local-transcript-core' } : null));
    expect(await detectCore()).toBe(true);
    shell(async () => {
      throw new Error('unknown command core_call');
    });
    expect(await detectCore()).toBe(false);
    expect(isCoreApp()).toBe(false);
  });

  it('routes the old command names to core methods and leaves the rest to the shell', async () => {
    const invoke = vi.fn<Invoke>(async (cmd, args) =>
      cmd === 'core_call' && (args as { method: string }).method === 'mirror.dir' ? { path: '/home/u/Documents/Local Transcribe' } : 'ok',
    );
    shell(invoke);
    setCoreMode(true);
    await invokeDesktop('server_db_get', { store: 'meetings', key: 'm1' });
    expect(invoke).toHaveBeenLastCalledWith('core_call', { method: 'db.get', params: { store: 'meetings', key: 'm1' } });
    await invokeDesktop('native_recorder_start', { request: { mode: 'mic', mirrorPath: 'Meeting-1/audio.ogg' } });
    expect(invoke).toHaveBeenLastCalledWith('core_call', {
      method: 'recording.start',
      params: { mode: 'mic', mirrorPath: '/home/u/Documents/Local Transcribe/Meeting-1/audio.ogg' },
    });
    await invokeDesktop('native_open_url', { url: 'https://example.org' });
    expect(invoke).toHaveBeenLastCalledWith('native_open_url', { url: 'https://example.org' });
  });

  it('sends raw bodies with the method and params in headers', async () => {
    const invoke = vi.fn<Invoke>(async () => new ArrayBuffer(4));
    shell(invoke);
    setCoreMode(true);
    const body = new Uint8Array([1, 2, 3]);
    await invokeDesktopRaw('native_audio_decode', body, { 'x-sample-rate': '24000' });
    const [cmd, sent, opts] = invoke.mock.calls.at(-1)!;
    expect(cmd).toBe('core_call_raw');
    expect(sent).toBe(body);
    expect(opts?.headers?.['x-method']).toBe('audio.decode');
    expect(JSON.parse(decodeURIComponent(opts!.headers!['x-params']!))).toEqual({ rate: 24000 });
  });
});
