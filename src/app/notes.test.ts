import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONFLICT_MESSAGE,
  DELETED_MESSAGE,
  MERGE_HEADING,
  NOT_SAVED_MESSAGE,
  NOTES_MAX_CHARS,
  NotesSession,
  TOO_LONG_NOTES_MESSAGE,
  OLD_CORE_LINE,
  mergeNotes,
  type NotesApi,
} from './notes';
import { versionAtLeast } from '../platform/core';

/** One meeting's notes as the core keeps them, with the core's rules. */
function fakeCore(start = { text: '', version: 0 }) {
  const state = { ...start, deleted: false, old: false, loseNextAnswer: false, hold: null as null | Promise<void> };
  const calls: Array<{ text: string; base: number }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const api: NotesApi = {
    async get() {
      if (state.old) throw new Error('Unknown method: notes.get');
      if (state.deleted) throw new Error('No such meeting');
      return { text: state.text, version: state.version, updatedAt: 1 };
    },
    async save(_id, text, base) {
      if (state.old) throw new Error('Unknown method: notes.save');
      calls.push({ text, base });
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (state.hold) await state.hold;
        if (state.deleted) return { version: 0, deleted: true };
        if ([...text].length > NOTES_MAX_CHARS) throw new Error(`The notes are too long (limit ${NOTES_MAX_CHARS} characters).`);
        if (base !== state.version) throw new Error('These notes were changed in another window.');
        state.text = text;
        state.version++;
        if (state.loseNextAnswer) {
          state.loseNextAnswer = false;
          throw new Error('The background part of the app did not answer.');
        }
        return { version: state.version };
      } finally {
        inFlight--;
      }
    },
  };
  return { api, state, calls, maxInFlight: () => maxInFlight };
}

const T = { debounceMs: 1500, maxWaitMs: 2000, retryMs: 3000 };

async function opened(api: NotesApi): Promise<NotesSession> {
  const s = new NotesSession('m1', api, T, () => Date.now());
  await s.load();
  return s;
}

describe('mergeNotes', () => {
  it('keeps their text when this window added nothing', () => {
    expect(mergeNotes('a\nb', 'a', 'a')).toBe('a\nb');
  });
  it('adds the lines typed here under one heading', () => {
    expect(mergeNotes('a\nfrom B', 'a', 'a\nfrom A')).toBe(`a\nfrom B\n${MERGE_HEADING}\nfrom A`);
  });
  it('merging again adds nothing, and the heading is not repeated', () => {
    const once = mergeNotes('a\nfrom B', 'a', 'a\nfrom A');
    expect(mergeNotes(once, 'a', 'a\nfrom A')).toBe(once);
    const more = mergeNotes(once, 'a', 'a\nfrom A\nsecond');
    expect(more.split(MERGE_HEADING).length).toBe(2);
    expect(more.endsWith('second')).toBe(true);
  });
  it('lines this window deleted or left empty are not brought back', () => {
    expect(mergeNotes('a\nb\nc', 'a\nb', 'a\n\n')).toBe('a\nb\nc');
  });
});

