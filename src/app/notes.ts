/**
 * The owner's notes of a meeting (core 0.4.0, `notes.get` / `notes.save`).
 * The core keeps them; each window keeps a session per meeting that saves
 * typed text by itself and merges with another window's text when both typed.
 *
 * Rules (plan section 7, H3, M2, L4):
 * - Save 1.5 s after typing stops, at the latest 2 s after the first unsaved
 *   key, and on blur or window close. One save at a time per window; the next
 *   one is based on the version the last one returned.
 * - Another window saved (`meeting.notes`): no local edits, take its text;
 *   local edits, the own save will be refused and merges then.
 * - Refused because the notes changed: their text, then this window's lines
 *   added since its base that are not in their text yet, under one line
 *   "Also typed in another window:". Saved once more, with a message.
 * - The meeting was deleted: keep the text on screen, stop saving.
 *
 * The desktop shell passes only an error's message, not its code or data, so
 * a refused save reads the notes again to learn their text and version.
 */
import { useEffect, useReducer, useState } from 'react';
import { coreCall, coreVersion, isCoreApp, isOldCore, versionAtLeast } from '../platform/core';
import type { MeetingNotes } from '../domain/meeting';

/** The first core with notes. */
export const NOTES_CORE_VERSION = '0.4.0';
/** Event names: the core's, and the page's own one App.tsx sends for it. */
export const NOTES_EVENT = 'meeting.notes';
export const NOTES_CHANGED = 'lt-notes-changed';

export const MERGE_HEADING = 'Also typed in another window:';
export const CONFLICT_MESSAGE =
  'These notes were also changed in another window. Both texts are kept: your new lines are at the end, under "Also typed in another window".';
export const DELETED_MESSAGE = 'This meeting was deleted in another window; copy your notes if you need them.';
export const OLD_CORE_LINE = 'Notes need a newer background part of the app (version 0.4.0 or later). Update the app to take notes.';
export const NOT_SAVED_MESSAGE = 'Your notes are not saved yet. The app keeps trying.';
/** The core's limit for notes (`MAX_NOTES_CHARS`), in characters (code points). */
export const NOTES_MAX_CHARS = 120_000;
export const TOO_LONG_NOTES_MESSAGE =
  'Your notes are too long to save (limit 120,000 characters). Nothing is saved until you shorten them, so copy them somewhere if you need all of it.';

/** Over the core's limit? It counts Unicode code points, not UTF-16 units. */
export const notesTooLong = (text: string): boolean => text.length > NOTES_MAX_CHARS && [...text].length > NOTES_MAX_CHARS;
const isTooLong = (err: unknown): boolean => /too long/i.test(err instanceof Error ? err.message : String(err));

export interface NotesApi {
  get(meetingId: string): Promise<MeetingNotes>;
  save(meetingId: string, text: string, baseVersion: number): Promise<{ version: number; deleted?: boolean }>;
}

export const coreNotesApi: NotesApi = {
  get: async (meetingId) => {
    const r = await coreCall<Partial<MeetingNotes> | null>('notes.get', { meetingId });
    return { text: typeof r?.text === 'string' ? r.text : '', version: Number(r?.version ?? 0), updatedAt: Number(r?.updatedAt ?? 0) };
  },
  save: (meetingId, text, baseVersion) => coreCall('notes.save', { meetingId, text, baseVersion }),
};

const lineKey = (line: string): string => line.replace(/\s+$/, '');

/**
 * Their text, then the lines `mine` added since `base` that their text does
 * not have yet, under one heading. Empty lines are not carried over. The same
 * inputs give the same text, and merging again adds nothing.
 */
export function mergeNotes(theirs: string, base: string, mine: string): string {
  const had = new Map<string, number>();
  for (const l of base.split('\n')) had.set(lineKey(l), (had.get(lineKey(l)) ?? 0) + 1);
  const known = new Set(theirs.split('\n').map(lineKey));
  const added: string[] = [];
  for (const l of mine.split('\n')) {
    const k = lineKey(l);
    const left = had.get(k) ?? 0;
    if (left > 0) {
      had.set(k, left - 1);
      continue;
    }
    if (!k.trim() || k === MERGE_HEADING || known.has(k)) continue;
    known.add(k);
    added.push(k);
  }
  if (added.length === 0) return theirs;
  const head = theirs.split('\n').map(lineKey).includes(MERGE_HEADING) ? [] : [MERGE_HEADING];
  const start = theirs === '' ? '' : theirs.endsWith('\n') ? theirs : `${theirs}\n`;
  return start + [...head, ...added].join('\n');
}

export type NotesStatus = 'loading' | 'saved' | 'unsaved' | 'saving' | 'retrying' | 'tooLong' | 'deleted' | 'unavailable' | 'unreadable';

export interface NotesTiming {
  debounceMs: number;
  maxWaitMs: number;
  retryMs: number;
}
export const NOTES_TIMING: NotesTiming = { debounceMs: 1500, maxWaitMs: 2000, retryMs: 3000 };

