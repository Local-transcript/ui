import type { Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { CORE_EVENTS } from '../src/platform/core';

/**
 * A REAL local-transcript-core (`LTCD=<path to ltcd>`) for the browser tests,
 * with its data in a temp folder and stand-ins for whisper and the agent. It
 * never sees this computer's own data, core or Claude Code.
 */
export const LTCD = process.env.LTCD;

class CoreClient {
  private closed = false;
  private buf: Buffer = Buffer.alloc(0);
  private next = 1;
  /** What the core sent by itself, after `events.subscribe`. */
  readonly events: unknown[] = [];
  private waiting = new Map<number, (f: { header: Record<string, unknown>; binary?: Buffer }) => void>();
  constructor(private sock: Socket) {
    sock.on('data', (d: Buffer) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.drain();
    });
    // As in ltc-protocol (contract 1.4): a lost connection fails every waiting
    // call, and a later one at once, with another text.
    sock.on('error', () => undefined);
    sock.on('close', () => {
      this.closed = true;
      for (const cb of this.waiting.values()) cb({ header: { error: { message: 'The core closed the connection.' } } });
      this.waiting.clear();
    });
  }
  static open(path: string): Promise<CoreClient> {
    return new Promise((res, rej) => {
      const s = connect(path, () => res(new CoreClient(s)));
      s.once('error', rej);
    });
  }
  private drain() {
    for (;;) {
      const nl = this.buf.indexOf(10);
      if (nl < 0) return;
      const header = JSON.parse(this.buf.subarray(0, nl).toString('utf8')) as Record<string, unknown>;
      const len = typeof header.binary === 'number' ? header.binary : 0;
      if (this.buf.length < nl + 1 + len) return;
      const binary = len ? Buffer.from(this.buf.subarray(nl + 1, nl + 1 + len)) : undefined;
      this.buf = this.buf.subarray(nl + 1 + len);
      if (header.method === 'event') this.events.push(header.params);
      const cb = this.waiting.get(header.id as number);
      if (cb) {
        this.waiting.delete(header.id as number);
        cb({ header, binary });
      }
    }
  }
  call(method: string, params: unknown = {}, binary?: Buffer): Promise<{ result: unknown; binary?: Buffer }> {
    if (this.closed) return Promise.reject(new Error('The connection to the core is closed.'));
    const id = this.next++;
    const header: Record<string, unknown> = { jsonrpc: '2.0', id, method, params };
    if (binary) header.binary = binary.length;
    return new Promise((res, rej) => {
      this.waiting.set(id, (f) => {
        if (f.header.error) rej(new Error((f.header.error as { message: string }).message));
        else res({ result: f.header.result ?? null, binary: f.binary });
      });
      this.sock.write(JSON.stringify(header) + '\n');
      if (binary) this.sock.write(binary);
    });
  }
  get ended(): boolean {
    return this.closed;
  }
  close() {
    this.sock.destroy();
  }
}

export class TestCore {
  private client: CoreClient | undefined;
  private starting: Promise<CoreClient> | undefined;
  private processes: ChildProcess[] = [];
  private removed = false;
  private listener: CoreClient | undefined;
  /** Started when no core answers, like the desktop shell does. */
  ltcd = LTCD!;
  /** How long a started core may take to answer; the desktop shell waits 30 s. */
  startMs = 10_000;
  /** Runs before a call of the page goes to the core: to delay or refuse it. */
  before: (method: string) => Promise<void> | void = () => undefined;
  /** The core's `HOME`: it looks for Claude Code's settings files there. */
  readonly home: string;
  private constructor(readonly root: string) {
    this.home = join(root, 'home', 'alexandra.montgomery-kowalska');
  }