describe('NotesSession', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  it('saves 1.5 s after typing stops', async () => {
    const core = fakeCore();
    const s = await opened(core.api);
    s.edit('hello');
    await vi.advanceTimersByTimeAsync(1400);
    expect(core.calls).toHaveLength(0);
    expect(s.status).toBe('unsaved');
    await vi.advanceTimersByTimeAsync(200);
    expect(core.calls).toEqual([{ text: 'hello', base: 0 }]);
    expect(s.status).toBe('saved');
  });

  it('saves at the latest 2 s after the first unsaved key while typing goes on', async () => {
    const core = fakeCore();
    const s = await opened(core.api);
    let text = '';
    for (let t = 0; t < 1900; t += 100) {
      text += 'x';
      s.edit(text);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(core.calls).toHaveLength(0);
    s.edit(`${text}y`);
    await vi.advanceTimersByTimeAsync(100);
    expect(core.calls).toHaveLength(1);
  });

  it('runs one save at a time and bases the next on the returned version', async () => {
    const core = fakeCore();
    const s = await opened(core.api);
    let release!: () => void;
    core.state.hold = new Promise((r) => (release = r));
    s.edit('one');
    await vi.advanceTimersByTimeAsync(1500);
    s.edit('one\ntwo');
    await vi.advanceTimersByTimeAsync(5000);
    expect(core.calls).toHaveLength(1);
    core.state.hold = null;
    release();
    await vi.advanceTimersByTimeAsync(2100);
    expect(core.calls).toEqual([
      { text: 'one', base: 0 },
      { text: 'one\ntwo', base: 1 },
    ]);
    expect(core.maxInFlight()).toBe(1);
    expect(core.state.text).toBe('one\ntwo');
  });

  it('flush saves right away (blur, window close)', async () => {
    const core = fakeCore();
    const s = await opened(core.api);
    s.edit('quick');
    await s.flush();
    expect(core.state.text).toBe('quick');
    expect(s.status).toBe('saved');
  });

  it('two windows typing at once keep both texts and end up the same', async () => {
    const core = fakeCore({ text: 'agenda', version: 1 });
    const a = await opened(core.api);
    const b = await opened(core.api);
    a.edit('agenda\nfrom A');
    b.edit('agenda\nfrom B');
    await a.flush();
    await b.flush();
    expect(b.message).toBe(CONFLICT_MESSAGE);
    expect(core.state.text).toBe(`agenda\nfrom A\n${MERGE_HEADING}\nfrom B`);
    expect(b.text).toBe(core.state.text);
    // The event reaches A: no local edits, so it takes the merged text.
    await a.remote();
    expect(a.text).toBe(core.state.text);
    expect(a.message).toBeNull();
  });

  it('another window saved while this one has edits: the own text stays, the save merges', async () => {
    const core = fakeCore();
    const a = await opened(core.api);
    const b = await opened(core.api);
    b.edit('B');
    await b.flush();
    a.edit('A');
    await a.remote();
    expect(a.text).toBe('A');
    await a.flush();
    expect(core.state.text).toBe(`B\n${MERGE_HEADING}\nA`);
  });

  it('a lost answer to a save that went through is no conflict', async () => {
    const core = fakeCore();
    const s = await opened(core.api);
    core.state.loseNextAnswer = true;
    s.edit('kept');
    await s.flush();
    expect(s.message).toBeNull();
    expect(s.status).toBe('saved');
    s.edit('kept\nmore');
    await s.flush();
    expect(core.calls.at(-1)).toEqual({ text: 'kept\nmore', base: 1 });
  });

  it('a save without an answer is tried again and says so', async () => {
    const core = fakeCore();
    const s = await opened(core.api);
    const save = core.api.save;
    let fail = true;
    core.api.save = async (...args) => {
      if (fail) throw new Error('The background part of the app did not answer.');
      return save(...args);
    };
    s.edit('try');
    await s.flush();
    expect(s.status).toBe('retrying');
    expect(s.message).toBe(NOT_SAVED_MESSAGE);
    fail = false;
    await vi.advanceTimersByTimeAsync(3000);
    expect(core.state.text).toBe('try');
    expect(s.message).toBeNull();
  });

  it('the meeting was deleted elsewhere: the text stays, saving stops', async () => {
    const core = fakeCore();
    const s = await opened(core.api);
    core.state.deleted = true;
    s.edit('my notes');
    await s.flush();
    expect(s.status).toBe('deleted');
    expect(s.message).toBe(DELETED_MESSAGE);
    expect(s.text).toBe('my notes');
    s.edit('my notes!');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(core.calls).toHaveLength(1);
  });

  it('notes over the core limit: says so at once, never sends or retries, and saves once shortened', async () => {
    const core = fakeCore({ text: 'kept', version: 1 });
    const s = await opened(core.api);
    const big = 'x'.repeat(NOTES_MAX_CHARS + 1);
    s.edit(big);
    expect(s.status).toBe('tooLong');
    expect(s.message).toBe(TOO_LONG_NOTES_MESSAGE);
    await s.flush(); // blur / window close: returns, does not loop
    await vi.advanceTimersByTimeAsync(30_000);
    expect(core.calls).toHaveLength(0);
    expect(s.text).toBe(big); // nothing typed is dropped from the field
    expect(core.state.text).toBe('kept');
    s.edit('x'.repeat(NOTES_MAX_CHARS));
    await vi.advanceTimersByTimeAsync(1500);
    expect(core.calls).toHaveLength(1);
    expect(core.state.text).toHaveLength(NOTES_MAX_CHARS);
    expect(s.status).toBe('saved');
    expect(s.message).toBeNull();
  });

  it('counts characters like the core: 120 000 emoji fit, one more does not', async () => {
    const core = fakeCore();
    const s = await opened(core.api);
    s.edit('😀'.repeat(NOTES_MAX_CHARS)); // 240 000 UTF-16 units
    await s.flush();
    expect(s.status).toBe('saved');
    s.edit('😀'.repeat(NOTES_MAX_CHARS + 1));
    expect(s.status).toBe('tooLong');
  });

  it('a core that refuses the notes as too long is not asked again and again', async () => {
    const core = fakeCore({ text: '', version: 0 });
    core.api.save = vi.fn(async () => {
      throw new Error('The notes are too long (limit 100000 characters).');
    });
    const s = await opened(core.api);
    s.edit('a smaller core limit');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(core.api.save).toHaveBeenCalledTimes(1);
    expect(s.status).toBe('tooLong');
    expect(s.message).toBe(TOO_LONG_NOTES_MESSAGE);
    expect(s.text).toBe('a smaller core limit');
  });

  it('an old core without notes: unavailable with one plain line', async () => {
    const core = fakeCore();
    core.state.old = true;
    const s = await opened(core.api);
    expect(s.status).toBe('unavailable');
    expect(s.message).toBe(OLD_CORE_LINE);
    s.edit('x');
    expect(s.text).toBe('');
  });
});

describe('versionAtLeast', () => {
  it('compares versions number by number', () => {
    expect(versionAtLeast('0.4.0', '0.4.0')).toBe(true);
    expect(versionAtLeast('0.10.0', '0.4.0')).toBe(true);
    expect(versionAtLeast('v1.0.0-beta', '0.4.0')).toBe(true);
    expect(versionAtLeast('0.3.1', '0.4.0')).toBe(false);
    expect(versionAtLeast('', '0.4.0')).toBe(false);
  });
});