/** One meeting's notes in this window. */
export class NotesSession {
  text = '';
  status: NotesStatus = 'loading';
  /** A message to show (conflict, deleted, not saved); null when all is well. */
  message: string | null = null;
  /** The text and version this window last read or saved. */
  private baseText = '';
  private baseVersion = 0;
  private lastEdit = 0;
  /** When the first key since the last save was typed (max wait counts from it). */
  private dirtySince: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> | null = null;
  private stopped = false;
  private closed = false;
  private listeners = new Set<() => void>();

  constructor(
    readonly meetingId: string,
    private api: NotesApi = coreNotesApi,
    private timing: NotesTiming = NOTES_TIMING,
    private now: () => number = () => Date.now(),
  ) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const l of this.listeners) l();
  }

  get loaded(): boolean {
    return this.status !== 'loading' && this.status !== 'unreadable' && this.status !== 'unavailable';
  }

  /** Read the notes; tried again later when it fails. */
  async load(): Promise<void> {
    try {
      const r = await this.api.get(this.meetingId);
      if (this.closed) return;
      this.text = this.baseText = r.text;
      this.baseVersion = r.version;
      this.status = 'saved';
      this.message = null;
    } catch (err) {
      if (this.closed) return;
      if (isOldCore(err)) {
        this.status = 'unavailable';
        this.message = OLD_CORE_LINE;
      } else {
        this.status = 'unreadable';
        this.message = 'Your notes could not be read. The app tries again in a moment.';
        this.later(() => void this.load(), this.timing.retryMs);
      }
    }
    this.changed();
  }

  /** The person typed: the whole text as it is now. */
  edit(text: string): void {
    if (!this.loaded || text === this.text) return;
    this.text = text;
    if (this.stopped) return this.changed();
    if (text === this.baseText && !this.saving) {
      this.dirtySince = null;
      this.clearTimer();
      this.status = 'saved';
      return this.changed();
    }
    const now = this.now();
    this.lastEdit = now;
    this.dirtySince ??= now;
    if (!this.saving && notesTooLong(text)) return void this.save(); // shows "too long" at once
    if (!this.saving) this.status = 'unsaved';
    this.schedule();
    this.changed();
  }

  /** Save now what is not saved yet (blur, window close, leaving the screen). */
  flush(): Promise<void> {
    if (this.stopped || !this.loaded) return Promise.resolve();
    // A save that failed waits for its retry, and too long notes wait for the person;
    // flushing again would only hammer the core or loop.
    const again = (): Promise<void> => (this.status === 'retrying' || this.status === 'tooLong' ? Promise.resolve() : this.flush());
    if (this.saving) return this.saving.then(again);
    if (!this.dirty()) return Promise.resolve();
    this.clearTimer();
    // A refused save merges; the merged text is saved in the same flush.
    return this.save().then(again);
  }

  /** Another window (or this one) saved the notes of some meeting: read ours again. */
  async remote(): Promise<void> {
    if (!this.loaded || this.stopped || this.saving) return;
    let r: MeetingNotes;
    try {
      r = await this.api.get(this.meetingId);
    } catch {
      return; // A deleted meeting, or no answer: the next save tells.
    }
    // Its own save, an older read, or a save started meanwhile: nothing to take.
    if (this.closed || this.saving || r.version <= this.baseVersion) return;
    // Local edits: the own save is refused and merges then.
    if (this.text !== this.baseText) return;
    this.text = this.baseText = r.text;
    this.baseVersion = r.version;
    this.status = 'saved';
    this.changed();
  }

  /** Leave: save what is left, then stop. */
  async close(): Promise<void> {
    await this.flush().catch(() => undefined);
    this.closed = true;
    this.clearTimer();
  }

  private dirty(): boolean {
    return this.text !== this.baseText;
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private later(run: () => void, ms: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.closed) run();
    }, Math.max(0, ms));
  }

  private schedule(): void {
    if (this.saving || this.stopped || !this.dirty()) return;
    const now = this.now();
    const since = this.dirtySince ?? now;
    const due = Math.min(this.lastEdit + this.timing.debounceMs, since + this.timing.maxWaitMs);
    this.later(() => void this.save(), due - now);
  }

  private save(): Promise<void> {
    if (this.saving) return this.saving;
    if (this.stopped || this.closed || !this.dirty()) return Promise.resolve();
    if (notesTooLong(this.text)) {
      // The core refuses these; wait for the person to shorten them, without retrying.
      this.clearTimer();
      this.status = 'tooLong';
      this.message = TOO_LONG_NOTES_MESSAGE;
      this.changed();
      return Promise.resolve();
    }
    const text = this.text;
    const base = this.baseVersion;
    this.dirtySince = null;
    this.status = 'saving';
    this.changed();
    let retry = false;
    let tooLong = false;
    const run = async (): Promise<void> => {
      try {
        const r = await this.api.save(this.meetingId, text, base);
        if (r.deleted) {
          this.stopped = true;
          this.status = 'deleted';
          this.message = DELETED_MESSAGE;
          return;
        }
        this.baseText = text;
        this.baseVersion = Number(r.version);
        if (this.message === NOT_SAVED_MESSAGE || this.message === TOO_LONG_NOTES_MESSAGE) this.message = null;
      } catch (err) {
        if (isTooLong(err)) {
          // Refused for its size (a core with a smaller limit): same as above, no retry.
          tooLong = true;
          return;
        }
        if (isOldCore(err)) {
          this.stopped = true;
          this.status = 'unavailable';
          this.message = OLD_CORE_LINE;
          return;
        }
        let cur: MeetingNotes;
        try {
          cur = await this.api.get(this.meetingId);
        } catch {
          retry = true;
          return;
        }
        if (cur.version === base) {
          retry = true; // Not refused for a newer version: some other trouble. Try again.
        } else if (cur.text === text) {
          // The save went through; only its answer was lost.
          this.baseText = text;
          this.baseVersion = cur.version;
        } else {
          // Another window saved meanwhile: keep both.
          const merged = mergeNotes(cur.text, this.baseText, this.text);
          this.baseText = cur.text;
          this.baseVersion = cur.version;
          if (merged !== this.text) this.text = merged;
          if (merged !== cur.text) {
            this.message = CONFLICT_MESSAGE;
            this.dirtySince = this.now();
            this.lastEdit = 0; // save the merged text right away
          }
        }
      }
    };
    this.saving = run().finally(() => {
      this.saving = null;
      if (this.stopped) return this.changed();
      if (tooLong) {
        this.status = 'tooLong';
        this.message = TOO_LONG_NOTES_MESSAGE;
      } else if (retry) {
        this.message = NOT_SAVED_MESSAGE;
        this.status = 'retrying';
        this.dirtySince ??= this.now();
        this.later(() => void this.save(), this.timing.retryMs);
      } else if (this.dirty()) {
        this.status = 'unsaved';
        this.dirtySince ??= this.now();
        this.schedule();
      } else {
        this.status = 'saved';
      }
      this.changed();
    });
    return this.saving;
  }
}