  static async start(): Promise<TestCore> {
    const root = await mkdtemp(join(tmpdir(), 'lt-real-core-'));
    // Answers every window with one line (whisper.cpp's -oj JSON).
    await writeFile(
      join(root, 'whisper-cli'),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo fake; exit 0; fi\n' +
        'while [ $# -gt 0 ]; do [ "$1" = -of ] && base="$2"; shift; done\n' +
        'printf \'{"transcription":[{"offsets":{"from":0,"to":1500},"text":" Hello from the core"}]}\' > "$base.json"\n',
    );
    await chmod(join(root, 'whisper-cli'), 0o755);
    for (const d of ['models', 'legacy-data', 'legacy-config', 'bin']) await mkdir(join(root, d));
    await writeFile(join(root, 'models', 'ggml-base.bin'), 'fake model');
    const core = new TestCore(root);
    await mkdir(join(core.home, '.claude'), { recursive: true });
    await core.useAccount('main');
    try {
      await core.call('core.hello');
    } catch (err) {
      await core.remove();
      throw err;
    }
    return core;
  }

  private connected(): Promise<CoreClient> {
    // A page that is still open must not start it again.
    if (this.removed) return Promise.reject(new Error('The test is over.'));
    if (this.client) return Promise.resolve(this.client);
    return (this.starting ??= this.open().finally(() => (this.starting = undefined)));
  }

