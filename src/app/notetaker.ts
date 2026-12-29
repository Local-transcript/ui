import { useSyncExternalStore } from 'react';
import { getMicrophoneDevice, getSystemOutput } from '../audio/devices';
import type {
  NotetakerMode,
  NotetakerNote,
  NotetakerPhase,
  NotetakerSegment,
  NotetakerStatus,
} from '../domain/notetaker';
import { coreCall, isCoreApp, isOldCore } from '../platform/core';
import { getPref, setPref } from '../platform/prefs';

export const NOTETAKER_POLL_MS = 500;
export const NOTETAKER_STATE_EVENT = 'notetaker.state';
export const NOTETAKER_CHANGED_EVENT = 'notetaker.changed';
const MODE_PREF = 'notetaker-mode';

export interface NotetakerStartOptions {
  mode?: NotetakerMode;
  title?: string;
  microphone?: string;
  output?: string;
}

export interface NotetakerSelected {
  note: NotetakerNote;
  segments: NotetakerSegment[];
}

export interface NotetakerStoreState {
  supported: boolean;
  status: NotetakerStatus;
  notes: NotetakerNote[];
  selected: NotetakerSelected | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  readyToast: { id: string; title: string } | null;
}

export interface NotetakerCoreEvent {
  type?: string;
  id?: string;
  phase?: string;
}

export interface NotetakerObsidianExportResult {
  path: string | null;
  status: 'written' | 'side-copy' | 'unchanged' | 'off';
}

export interface NotetakerApi {
  status: () => Promise<NotetakerStatus>;
  start: (opts: NotetakerStartOptions) => Promise<{ id: string; title: string; phase: 'recording'; inputs?: string[] }>;
  stop: () => Promise<{ id: string; phase: 'transcribing'; durationMs: number }>;
  toggle: (opts: NotetakerStartOptions) => Promise<{
    action: 'started' | 'stopped';
    id: string;
    title?: string;
    phase: NotetakerPhase;
    durationMs?: number;
  }>;
  pause: () => Promise<null>;
  resume: () => Promise<null>;
  list: (params: { limit?: number; query?: string }) => Promise<NotetakerNote[]>;
  get: (id: string) => Promise<NotetakerSelected>;
  rename: (id: string, title: string) => Promise<null>;
  prepare: (id: string, fallback?: boolean) => Promise<{ id: string; phase: NotetakerPhase }>;
  delete: (id: string) => Promise<null>;
  exportObsidian: (id: string) => Promise<NotetakerObsidianExportResult>;
}

const EMPTY_STATUS: NotetakerStatus = { active: null, processingIds: [] };

