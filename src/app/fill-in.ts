/**
 * Fill in notes (core 0.4.0, plan sections 1 and 7, U4). On a press only, the
 * core sends the notes and the transcript to the AI chosen in Settings and
 * places the AI's points between the owner's lines; the owner's lines are
 * never changed. The app never calls an AI here and writes no file: it asks
 * the core (`notes.enhance`, `notes.setBlock`) and shows `notes.get`'s view.
 *
 * The desktop shell passes only an error's message, so refusals are told
 * apart by their words and said again in plain words.
 */
import { coreCall, isOldCore } from '../platform/core';
import type { NotesEnhanced, NotesViewLine } from '../domain/meeting';
import type { LlmConfig } from '../integrations/llm';
import { OLD_CORE_LINE } from './notes';

export const NOTHING_TO_ADD = 'Nothing to add: your notes already cover what the transcript says.';
export const CHANGED_MESSAGE = 'Your notes changed while the AI was working; press Fill in notes again.';
export const UNUSABLE_MESSAGE = 'The AI reply could not be used, so nothing was added. Your notes are unchanged; try again.';
export const TOO_LONG_MESSAGE = 'This meeting is too long for Fill in notes in this version. Your notes are unchanged.';
export const POINTS_CHANGED_MESSAGE = 'The AI points were changed in another window. They are shown as they are now.';

export interface FilledView {
  /** Current lines with the AI points between them; empty before the first Fill in notes. */
  view: NotesViewLine[];
  enhanced: NotesEnhanced | null;
}

const lines = (v: unknown): NotesViewLine[] =>
  Array.isArray(v)
    ? v.flatMap((l): NotesViewLine[] => {
        const r = l as Partial<NotesViewLine>;
        if ((r.kind !== 'owner' && r.kind !== 'ai') || typeof r.text !== 'string') return [];
        return [{ kind: r.kind, text: r.text, ...(r.removed ? { removed: true } : {}), ...(typeof r.index === 'number' ? { index: r.index } : {}), ...(r.orphan ? { orphan: true } : {}) }];
      })
    : [];

/** The notes as the core shows them, with the AI points placed. */
export async function readFilled(meetingId: string): Promise<FilledView> {
  const r = await coreCall<{ view?: unknown; enhanced?: NotesEnhanced | null } | null>('notes.get', { meetingId });
  const enhanced = r?.enhanced && Array.isArray(r.enhanced.blocks) ? r.enhanced : null;
  return { view: enhanced ? lines(r?.view) : [], enhanced };
}

/** Ask the core to fill in the notes; it answers once the AI did (may take a minute). */
export function fillIn(meetingId: string, config: LlmConfig): Promise<NotesEnhanced> {
  return coreCall<NotesEnhanced>('notes.enhance', { meetingId, config });
}

/** Keep or remove one AI point; `createdAt` says which Fill in notes it belongs to. */
export function setPoint(meetingId: string, index: number, removed: boolean, createdAt: number): Promise<NotesEnhanced> {
  return coreCall<NotesEnhanced>('notes.setBlock', { meetingId, index, removed, createdAt });
}

/** Lines placed by the core, with the AI points whose owner line is gone kept for the end. */
export function splitView(view: NotesViewLine[]): { placed: NotesViewLine[]; orphans: NotesViewLine[] } {
  return { placed: view.filter((l) => !l.orphan), orphans: view.filter((l) => l.orphan) };
}

/** How many AI points a Fill in notes added. */
export const aiPoints = (e: NotesEnhanced | null): number => (e ? e.blocks.filter((b) => b.kind === 'ai').length : 0);

/** A refusal of the core, in plain words. */
export function plainFillInError(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err ?? '')).trim();
  if (isOldCore(err)) return OLD_CORE_LINE;
  if (/too long/i.test(msg)) return TOO_LONG_MESSAGE;
  if (/could not be used|unreadable|reply/i.test(msg)) return UNUSABLE_MESSAGE;
  if (/changed/i.test(msg)) return CHANGED_MESSAGE;
  if (/deleted/i.test(msg)) return 'This meeting was deleted, so nothing was added.';
  if (/busy|already/i.test(msg)) return 'Fill in notes is already running for this meeting. Wait for it to finish.';
  if (/no transcript|transcribe/i.test(msg)) return 'Fill in notes uses the transcript. Transcribe the meeting first.';
  if (/preset|not set up|set up the ai|no ai|summaries are off/i.test(msg)) return 'Fill in notes needs an AI. Choose one in Settings > Summaries.';
  return msg ? `Fill in notes did not work: ${msg} Your notes are unchanged.` : 'Fill in notes did not work. Your notes are unchanged.';
}