  private async open(): Promise<CoreClient> {
    const socket = join(this.root, 'core.sock');
    this.client = await CoreClient.open(socket).catch(() => undefined);
    if (this.client) return this.client;
    const path = (name: string) => join(this.root, name);
    this.processes.push(
      spawn(this.ltcd, [], {
        env: {
          ...process.env,
          // Never this computer's own Claude Code settings either.
          HOME: this.home,
          USERPROFILE: this.home,
          CLAUDE_CONFIG_DIR: undefined,
          // Nor its Omarchy account switcher and account list (see `useAccount`).
          PATH: path('bin') + delimiter + process.env.PATH,
          XDG_STATE_HOME: path('state'),
          // The sound server's key is found through HOME: without it the core cannot record.
          PULSE_COOKIE: process.env.PULSE_COOKIE ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'pulse', 'cookie'),
          LTC_SOCKET: socket,
          LTC_DATA_DIR: path('data'),
          LTC_MODELS_DIR: path('models'),
          WHISPER_CLI_PATH: path('whisper-cli'),
          LT_LEGACY_DATA_DIR: path('legacy-data'),
          LT_LEGACY_CONFIG_DIR: path('legacy-config'),
          LTC_MIRROR_DIR: path('folders'),
          // Never this computer's own Claude Code: no agent until `installAgent`.
          CLAUDE_BIN: path('claude'),
        },
        stdio: ['ignore', 'ignore', 'inherit'],
      }).on('error', () => undefined),
    );
    for (const until = Date.now() + this.startMs; Date.now() < until && !this.client; ) {
      await new Promise((r) => setTimeout(r, 100));
      this.client = await CoreClient.open(socket).catch(() => undefined);
    }
    if (!this.client) throw new Error('ltcd did not start');
    return this.client;
  }

  /** One call; a broken connection is reopened once and the call repeated when safe, as in `src-tauri/src/core.rs`. */
  async call(method: string, params: unknown = {}, binary?: Buffer): Promise<{ result: unknown; binary?: Buffer }> {
    const client = await this.connected();
    try {
      return await client.call(method, params, binary);
    } catch (err) {
      if (!/connection/.test((err as Error).message)) throw err;
      if (this.client === client) this.client = undefined;
      const once = ['agent.send', 'summary.run', 'summary.text'].includes(method);
      if (once && (err as Error).message !== 'The connection to the core is closed.') throw err;
      return (await this.connected()).call(method, params, binary);
    }
  }

  /** The core's events since the last time, on a connection of their own, reopened after a restart, as in `src-tauri/src/core.rs`. */
  async takeEvents(): Promise<unknown[]> {
    const again = this.listener?.ended ?? false;
    if (!this.listener || again) {
      const client = await CoreClient.open(join(this.root, 'core.sock')).catch(() => undefined);
      if (!client) return [];
      await client.call('events.subscribe', { types: CORE_EVENTS });
      this.listener = client;
      if (again) client.events.push(...CORE_EVENTS.map((type) => ({ type })));
    }
    return this.listener.events.splice(0);
  }

  /** The next start takes so long; Infinity: that core never answers. */
  async startsAfter(seconds: number): Promise<void> {
    const file = join(this.root, `ltcd-${seconds}`);
    await writeFile(file, `#!/bin/sh\n${seconds === Infinity ? 'exec sleep 300' : `sleep ${seconds}\nexec '${LTCD}'`}\n`);
    await chmod(file, 0o755);
    [this.ltcd, this.startMs] = [file, 30_000];
  }

  /** End the core; the next call starts it again on the same data. */
  async stop(): Promise<void> {
    await this.client?.call('core.shutdown', { whenIdle: false }).catch(() => undefined);
    this.client?.close();
    this.client = undefined;
    for (const p of this.processes.splice(0)) {
      if (p.pid === undefined || p.exitCode !== null || p.signalCode !== null) continue;
      const kill = setTimeout(() => p.kill('SIGKILL'), 5_000);
      await new Promise((r) => p.once('exit', r));
      clearTimeout(kill);
    }
  }

  /** Hold the core still, so that a call reaches it and is not read; then `kill` ends it. */
  freeze(): void {
    this.processes.forEach((p) => p.kill('SIGSTOP'));
  }
  kill(): void {
    this.processes.splice(0).forEach((p) => p.kill('SIGKILL'));
  }

  async remove(): Promise<void> {
    this.removed = true;
    this.listener?.close();
    await this.starting?.catch(() => undefined);
    await this.stop();
    await rm(this.root, { recursive: true, force: true });
  }

  /**
   * Which account a stand-in for Omarchy's switcher says is in use; null: it
   * fails. The core asks it only after `installAgent({ omarchy: true })`.
   */
  async useAccount(id: string | null): Promise<void> {
    const list = join(this.root, 'state', 'omarchy', 'agents', 'accounts');
    await mkdir(list, { recursive: true });
    if (id) await writeFile(join(list, 'claude.json'), JSON.stringify({ active: id, accounts: [] }));
    const file = join(this.root, 'bin', 'omarchy-agent-account-home');
    await writeFile(`${file}.new`, `#!/bin/sh\n${id ? 'echo' : 'exit 1'}\n`); // empty: the main folder
    await chmod(`${file}.new`, 0o755);
    await rename(`${file}.new`, file);
  }

  /** Put the fake agent where the core looks for Claude Code. `omarchy`: behind Omarchy's launcher. */
  async installAgent({ old = false, omarchy = false } = {}): Promise<void> {
    const file = join(this.root, 'claude');
    const script = resolve('e2e/fake-agent.mjs');
    await writeFile(`${file}.new`, `#!/bin/sh\n${omarchy ? '# stands for: exec omarchy-agent-account-exec claude\n' : ''}FAKE_AGENT_OLD=${old ? 1 : 0} FAKE_AGENT_LOG='${this.root}/agent.log' exec '${process.execPath}' '${script}' "$@"\n`);
    await chmod(`${file}.new`, 0o755);
    await rename(`${file}.new`, file);
  }

  /** The core's own fake agent, beside `ltcd`: only it can ask for look changes (`act:<mode>` in the message). */
  async installLookAgent(): Promise<void> {
    const file = join(this.root, 'claude');
    await writeFile(`${file}.new`, `#!/bin/sh\nexec '${join(dirname(LTCD!), 'fake_agent')}' "$@"\n`);
    await chmod(`${file}.new`, 0o755);
    await rename(`${file}.new`, file);
  }

  /** Every start of the fake agent so far. */
  async agentRuns(): Promise<{ args: string[]; cwd: string; pid: number }[]> {
    const text = await readFile(join(this.root, 'agent.log'), 'utf8').catch(() => '');
    return text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; cwd: string; pid: number });
  }

  async networkLog(): Promise<{ host: string; why: string; sent: string }[]> {
    return JSON.parse(((await this.call('settings.get', { key: 'network-log' })).result as string | null) ?? '[]') as { host: string; why: string; sent: string }[];
  }
}

