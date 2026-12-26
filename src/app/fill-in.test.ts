import { beforeEach, describe, expect, it, vi } from 'vitest';

const coreCall = vi.fn();
vi.mock('../platform/core', async (orig) => ({ ...(await orig<typeof import('../platform/core')>()), coreCall: (...a: unknown[]) => coreCall(...a) }));

import {
  CHANGED_MESSAGE,
  TOO_LONG_MESSAGE,
  UNUSABLE_MESSAGE,
  aiPoints,
  fillIn,
  plainFillInError,
  readFilled,
  setPoint,
  splitView,
} from './fill-in';
import { OLD_CORE_LINE } from './notes';
import type { NotesEnhanced } from '../domain/meeting';

const enhanced: NotesEnhanced = {
  blocks: [
    { kind: 'owner', text: 'Budget' },
    { kind: 'ai', text: 'Moved to March' },
    { kind: 'ai', text: 'Ask Ann', removed: true },
  ],
  model: 'm',
  createdAt: 5,
  basedOnVersion: 2,
  destination: null,
};

beforeEach(() => coreCall.mockReset());

describe('Fill in notes refusals, in plain words', () => {
  it.each([
    ['Your notes changed while the AI was working; press Fill in notes again.', CHANGED_MESSAGE],
    ['The notes changed since you read them.', CHANGED_MESSAGE],
    ['The AI reply could not be used, so nothing was added', UNUSABLE_MESSAGE],
    ['This meeting is too long for Fill in notes in this version', TOO_LONG_MESSAGE],
    ['Unknown method: notes.enhance', OLD_CORE_LINE],
    ['The meeting was deleted', 'This meeting was deleted, so nothing was added.'],
    ['Busy: notes.enhance is already running', 'Fill in notes is already running for this meeting. Wait for it to finish.'],
    ['No transcript for this meeting', 'Fill in notes uses the transcript. Transcribe the meeting first.'],
    ['No AI preset set up', 'Fill in notes needs an AI. Choose one in Settings > Summaries.'],
    ['Disk full.', 'Fill in notes did not work: Disk full. Your notes are unchanged.'],
  ])('%s', (message, plain) => {
    expect(plainFillInError(new Error(message))).toBe(plain);
    expect(plainFillInError(message)).toBe(plain); // the shell passes a string
  });

  it('says the size cap and the changed lines leave the notes unchanged', () => {
    expect(TOO_LONG_MESSAGE).toMatch(/unchanged/);
    expect(UNUSABLE_MESSAGE).toMatch(/nothing was added/);
    expect(plainFillInError('')).toBe('Fill in notes did not work. Your notes are unchanged.');
  });
});

describe('the Fill in notes view', () => {
  it('reads the view and the AI points from notes.get', async () => {
    coreCall.mockResolvedValue({
      text: 'Budget',
      version: 2,
      enhanced,
      view: [
        { kind: 'owner', text: 'Budget' },
        { kind: 'ai', text: 'Moved to March', index: 1 },
        { kind: 'ai', text: 'Ask Ann', removed: true, index: 2, orphan: true },
        { kind: 'other', text: 'x' },
        { kind: 'ai' },
      ],
    });
    const f = await readFilled('m1');
    expect(coreCall).toHaveBeenCalledWith('notes.get', { meetingId: 'm1' });
    expect(f.enhanced).toEqual(enhanced);
    expect(f.view).toEqual([
      { kind: 'owner', text: 'Budget' },
      { kind: 'ai', text: 'Moved to March', index: 1 },
      { kind: 'ai', text: 'Ask Ann', removed: true, index: 2, orphan: true },
    ]);
    expect(aiPoints(f.enhanced)).toBe(2);
  });

  it('is empty before the first Fill in notes', async () => {
    coreCall.mockResolvedValue({ text: 'a', version: 1, view: [] });
    expect(await readFilled('m1')).toEqual({ view: [], enhanced: null });
    expect(aiPoints(null)).toBe(0);
  });

  it('keeps the AI points whose line is gone for the end', () => {
    const { placed, orphans } = splitView([
      { kind: 'ai', text: 'gone', index: 3, orphan: true },
      { kind: 'owner', text: 'a' },
      { kind: 'ai', text: 'under a', index: 1 },
    ]);
    expect(placed.map((l) => l.text)).toEqual(['a', 'under a']);
    expect(orphans.map((l) => l.text)).toEqual(['gone']);
  });

  it('asks the core only: notes.enhance with the AI setting, notes.setBlock with the Fill in it belongs to', async () => {
    coreCall.mockResolvedValue(enhanced);
    const config = { preset: 'ollama', model: 'llama' } as never;
    await fillIn('m1', config);
    await setPoint('m1', 2, false, 5);
    expect(coreCall.mock.calls).toEqual([
      ['notes.enhance', { meetingId: 'm1', config }],
      ['notes.setBlock', { meetingId: 'm1', index: 2, removed: false, createdAt: 5 }],
    ]);
  });
});