const INITIAL_STATE: NotetakerStoreState = {
  supported: true,
  status: EMPTY_STATUS,
  notes: [],
  selected: null,
  loading: false,
  busy: false,
  error: null,
  readyToast: null,
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const MODES: readonly NotetakerMode[] = ['speaker', 'device', 'dual'];

export function savedNotetakerMode(): NotetakerMode {
  const raw = getPref(MODE_PREF);
  return MODES.includes(raw as NotetakerMode) ? (raw as NotetakerMode) : 'speaker';
}

export function setSavedNotetakerMode(mode: NotetakerMode): void {
  setPref(MODE_PREF, mode);
}

export const defaultNotetakerApi: NotetakerApi = {
  status: () => coreCall<NotetakerStatus>('notetaker.status'),
  start: (opts) => coreCall('notetaker.start', opts as Record<string, unknown>),
  stop: () => coreCall('notetaker.stop'),
  toggle: (opts) => coreCall('notetaker.toggle', opts as Record<string, unknown>),
  pause: () => coreCall('notetaker.pause'),
  resume: () => coreCall('notetaker.resume'),
  list: (params) => coreCall('notetaker.list', params as Record<string, unknown>),
  get: (id) => coreCall('notetaker.get', { id }),
  rename: (id, title) => coreCall('notetaker.rename', { id, title }),
  prepare: (id, fallback) =>
    coreCall('notetaker.prepare', fallback === undefined ? { id } : { id, fallback }),
  delete: (id) => coreCall('notetaker.delete', { id }),
  exportObsidian: (id) => coreCall<NotetakerObsidianExportResult>('notetaker.exportObsidian', { id }),
};

function defaultOnNotetakerRoute(): boolean {
  if (typeof window === 'undefined') return false;
  const h = window.location.hash;
  return h === '#/notetaker' || h.startsWith('#/notetaker/');
}

export interface NotetakerPrefsProvider {
  mode: () => NotetakerMode;
  microphone: () => string | undefined;
  output: () => string | undefined;
}

const defaultPrefs: NotetakerPrefsProvider = {
  mode: savedNotetakerMode,
  microphone: () => getMicrophoneDevice()?.label || undefined,
  output: () => getSystemOutput() || undefined,
};

export class NotetakerStore {
  private state: NotetakerStoreState = INITIAL_STATE;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private lastQuery: string | undefined = undefined;
  private selectSeq = 0;
  private knownPhases = new Map<string, NotetakerPhase>();

  constructor(
    private api: NotetakerApi = defaultNotetakerApi,
    private hasCore: () => boolean = isCoreApp,
    private isOnNotetaker: () => boolean = defaultOnNotetakerRoute,
    private prefs: NotetakerPrefsProvider = defaultPrefs,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get = (): NotetakerStoreState => this.state;

  private set(patch: Partial<NotetakerStoreState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  }

  private resolveStartOptions(opts?: NotetakerStartOptions): NotetakerStartOptions {
    const mode = opts?.mode ?? this.prefs.mode() ?? 'speaker';
    const microphone = opts?.microphone ?? (mode !== 'device' ? this.prefs.microphone() : undefined);
    const output = opts?.output ?? (mode !== 'speaker' ? this.prefs.output() : undefined);
    const resolved: NotetakerStartOptions = { mode };
    if (opts?.title?.trim()) resolved.title = opts.title.trim();
    if (microphone) resolved.microphone = microphone;
    if (output) resolved.output = output;
    return resolved;
  }

  private handleUnsupported(): void {
    this.stopPolling();
    this.set({ supported: false, status: EMPTY_STATUS, loading: false, busy: false, error: null });
  }

  private handleError(err: unknown): void {
    if (isOldCore(err)) {
      this.handleUnsupported();
      return;
    }
    this.set({ error: errorMessage(err) });
  }

  private schedulePolling(): void {
    const { supported, status } = this.state;
    const shouldPoll = supported && (status.active !== null || status.processingIds.length > 0);
    if (!shouldPoll) {
      this.stopPolling();
      return;
    }
    if (!this.timer && !this.polling) {
      this.timer = setTimeout(() => void this.pollTick(), NOTETAKER_POLL_MS);
    }
  }

  private stopPolling(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async pollTick(): Promise<void> {
    this.timer = null;
    if (!this.hasCore() || !this.state.supported) return;
    this.polling = true;
    try {
      await this.refreshStatus();
    } finally {
      this.polling = false;
      this.schedulePolling();
    }
  }

  private observeNotes(notes: NotetakerNote[]): void {
    let newlyReady: NotetakerNote | null = null;
    for (const n of notes) {
      const prev = this.knownPhases.get(n.id);
      if (prev && prev !== 'ready' && n.phase === 'ready') {
        newlyReady = n;
      }
      this.knownPhases.set(n.id, n.phase);
    }
    if (newlyReady && !this.isOnNotetaker()) {
      this.set({ readyToast: { id: newlyReady.id, title: newlyReady.title } });
    }
  }

  async refreshStatus(): Promise<NotetakerStatus | null> {
    if (!this.hasCore()) {
      this.handleUnsupported();
      return null;
    }
    const prevProcessing = this.state.status.processingIds;
    const prevActiveId = this.state.status.active?.id ?? null;
    try {
      const status = await this.api.status();
      if (status.active) {
        this.knownPhases.set(status.active.id, status.active.phase);
      }
      for (const id of status.processingIds) {
        if (!this.knownPhases.has(id) || this.knownPhases.get(id) === 'ready') {
          this.knownPhases.set(id, 'preparing');
        }
      }
      this.set({ supported: true, status });
      this.schedulePolling();

      const finishedIds = prevProcessing.filter((id) => !status.processingIds.includes(id));
      const activeEnded = prevActiveId !== null && status.active?.id !== prevActiveId;
      if (finishedIds.length > 0 || activeEnded) {
        await this.refreshList(this.lastQuery);
        const selId = this.state.selected?.note.id;
        if (selId && (finishedIds.includes(selId) || selId === prevActiveId)) {
          await this.select(selId);
        }
      }
      return status;
    } catch (err) {
      if (isOldCore(err)) {
        this.handleUnsupported();
      }
      return null;
    }
  }

  async refreshList(query?: string): Promise<NotetakerNote[]> {
    this.lastQuery = query;
    if (!this.hasCore()) {
      this.handleUnsupported();
      return [];
    }
    this.set({ loading: true });
    try {
      const trimmed = query?.trim();
      const notes = await this.api.list(trimmed ? { query: trimmed } : {});
      this.observeNotes(notes);
      this.set({ supported: true, notes, loading: false });
      return notes;
    } catch (err) {
      this.set({ loading: false });
      this.handleError(err);
      return [];
    }
  }

  async select(id: string | null): Promise<NotetakerSelected | null> {
    const seq = ++this.selectSeq;
    if (!id) {
      this.set({ selected: null });
      return null;
    }
    if (!this.hasCore()) {
      this.handleUnsupported();
      return null;
    }
    try {
      const detail = await this.api.get(id);
      if (seq !== this.selectSeq) return detail;
      const prev = this.knownPhases.get(detail.note.id);
      if (prev && prev !== 'ready' && detail.note.phase === 'ready' && !this.isOnNotetaker()) {
        this.set({ readyToast: { id: detail.note.id, title: detail.note.title } });
      }
      this.knownPhases.set(detail.note.id, detail.note.phase);
      const notes = this.state.notes.map((n) => (n.id === detail.note.id ? detail.note : n));
      this.set({ selected: detail, notes });
      return detail;
    } catch (err) {
      if (seq === this.selectSeq) this.handleError(err);
      return null;
    }
  }

  async start(opts?: NotetakerStartOptions): Promise<boolean> {
    if (!this.hasCore()) {
      this.handleUnsupported();
      return false;
    }
    this.set({ busy: true, error: null });
    try {
      const res = await this.api.start(this.resolveStartOptions(opts));
      this.knownPhases.set(res.id, 'recording');
      await this.refreshStatus();
      await this.refreshList(this.lastQuery);
      return true;
    } catch (err) {
      this.handleError(err);
      return false;
    } finally {
      this.set({ busy: false });
    }
  }

  async stop(): Promise<boolean> {
    if (!this.hasCore()) {
      this.handleUnsupported();
      return false;
    }
    this.set({ busy: true, error: null });
    try {
      const res = await this.api.stop();
      this.knownPhases.set(res.id, res.phase);
      await this.refreshStatus();
      await this.refreshList(this.lastQuery);
      if (this.state.selected?.note.id === res.id) {
        await this.select(res.id);
      }
      return true;
    } catch (err) {
      this.handleError(err);
      return false;
    } finally {
      this.set({ busy: false });
    }
  }

  async toggle(opts?: NotetakerStartOptions): Promise<'started' | 'stopped' | null> {
    if (!this.hasCore()) {
      this.handleUnsupported();
      return null;
    }
    this.set({ busy: true, error: null });
    try {
      const res = await this.api.toggle(this.resolveStartOptions(opts));
      this.knownPhases.set(res.id, res.phase);
      await this.refreshStatus();
      await this.refreshList(this.lastQuery);
      if (this.state.selected?.note.id === res.id) {
        await this.select(res.id);
      }
      return res.action;
    } catch (err) {
      this.handleError(err);
      return null;
    } finally {
      this.set({ busy: false });
    }
  }

  async pause(): Promise<void> {
    if (!this.hasCore()) return this.handleUnsupported();
    this.set({ busy: true, error: null });
    try {
      await this.api.pause();
      await this.refreshStatus();
    } catch (err) {
      this.handleError(err);
    } finally {
      this.set({ busy: false });
    }
  }

  async resume(): Promise<void> {
    if (!this.hasCore()) return this.handleUnsupported();
    this.set({ busy: true, error: null });
    try {
      await this.api.resume();
      await this.refreshStatus();
    } catch (err) {
      this.handleError(err);
    } finally {
      this.set({ busy: false });
    }
  }

  async rename(id: string, title: string): Promise<boolean> {
    if (!this.hasCore()) {
      this.handleUnsupported();
      return false;
    }
    const clean = title.trim();
    if (!clean) return false;
    this.set({ error: null });
    try {
      await this.api.rename(id, clean);
      const notes = this.state.notes.map((n) => (n.id === id ? { ...n, title: clean } : n));
      const selected =
        this.state.selected?.note.id === id
          ? { ...this.state.selected, note: { ...this.state.selected.note, title: clean } }
          : this.state.selected;
      this.set({ notes, selected });
      return true;
    } catch (err) {
      this.handleError(err);
      return false;
    }
  }

  async prepare(id: string, fallback?: boolean): Promise<boolean> {
    if (!this.hasCore()) {
      this.handleUnsupported();
      return false;
    }
    this.set({ busy: true, error: null });
    try {
      const res = await this.api.prepare(id, fallback);
      this.knownPhases.set(id, res.phase);
      await this.refreshStatus();
      await this.refreshList(this.lastQuery);
      if (this.state.selected?.note.id === id) {
        await this.select(id);
      }
      return true;
    } catch (err) {
      this.handleError(err);
      return false;
    } finally {
      this.set({ busy: false });
    }
  }

  async remove(id: string): Promise<boolean> {
    if (!this.hasCore()) {
      this.handleUnsupported();
      return false;
    }
    this.set({ busy: true, error: null });
    try {
      await this.api.delete(id);
      this.knownPhases.delete(id);
      const notes = this.state.notes.filter((n) => n.id !== id);
      const selected = this.state.selected?.note.id === id ? null : this.state.selected;
      const readyToast = this.state.readyToast?.id === id ? null : this.state.readyToast;
      this.set({ notes, selected, readyToast });
      await this.refreshStatus();
      return true;
    } catch (err) {
      this.handleError(err);
      return false;
    } finally {
      this.set({ busy: false });
    }
  }

  async exportObsidian(id: string): Promise<NotetakerObsidianExportResult> {
    if (!this.hasCore()) {
      this.handleUnsupported();
      return { path: null, status: 'off' };
    }
    const res = await this.api.exportObsidian(id);
    if (res.path && (res.status === 'written' || res.status === 'side-copy')) {
      const obs = { path: res.path, updatedAt: Date.now() };
      const notes = this.state.notes.map((n) => (n.id === id ? { ...n, obsidian: { ...n.obsidian, ...obs } } : n));
      const selected =
        this.state.selected?.note.id === id
          ? { ...this.state.selected, note: { ...this.state.selected.note, obsidian: { ...this.state.selected.note.obsidian, ...obs } } }
          : this.state.selected;
      this.set({ notes, selected });
    }
    return res;
  }

  dismissToast(): void {
    this.set({ readyToast: null });
  }

  clearError(): void {
    this.set({ error: null });
  }

  async onCoreEvent(ev: NotetakerCoreEvent): Promise<void> {
    if (!this.hasCore() || !this.state.supported) return;
    if (ev.type === NOTETAKER_STATE_EVENT) {
      await this.refreshStatus();
      return;
    }
    if (ev.type === NOTETAKER_CHANGED_EVENT) {
      await this.refreshStatus();
      const notes = await this.refreshList(this.lastQuery);
      const selId = this.state.selected?.note.id;
      if (selId && (!ev.id || ev.id === selId)) {
        await this.select(selId);
      }
      if (ev.phase === 'ready' && ev.id && !this.isOnNotetaker() && this.state.readyToast?.id !== ev.id) {
        const match = notes.find((n) => n.id === ev.id);
        this.set({ readyToast: { id: ev.id, title: match?.title ?? 'Mind Flow note' } });
      }
    }
  }

  dispose(): void {
    this.stopPolling();
  }
}

export const notetakerStore = new NotetakerStore();

export function useNotetaker(): NotetakerStoreState {
  return useSyncExternalStore(notetakerStore.subscribe, notetakerStore.get);
}
