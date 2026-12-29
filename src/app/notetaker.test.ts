import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatNotetakerDuration,
  formatNotetakerExportMarkdown,
  formatTimestamp,
  normalizeNotetakerLevel,
  notetakerExportFilename,
  notetakerPhaseLabel,
  type NotetakerNote,
  type NotetakerSegment,
  type NotetakerStatus,
} from '../domain/notetaker';
import {
  NOTETAKER_CHANGED_EVENT,
  NOTETAKER_POLL_MS,
  NOTETAKER_STATE_EVENT,
  NotetakerStore,
  type NotetakerApi,
} from './notetaker';
import { DEFAULT_OBSIDIAN, configFrom } from './obsidian';
import { DEFAULT_SHORTCUTS, SHORTCUT_LABELS, matches } from './shortcuts';
import { hashOf, routeFromHash } from './store.tsx';

function makeNote(overrides: Partial<NotetakerNote> = {}): NotetakerNote {
  return {
    id: 'nt-1',
    title: 'Morning ideas',
    mode: 'speaker',
    phase: 'ready',
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    durationMs: 42_000,
    segmentCount: 1,
    transcript: {
      markdown: '## Notes\n\nShip Mind Flow.',
      mode: 'llm',
      model: 'qwen',
      createdAt: 1_700_000_045_000,
    },
    ...overrides,
  };
}

function makeFakeApi(): {
  api: NotetakerApi;
  status: NotetakerStatus;
  notes: NotetakerNote[];
  segments: Map<string, NotetakerSegment[]>;
  statusCalls: number;
  startOpts: unknown[];
} {
  const state = {
    status: { active: null, processingIds: [] } as NotetakerStatus,
    notes: [] as NotetakerNote[],
    segments: new Map<string, NotetakerSegment[]>(),
    statusCalls: 0,
    startOpts: [] as unknown[],
  };

  const api: NotetakerApi = {
    status: vi.fn(async () => {
      state.statusCalls++;
      return structuredClone(state.status);
    }),
    start: vi.fn(async (opts) => {
      state.startOpts.push(opts);
      const id = `nt-${state.notes.length + 1}`;
      const title = opts.title || `Mind Flow ${state.notes.length + 1}`;
      state.status = {
        active: {
          id,
          title,
          phase: 'recording',
          mode: opts.mode ?? 'speaker',
          startedAt: Date.now(),
          elapsedMs: 0,
          levels: [-20],
        },
        processingIds: [],
      };
      state.notes.unshift(makeNote({ id, title, phase: 'recording', transcript: undefined, segmentCount: 0 }));
      return { id, title, phase: 'recording' as const, inputs: ['USB Mic'] };
    }),
    stop: vi.fn(async () => {
      const active = state.status.active!;
      state.status = { active: null, processingIds: [active.id] };
      const note = state.notes.find((n) => n.id === active.id);
      if (note) note.phase = 'transcribing';
      return { id: active.id, phase: 'transcribing' as const, durationMs: 5000 };
    }),
    toggle: vi.fn(async (opts) => {
      if (state.status.active) {
        const res = await api.stop();
        return { action: 'stopped' as const, ...res };
      }
      const res = await api.start(opts);
      return { action: 'started' as const, ...res };
    }),
    pause: vi.fn(async () => {
      if (state.status.active) state.status.active.phase = 'paused';
      return null;
    }),
    resume: vi.fn(async () => {
      if (state.status.active) state.status.active.phase = 'recording';
      return null;
    }),
    list: vi.fn(async () => structuredClone(state.notes)),
    get: vi.fn(async (id) => {
      const note = state.notes.find((n) => n.id === id);
      if (!note) throw new Error(`Not found: ${id}`);
      return { note: structuredClone(note), segments: structuredClone(state.segments.get(id) ?? []) };
    }),
    rename: vi.fn(async (id, title) => {
      const note = state.notes.find((n) => n.id === id);
      if (note) note.title = title;
      return null;
    }),
    prepare: vi.fn(async (id, fallback) => {
      const note = state.notes.find((n) => n.id === id);
      if (note) {
        note.phase = 'ready';
        note.transcript = {
          markdown: fallback ? 'Clean paragraph.' : '## AI Summary\n\nPrepared.',
          mode: fallback ? 'fallback' : 'llm',
          model: fallback ? undefined : 'qwen',
          createdAt: Date.now(),
        };
      }
      return { id, phase: 'ready' as const };
    }),
    delete: vi.fn(async (id) => {
      state.notes = state.notes.filter((n) => n.id !== id);
      return null;
    }),
    exportObsidian: vi.fn(async (id) => {
      const note = state.notes.find((n) => n.id === id);
      if (!note) throw new Error(`Not found: ${id}`);
      const path = `/vault/Notetaker/${note.title}.md`;
      note.obsidian = { path, updatedAt: Date.now() };
      return { path, status: 'written' as const };
    }),
  };

  return {
    api,
    get status() {
      return state.status;
    },
    set status(s: NotetakerStatus) {
      state.status = s;
    },
    get notes() {
      return state.notes;
    },
    segments: state.segments,
    get statusCalls() {
      return state.statusCalls;
    },
    startOpts: state.startOpts,
  };
}

