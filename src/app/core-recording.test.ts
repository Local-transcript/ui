import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setCoreMode } from '../platform/core';
import {
  CHECK_FAILED_MESSAGE,
  RECORDING_ACTIVE_MESSAGE,
  RecordingCheckError,
  RecordingActiveError,
  assertNotRecording,
  coreRecordingNow,
  discardUnlessRecording,
  isRecordingActive,
} from './core-recording';

/** The status answer of the fake core; a function to fail or change it. */
let status: unknown;
const invoke = vi.fn(async (_cmd: string, args: { method: string }) => {
  if (args.method !== 'recording.status') throw new Error(`unexpected ${args.method}`);
  if (typeof status === 'function') return (status as () => unknown)();
  return status;
});

beforeEach(() => {
  (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: { invoke } };
  setCoreMode(true);
  status = { state: 'idle', meetingId: null, elapsedMs: 0 };
  invoke.mockClear();
});
afterEach(() => setCoreMode(false));

const removers = () => {
  const audio = vi.fn(async (_id: string) => undefined);
  const record = vi.fn(async (_id: string) => undefined);
  return { audio, record };
};

describe('what the core records now', () => {
  it('reads a running recording', async () => {
    status = { state: 'recording', meetingId: 'm1', elapsedMs: 4200, chunks: 3 };
    expect(await coreRecordingNow()).toEqual({ meetingId: 'm1', state: 'recording', elapsedMs: 4200 });
  });

  it('reads a paused one', async () => {
    status = { state: 'paused', meetingId: 'm1', elapsedMs: 10 };
    expect((await coreRecordingNow())?.state).toBe('paused');
  });

  it('is null when the core records nothing', async () => {
    expect(await coreRecordingNow()).toBeNull();
  });

  it('is not known without an answer, without a meeting id, or outside the desktop app', async () => {
    status = () => {
      throw new Error('core gone');
    };
    expect(await coreRecordingNow()).toBeUndefined();
    status = { state: 'recording' };
    expect(await coreRecordingNow()).toBeUndefined();
    setCoreMode(false);
    status = { state: 'recording', meetingId: 'm1' };
    expect(await coreRecordingNow()).toBeUndefined();
  });
});

describe('the refusal of a newer core', () => {
  it('is known by its message (the shell passes on the text only) or its code', () => {
    expect(isRecordingActive(new Error(RECORDING_ACTIVE_MESSAGE))).toBe(true);
    expect(isRecordingActive(RECORDING_ACTIVE_MESSAGE)).toBe(true);
    expect(isRecordingActive({ code: 3, message: 'x' })).toBe(true);
    expect(isRecordingActive(new RecordingActiveError())).toBe(true);
    expect(isRecordingActive(new Error('Meeting not found'))).toBe(false);
  });
});

describe('deleting an unfinished recording (U3, U4)', () => {
  it('never deletes the meeting the core records (an older core has no refusal)', async () => {
    status = { state: 'recording', meetingId: 'm1', elapsedMs: 1 };
    const remove = removers();
    await expect(discardUnlessRecording('m1', remove)).rejects.toThrow(RECORDING_ACTIVE_MESSAGE);
    expect(remove.audio).not.toHaveBeenCalled();
    expect(remove.record).not.toHaveBeenCalled();
  });

  it('deletes a real unfinished recording as before', async () => {
    const remove = removers();
    await discardUnlessRecording('m1', remove);
    expect(remove.audio).toHaveBeenCalledWith('m1');
    expect(remove.record).toHaveBeenCalledWith('m1');
  });

  it('deletes one while the core records another meeting', async () => {
    status = { state: 'recording', meetingId: 'm2', elapsedMs: 1 };
    const remove = removers();
    await discardUnlessRecording('m1', remove);
    expect(remove.record).toHaveBeenCalledWith('m1');
  });

  it('passes over other failures, as before (the audio may be gone already)', async () => {
    const remove = removers();
    remove.audio.mockRejectedValueOnce(new Error('No such recording'));
    await discardUnlessRecording('m1', remove);
    expect(remove.record).toHaveBeenCalledWith('m1');
  });

  it('refuses when the core does not answer whether it records (review 1, finding 3)', async () => {
    for (const fail of [
      () => {
        throw new Error('The background part of the app did not answer. Try again.');
      },
      () => null,
      () => 'odd',
    ]) {
      status = fail;
      const remove = removers();
      const err = await discardUnlessRecording('m1', remove).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RecordingCheckError);
      expect((err as Error).message).toBe('Could not check the recording. Try again.');
      expect(remove.audio).not.toHaveBeenCalled();
      expect(remove.record).not.toHaveBeenCalled();
    }
  });

  it('stops at RECORDING_ACTIVE with everything kept and the message shown', async () => {
    // The recording began just after the window's check: the core refuses.
    const remove = removers();
    remove.audio.mockRejectedValueOnce(new Error(RECORDING_ACTIVE_MESSAGE));
    const err = await discardUnlessRecording('m1', remove).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecordingActiveError);
    expect((err as Error).message).toBe('This meeting is still recording. Stop it first.');
    expect(remove.record).not.toHaveBeenCalled();
  });

  it('stops when the record delete is refused', async () => {
    const remove = removers();
    remove.record.mockRejectedValueOnce({ code: 3, message: RECORDING_ACTIVE_MESSAGE });
    await expect(discardUnlessRecording('m1', remove)).rejects.toThrow(RECORDING_ACTIVE_MESSAGE);
  });
});

describe('recover and delete of a meeting', () => {
  it('are refused only for the meeting the core records', async () => {
    status = { state: 'recording', meetingId: 'm1', elapsedMs: 1 };
    await expect(assertNotRecording('m1')).rejects.toThrow(RECORDING_ACTIVE_MESSAGE);
    await expect(assertNotRecording('m2')).resolves.toBeUndefined();
  });

  it('are refused while the core still saves the meeting (a state this window does not know)', async () => {
    status = { state: 'stopping', meetingId: 'm1', elapsedMs: 1 };
    await expect(assertNotRecording('m1')).rejects.toThrow(RECORDING_ACTIVE_MESSAGE);
    await expect(assertNotRecording('m2')).resolves.toBeUndefined();
  });

  it('are refused when the core does not answer, and not checked outside the desktop app', async () => {
    status = () => {
      throw new Error('core gone');
    };
    await expect(assertNotRecording('m1')).rejects.toThrow(CHECK_FAILED_MESSAGE);
    setCoreMode(false);
    await expect(assertNotRecording('m1')).resolves.toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
