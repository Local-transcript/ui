import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_ACTION_EVENT, AGENT_STATE_EVENT } from './agent';
import { CORE_EVENTS, detectCore, isCoreApp, pollCoreEvents, setCoreMode } from './core';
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

  it('a core that did not start is an error, not "no core here"', async () => {
    shell(async () => {
      throw 'The background part of Local Transcribe did not start. (/x/ltcd)';
    });
    await expect(detectCore()).rejects.toBe('The background part of Local Transcribe did not start. (/x/ltcd)');
    shell(async () => {
      throw 'Command core_call not found';
    });
    expect(await detectCore()).toBe(false);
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

  it('sends host work to the core and keeps the log the core already runs', async () => {
    let logging = true;
    const invoke = vi.fn<Invoke>(async (_cmd, args) => {
      const method = (args as { method?: string })?.method;
      if (method === 'audio.soundLogPeek') return logging ? { start: { defaultSink: 'a' }, events: [] } : null;
      if (method === 'audio.soundLogStart') return { defaultSink: 'fresh' };
      return 'ok';
    });
    shell(invoke);
    setCoreMode(true);
    expect(await invokeDesktop('native_audio_diag_start')).toEqual({ defaultSink: 'a' });
    logging = false;
    expect(await invokeDesktop('native_audio_diag_start')).toEqual({ defaultSink: 'fresh' });
    await invokeDesktop('native_keep_awake', { on: true });
    expect(invoke).toHaveBeenLastCalledWith('core_call', { method: 'power.keepAwake', params: { on: true } });
    await invokeDesktop('native_calendar_fetch', { request: { provider: 'caldav' } });
    expect(invoke).toHaveBeenLastCalledWith('core_call', { method: 'calendar.send', params: { request: { provider: 'caldav' } } });
    // Linux sink names for "Record sound from" still come from the shell.
    await invokeDesktop('native_system_audio_outputs');
    expect(invoke).toHaveBeenLastCalledWith('native_system_audio_outputs', undefined);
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

describe('the subscription to core events', () => {
  it('has every event the page acts on (App.tsx)', () => {
    expect([...CORE_EVENTS].sort()).toEqual(
      [
        AGENT_ACTION_EVENT,
        AGENT_STATE_EVENT,
        'google.changed',
        'look.changed',
        'recording.state',
        'meeting.notes',
        'notetaker.changed',
        'notetaker.state',
        'obsidian.written',
      ].sort(),
    );
  });

  let starts: number;
  let fail: string | null;
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const begin = async (failure: string | null) => {
    vi.useFakeTimers();
    [starts, fail] = [0, failure];
    shell(async (cmd) => {
      if (cmd === 'core_events_start') { starts++; if (fail) throw fail; return undefined; }
      return cmd === 'core_events_poll' ? [] : { name: 'local-transcript-core' };
    });
    await pollCoreEvents(); // nothing left from an earlier test
    await detectCore();
    await pass(0);
  };
  afterEach(() => { vi.useRealTimers(); });

  it('is tried again after a passing failure, and then everything is read once: changes in between were missed', async () => {
    await begin('The connection to the core is closed.');
    expect([starts, await pollCoreEvents()]).toEqual([1, []]);
    fail = null;
    await pass(1_000);
    expect([starts, await pollCoreEvents(), await pollCoreEvents()]).toEqual([2, CORE_EVENTS.map((type) => ({ type })), []]);
    await pass(600_000);
    expect(starts).toBe(2);
  });

  it('is not tried in a fast loop, and not for ever', async () => {
    await begin('The connection to the core is closed.');
    await pass(10_000);
    expect(starts).toBe(4);
    await pass(3_600_000);
    expect(starts).toBe(7);
  });

  it('is not asked for again from a core that has no events', async () => {
    await begin('Unknown method: core.subscribe');
    await pass(600_000);
    expect(starts).toBe(1);
  });
});