describe('notetaker domain helpers', () => {
  it('formats durations and timestamps cleanly', () => {
    expect(formatNotetakerDuration(0)).toBe('00:00');
    expect(formatNotetakerDuration(42_000)).toBe('00:42');
    expect(formatNotetakerDuration(3_661_000)).toBe('1:01:01');
    expect(formatTimestamp(65_000)).toBe('01:05');
  });

  it('formats phase labels with Halftone Window glyphs', () => {
    expect(notetakerPhaseLabel('recording')).toBe('[REC]');
    expect(notetakerPhaseLabel('transcribing')).toBe('[~] Transcribing');
    expect(notetakerPhaseLabel('preparing')).toBe('[~] Preparing');
    expect(notetakerPhaseLabel('ready')).toBe('[x] Ready');
    expect(notetakerPhaseLabel('failed')).toBe('[!] Failed');
  });

  it('normalizes dBFS and linear levels to 0..1', () => {
    expect(normalizeNotetakerLevel([])).toBe(0);
    expect(normalizeNotetakerLevel([-60])).toBeCloseTo(0.001, 3);
    expect(normalizeNotetakerLevel([0.5])).toBe(0.5);
  });

  it('formats Mind Flow note export Markdown with comprehensive and raw transcript sections', () => {
    const note = makeNote({ asrModel: 'base' });
    const segments: NotetakerSegment[] = [
      { id: 's1', sessionId: 'nt-1', sequence: 0, startMs: 0, endMs: 2000, text: 'First thought.' },
      { id: 's2', sessionId: 'nt-1', sequence: 1, startMs: 65_000, endMs: 68_000, text: 'Second thought.' },
    ];
    const md = formatNotetakerExportMarkdown(note, segments);
    expect(md).toContain('# Morning ideas\n');
    expect(md).toContain('- Source: Speaker');
    expect(md).toContain('- Duration: 00:42');
    expect(md).toContain('- ASR: base');
    expect(md).toContain('## Notes\n\nShip Mind Flow.');
    expect(md).toContain('## Raw Transcript');
    expect(md).toContain('- [00:00] First thought.');
    expect(md).toContain('- [01:05] Second thought.');
    expect(md.endsWith('\n')).toBe(true);

    const noSegments = formatNotetakerExportMarkdown(note, []);
    expect(noSegments).not.toContain('## Raw Transcript');

    const rawOnly = formatNotetakerExportMarkdown(makeNote({ transcript: undefined }), segments);
    expect(rawOnly).toContain('## Raw Transcript');
    expect(rawOnly).toContain('- [00:00] First thought.');
  });

  it('builds safe .md export filenames', () => {
    const note = makeNote({
      title: 'Q4: Roadmap / Ideas? *Final*',
      createdAt: Date.UTC(2026, 2, 15, 12, 0, 0),
    });
    const filename = notetakerExportFilename(note);
    expect(filename).toMatch(/^2026-03-1[456] Q4 Roadmap Ideas Final\.md$/);
    expect(filename).not.toMatch(/[\\/:*?"<>|]/);

    const fallback = notetakerExportFilename(makeNote({ id: 'nt-99', title: '///...///', createdAt: 0 }));
    expect(fallback).toBe('nt-99.md');
  });

  it('defaults Obsidian notetaker auto-export off with Notetaker subfolder', () => {
    expect(DEFAULT_OBSIDIAN.notetakerAutoExport).toBe(false);
    expect(DEFAULT_OBSIDIAN.notetakerSubfolder).toBe('Notetaker');
    expect(configFrom(undefined)).toMatchObject({
      enabled: false,
      vaultDir: '',
      subfolder: 'Meetings',
      notetakerAutoExport: false,
      notetakerSubfolder: 'Notetaker',
    });
    expect(
      configFrom({
        vaultDir: '/vault',
        notetakerAutoExport: true,
        notetakerSubfolder: 'Inbox/MindFlow',
      }),
    ).toMatchObject({
      vaultDir: '/vault',
      notetakerAutoExport: true,
      notetakerSubfolder: 'Inbox/MindFlow',
    });
    expect(configFrom({ notetakerAutoExport: 'yes', notetakerSubfolder: 42 })).toMatchObject({
      notetakerAutoExport: false,
      notetakerSubfolder: 'Notetaker',
    });
  });
});

describe('notetaker shortcut and routing', () => {
  it('registers Ctrl+Shift+M as default shortcut and matches key events', () => {
    expect(DEFAULT_SHORTCUTS.notetaker).toBe('Ctrl+Shift+M');
    expect(SHORTCUT_LABELS.notetaker).toContain('Mind Flow');
    const ev = { key: 'm', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false } as KeyboardEvent;
    expect(matches(ev, DEFAULT_SHORTCUTS.notetaker)).toBe(true);
  });

  it('parses and serializes #/notetaker routes', () => {
    expect(routeFromHash('#/notetaker')).toEqual({ name: 'notetaker' });
    expect(routeFromHash('#/notetaker/nt-42')).toEqual({ name: 'notetaker', id: 'nt-42' });
    expect(hashOf({ name: 'notetaker' })).toBe('#/notetaker');
    expect(hashOf({ name: 'notetaker', id: 'nt-42' })).toBe('#/notetaker/nt-42');
  });
});

describe('NotetakerStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('handles start, pause, resume, stop, rename, prepare, and remove', async () => {
    const fake = makeFakeApi();
    const store = new NotetakerStore(
      fake.api,
      () => true,
      () => true,
      { mode: () => 'speaker', microphone: () => 'USB Mic', output: () => undefined },
    );

    expect(await store.start()).toBe(true);
    expect(fake.startOpts[0]).toEqual({ mode: 'speaker', microphone: 'USB Mic' });
    expect(store.get().status.active?.phase).toBe('recording');
    const id = store.get().status.active!.id;

    await store.pause();
    expect(store.get().status.active?.phase).toBe('paused');

    await store.resume();
    expect(store.get().status.active?.phase).toBe('recording');

    expect(await store.stop()).toBe(true);
    expect(store.get().status.active).toBeNull();
    expect(store.get().status.processingIds).toEqual([id]);

    await store.select(id);
    expect(await store.rename(id, 'Renamed Thought')).toBe(true);
    expect(store.get().selected?.note.title).toBe('Renamed Thought');

    expect(await store.prepare(id, true)).toBe(true);
    expect(store.get().selected?.note.transcript?.mode).toBe('fallback');

    expect(await store.remove(id)).toBe(true);
    expect(store.get().notes).toHaveLength(0);
    expect(store.get().selected).toBeNull();
    store.dispose();
  });

  it('polls every 500ms while active or processing, and stops polling when idle', async () => {
    const fake = makeFakeApi();
    const store = new NotetakerStore(
      fake.api,
      () => true,
      () => false,
      { mode: () => 'speaker', microphone: () => undefined, output: () => undefined },
    );

    await store.toggle();
    const callsAfterStart = fake.statusCalls;
    await vi.advanceTimersByTimeAsync(NOTETAKER_POLL_MS * 3);
    expect(fake.statusCalls).toBeGreaterThanOrEqual(callsAfterStart + 3);

    // Become idle (no active, no processingIds) -> polling must stop.
    fake.status = { active: null, processingIds: [] };
    await vi.advanceTimersByTimeAsync(NOTETAKER_POLL_MS);
    const callsWhenIdle = fake.statusCalls;
    await vi.advanceTimersByTimeAsync(NOTETAKER_POLL_MS * 4);
    expect(fake.statusCalls).toBe(callsWhenIdle);
    store.dispose();
  });

  it('shows readyToast when transitioning to ready off #/notetaker, and suppresses it on #/notetaker', async () => {
    let onNotetaker = false;
    const fake = makeFakeApi();
    const store = new NotetakerStore(
      fake.api,
      () => true,
      () => onNotetaker,
      { mode: () => 'speaker', microphone: () => undefined, output: () => undefined },
    );

    await store.toggle();
    const id = store.get().status.active!.id;
    await store.toggle(); // stop -> transcribing

    // Simulate backend finishing
    fake.status = { active: null, processingIds: [] };
    fake.notes[0]!.phase = 'ready';
    fake.notes[0]!.title = 'Quick Note';
    await store.onCoreEvent({ type: NOTETAKER_CHANGED_EVENT, id, phase: 'ready' });
    expect(store.get().readyToast).toEqual({ id, title: 'Quick Note' });

    store.dismissToast();
    expect(store.get().readyToast).toBeNull();

    // When already on #/notetaker, no toast should appear.
    onNotetaker = true;
    await store.onCoreEvent({ type: NOTETAKER_STATE_EVENT });
    await store.onCoreEvent({ type: NOTETAKER_CHANGED_EVENT, id, phase: 'ready' });
    expect(store.get().readyToast).toBeNull();
    store.dispose();
  });

  it('degrades gracefully when not running with local-transcript-core', async () => {
    const fake = makeFakeApi();
    const store = new NotetakerStore(fake.api, () => false);
    expect(await store.refreshStatus()).toBeNull();
    expect(store.get().supported).toBe(false);
    expect(await store.toggle()).toBeNull();
    expect(await store.exportObsidian('nt-1')).toEqual({ path: null, status: 'off' });
    expect(fake.statusCalls).toBe(0);
    store.dispose();
  });

  it('exports a note to Obsidian and records the written path on the store', async () => {
    const fake = makeFakeApi();
    const store = new NotetakerStore(
      fake.api,
      () => true,
      () => true,
      { mode: () => 'speaker', microphone: () => undefined, output: () => undefined },
    );

    await store.start({ title: 'Vault note' });
    const id = store.get().status.active!.id;
    await store.stop();
    await store.select(id);

    const res = await store.exportObsidian(id);
    expect(res).toEqual({ path: '/vault/Notetaker/Vault note.md', status: 'written' });
    expect(fake.api.exportObsidian).toHaveBeenCalledWith(id);
    expect(store.get().selected?.note.obsidian?.path).toBe('/vault/Notetaker/Vault note.md');
    expect(store.get().notes[0]?.obsidian?.path).toBe('/vault/Notetaker/Vault note.md');
    store.dispose();
  });
});
