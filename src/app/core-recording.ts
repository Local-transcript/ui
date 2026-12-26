/**
 * The recording the core is making right now, whichever window (or `ltc`)
 * started it. A window that did not start it must never offer to delete it
 * (QA 13, bug 1): the core keeps recording after a window closes, and a
 * second window does not hold its recorder.
 */
import { coreCall, isCoreApp } from '../platform/core';

export interface CoreRecording {
  meetingId: string;
  state: 'recording' | 'paused' | 'error';
  /** Recorded time, pauses left out. */
  elapsedMs: number;
}

/** The core's `RECORDING_ACTIVE` refusal (code 3). The shell passes on its message only. */
export const RECORDING_ACTIVE_CODE = 3;
export const RECORDING_ACTIVE_MESSAGE = 'This meeting is still recording. Stop it first.';
/** Record pressed while the core records for another window. */
export const ALREADY_RECORDING_MESSAGE = 'A recording is already running. Stop it on Home first.';

/** Event name: the core's recording started, paused or stopped (`recording.state`). */
export const RECORDING_CHANGED = 'lt-recording-changed';

export class RecordingActiveError extends Error {
  constructor() {
    super(RECORDING_ACTIVE_MESSAGE);
  }
}

/** The core did not answer whether it records: nothing is deleted. */
export const CHECK_FAILED_MESSAGE = 'Could not check the recording. Try again.';

export class RecordingCheckError extends Error {
  constructor() {
    super(CHECK_FAILED_MESSAGE);
  }
}

/** A refusal of the core because the meeting is still recording (also before the shell passes codes on). */
export function isRecordingActive(err: unknown): boolean {
  if (err instanceof RecordingActiveError) return true;
  if (err && typeof err === 'object' && (err as { code?: unknown }).code === RECORDING_ACTIVE_CODE) return true;
  const text = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return text.includes(RECORDING_ACTIVE_MESSAGE);
}

type StatusAnswer = { state?: unknown; meetingId?: unknown; elapsedMs?: unknown };

/** The core's `recording.status` answer; undefined when there is none (an error, no answer in time). */
async function askStatus(): Promise<StatusAnswer | undefined> {
  try {
    const s = await coreCall<StatusAnswer | null>('recording.status');
    return s && typeof s === 'object' ? s : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Ask the core. null: it records nothing. undefined: not known (no core, no
 * answer, or an answer without a meeting id): keep what was known before.
 */
export async function coreRecordingNow(): Promise<CoreRecording | null | undefined> {
  if (!isCoreApp()) return undefined;
  const s = await askStatus();
  if (!s) return undefined;
  if (s.state === 'idle') return null;
  if (s.state !== 'recording' && s.state !== 'paused' && s.state !== 'error') return undefined;
  if (typeof s.meetingId !== 'string' || !s.meetingId) return undefined;
  return { meetingId: s.meetingId, state: s.state, elapsedMs: Number(s.elapsedMs) || 0 };
}

/**
 * Refuse when the core is recording (or still saving) this meeting. Works with a
 * core that has no refusal of its own, so a core that does not answer is a
 * refusal too: an older core would delete a running recording (review 1, finding 3).
 */
export async function assertNotRecording(id: string): Promise<void> {
  if (!isCoreApp()) return;
  const s = await askStatus();
  if (!s) throw new RecordingCheckError();
  if (s.state !== 'idle' && s.meetingId === id) throw new RecordingActiveError();
}

/**
 * Delete an unfinished recording: its audio, then its record. Never the one
 * the core is recording: this window asks first (an older core has no
 * refusal), and a refusal of a newer core stops it with everything kept.
 * Other failures are passed over, as before (the audio may be gone already).
 */
export async function discardUnlessRecording(
  id: string,
  remove: { audio: (id: string) => Promise<void>; record: (id: string) => Promise<void> },
): Promise<void> {
  await assertNotRecording(id);
  for (const step of [remove.audio, remove.record]) {
    try {
      await step(id);
    } catch (err) {
      if (isRecordingActive(err)) throw new RecordingActiveError();
    }
  }
}