/**
 * The desktop shell, minus Rust: `core_call(_raw)` go to the real core, and a
 * refusal comes back as a plain string. `coreLater`: behave like an old shell
 * (no core) until the page sets `e2e-core` in localStorage.
 */
export async function installShell(page: Page, core: TestCore, coreLater = false): Promise<void> {
  await page.exposeFunction('__core', async (method: string, params: unknown, body: string | null) => {
    // The level meter of the home screen would open this computer's microphone.
    if (method.startsWith('recording.monitor')) return { result: [], binary: null };
    try {
      await core.before(method);
      const r = await core.call(method, params ?? {}, body ? Buffer.from(body, 'base64') : undefined);
      return { result: r.result, binary: r.binary ? r.binary.toString('base64') : null };
    } catch (err) {
      return { error: (err as Error).message };
    }
  });
  await page.exposeFunction('__pollCoreEvents', () => core.takeEvents().catch(() => []));
  await page.addInitScript(({ storageDir, coreLater }) => {
    type Reply = { result: unknown; binary: string | null; error?: string };
    const w = window as unknown as {
      __core: (m: string, p: unknown, b: string | null) => Promise<Reply>;
      __pollCoreEvents: () => Promise<unknown[]>;
      __TAURI_INTERNALS__: unknown;
    };
    const b64 = (u: Uint8Array) => {
      let s = '';
      for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
      return btoa(s);
    };
    const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;
    const coreOn = !coreLater || localStorage.getItem('e2e-core') === '1';
    const call = async (method: string, params: unknown, body: string | null): Promise<Reply> => {
      const r = await w.__core(method, params, body);
      if (r.error !== undefined) throw r.error;
      return r;
    };
    w.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args?: unknown, opts?: { headers?: Record<string, string> }) => {
        if (cmd === 'core_call' && coreOn) {
          const a = args as { method: string; params?: unknown };
          return (await call(a.method, a.params ?? {}, null)).result;
        }
        if (cmd === 'core_call_raw' && coreOn) {
          const h = opts?.headers ?? {};
          const params = JSON.parse(decodeURIComponent(h['x-params'] ?? '%7B%7D')) as unknown;
          const body = args instanceof Uint8Array && args.length ? b64(args) : null;
          const r = await call(h['x-method']!, params, body);
          return r.binary !== null ? bytes(r.binary) : new TextEncoder().encode(JSON.stringify(r.result)).buffer;
        }
        if (cmd === 'core_call' || cmd === 'core_call_raw') throw new Error(`unknown command ${cmd}`);
        if (cmd === 'core_events_start') return null;
        if (cmd === 'core_events_poll') return coreOn ? w.__pollCoreEvents() : [];
        if (cmd === 'native_storage_dir') return storageDir;
        if (cmd === 'native_save_file' || cmd === 'native_storage_file_size') return null;
        if (cmd === 'native_system_audio_status') return { available: false };
        return null;
      },
    };
  }, { storageDir: join(core.root, 'Documents'), coreLater });
}

/** A 48 kHz mono WAV: three 1.5 s speech-like bursts (syllable-rate envelope) between pauses. */
export function speechWav(): Buffer {
  const rate = 48000;
  const samples: number[] = [];
  for (const on of [0, 1, 0, 1, 0, 1, 0]) {
    for (let i = 0; i < rate * 1.5; i++) {
      const t = i / rate;
      samples.push(on ? Math.sin(2 * Math.PI * 220 * t) * 0.3 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t)) : 0);
    }
  }
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(Math.round(v * 32767), i * 2));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/**
 * A temporary silent output of PulseAudio/PipeWire. Recorded as "the system
 * sound", it lets the core record without anyone's microphone.
 */
export async function withSink<T>(run: (sink: string) => Promise<T>): Promise<T> {
  const sink = `ltc_e2e_${process.pid}`;
  const module = execFileSync('pactl', ['load-module', 'module-null-sink', `sink_name=${sink}`, `sink_properties=device.description=${sink}`]).toString().trim();
  try {
    return await run(sink);
  } finally {
    execFileSync('pactl', ['unload-module', module]);
  }
}