/* ---------- one session per meeting in this window ---------- */

const sessions = new Map<string, { session: NotesSession; users: number }>();

/** The notes session of a meeting; give it back with `releaseNotes`. */
export function takeNotes(meetingId: string, api: NotesApi = coreNotesApi): NotesSession {
  const held = sessions.get(meetingId);
  if (held) {
    held.users++;
    return held.session;
  }
  const session = new NotesSession(meetingId, api);
  sessions.set(meetingId, { session, users: 1 });
  void session.load();
  return session;
}

/** The last user is gone: save what is left and drop the session. */
export function releaseNotes(session: NotesSession): void {
  const held = sessions.get(session.meetingId);
  if (!held || held.session !== session) return;
  if (--held.users > 0) return;
  sessions.delete(session.meetingId);
  void session.close();
}

/** The window closes or hides: save every meeting's notes now. */
export function flushAllNotes(): void {
  for (const { session } of sessions.values()) void session.flush();
}

/** A notes event came in (App.tsx): every open session reads its notes again. */
export function notesChangedElsewhere(): void {
  for (const { session } of sessions.values()) void session.remote();
  // The Fill in notes view (NotesView.tsx) reads its AI points again.
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(NOTES_CHANGED));
}

/* ---------- does this core have notes? ---------- */

let support: Promise<boolean> | null = null;
let known: boolean | null = null;
const supportListeners = new Set<() => void>();

/** The answer of notesSupported() once it is known (false outside the core app). */
export function notesKnownSupported(): boolean {
  return isCoreApp() && known === true;
}

/** True when the core is 0.4.0 or later and has `notes.get` (L5). */
export function notesSupported(): Promise<boolean> {
  if (!isCoreApp()) return Promise.resolve(false);
  support ??= (async () => {
    if (!versionAtLeast(coreVersion(), NOTES_CORE_VERSION)) return false;
    try {
      await coreCall('notes.get', { meetingId: '' });
      return true;
    } catch (err) {
      return !isOldCore(err);
    }
  })().then((yes) => {
    known = yes;
    supportListeners.forEach((l) => l());
    return yes;
  });
  return support;
}

/** For tests. */
export function resetNotesSupport(): void {
  support = null;
  known = null;
}

/** Null while still asking; true or false once the core answered. Not in the core app: false. */
export function useNotesSupport(): boolean | null {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    supportListeners.add(bump);
    void notesSupported().then(bump);
    return () => void supportListeners.delete(bump);
  }, []);
  if (!isCoreApp()) return false;
  return known;
}

/** The session of a meeting while the component shows it, re-rendering on each change. */
export function useNotesSession(meetingId: string | null, on: boolean): NotesSession | null {
  const [session, setSession] = useState<NotesSession | null>(null);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!meetingId || !on) return;
    const s = takeNotes(meetingId);
    setSession(s);
    const off = s.subscribe(bump);
    return () => {
      off();
      releaseNotes(s);
      setSession(null);
    };
  }, [meetingId, on]);
  return session;
}
