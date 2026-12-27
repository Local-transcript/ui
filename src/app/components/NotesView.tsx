import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Meeting, NotesViewLine } from '../../domain/meeting';
import { llmConfigProblem, summaryDestination } from '../../integrations/llm';
import { useApp } from '../store';
import { NOT_SAVED_MESSAGE, NOTES_CHANGED, TOO_LONG_NOTES_MESSAGE, type NotesSession } from '../notes';
import {
  aiPoints,
  fillIn,
  NOTHING_TO_ADD,
  plainFillInError,
  POINTS_CHANGED_MESSAGE,
  readFilled,
  setPoint,
  splitView,
  type FilledView,
} from '../fill-in';
import { ConfirmButton } from './ConfirmButton';

/**
 * Fill in notes (U4): on a press only, the core asks the AI chosen in Settings
 * to add what the owner's notes miss. The owner's lines stay as typed; the AI
 * points are shown grey under the line they follow, each with Remove / Keep.
 * `onRunning` makes the notes field read-only while it runs (plan M3.4).
 */
export function NotesView({
  m,
  session,
  onRunning,
}: {
  m: Meeting;
  session: NotesSession | null;
  onRunning: (running: boolean) => void;
}): React.JSX.Element {
  const { llmConfig, go } = useApp();
  const [filled, setFilled] = useState<FilledView | null>(null);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState<number | null>(null);
  const alive = useRef(true);

  const reload = useCallback(async () => {
    try {
      const f = await readFilled(m.id);
      if (alive.current) setFilled(f);
    } catch {
      // The notes field says when the notes cannot be read.
    }
  }, [m.id]);

  useEffect(() => {
    alive.current = true;
    void reload();
    const on = (): void => void reload();
    window.addEventListener(NOTES_CHANGED, on);
    return () => {
      alive.current = false;
      window.removeEventListener(NOTES_CHANGED, on);
    };
  }, [reload]);

  const problem = llmConfigProblem(llmConfig);
  const where = summaryDestination(llmConfig);
  const transcribed = m.transcriptionStatus === 'completed';

  const run = async (): Promise<void> => {
    if (running || !session) return;
    setMessage(null);
    setRunning(true);
    onRunning(true);
    try {
      await session.flush();
      if (session.status === 'tooLong') {
        setMessage(TOO_LONG_NOTES_MESSAGE);
        return;
      }
      if (session.status === 'retrying' || session.status === 'unsaved') {
        setMessage(NOT_SAVED_MESSAGE);
        return;
      }
      await fillIn(m.id, llmConfig);
      await reload();
    } catch (err) {
      if (alive.current) setMessage(plainFillInError(err));
    } finally {
      if (alive.current) setRunning(false);
      onRunning(false);
    }
  };

  const toggle = async (index: number, removed: boolean): Promise<void> => {
    const e = filled?.enhanced;
    if (!e || pending !== null) return;
    setMessage(null);
    setPending(index);
    try {
      await setPoint(m.id, index, removed, e.createdAt);
    } catch (err) {
      setMessage(/changed|conflict|another window/i.test(err instanceof Error ? err.message : String(err)) ? POINTS_CHANGED_MESSAGE : plainFillInError(err));
    } finally {
      await reload();
      if (alive.current) setPending(null);
    }
  };

  const e = filled?.enhanced ?? null;
  const count = aiPoints(e);
  const { placed, orphans } = splitView(filled?.view ?? []);
  const line = (l: NotesViewLine, i: number): React.JSX.Element =>
    l.kind === 'owner' ? (
      <li key={`o${i}`} className="fill-owner">
        {l.text}
      </li>
    ) : (
      <li key={`a${l.index ?? i}`} className={`fill-ai${l.removed ? ' removed' : ''}`}>
        <span className="fill-tag small" aria-hidden="true">
          AI
        </span>
        <span className="fill-text">{l.removed ? <s>{l.text}</s> : l.text}</span>
        {l.removed && <span className="sr-only"> (removed)</span>}
        {typeof l.index === 'number' && (
          <button
            type="button"
            className="btn btn-sm fill-toggle"
            disabled={pending !== null || running}
            aria-label={`${l.removed ? 'Keep' : 'Remove'} AI point: ${l.text}`}
            onClick={() => void toggle(l.index!, !l.removed)}
          >
            {l.removed ? 'Keep' : 'Remove'}
          </button>
        )}
      </li>
    );

  const button = (
    <ConfirmButton
      className="btn btn-sm"
      prompt={`Your notes and the full transcript are sent to ${where ?? ''}.`}
      confirmLabel="Yes, send"
      skipConfirm={!where}
      disabled={running || !session?.loaded || session.status === 'deleted'}
      onConfirm={() => void run()}
    >
      Fill in notes
    </ConfirmButton>
  );

  return (
    <div className="fill-in" aria-label="Fill in notes" role="region">
      <div className="fill-head">
        {!transcribed ? (
          <p className="muted small">Fill in notes adds what the transcript has and your notes miss. Transcribe the meeting first.</p>
        ) : problem ? (
          <p className="muted small">
            Fill in notes needs an AI ({llmConfig.enabled === false ? 'summaries are off' : problem}). Choose one in Settings, the
            same one that writes summaries.{' '}
            <button type="button" className="link-btn" onClick={() => go({ name: 'settings', tab: 'summaries' })}>
              Set up AI
            </button>
          </p>
        ) : (
          <>
            {button}
            {!running && (
              <span className="muted small">
                {where ? `Uses ${llmConfig.model || 'your AI'}; sends your notes and the transcript when you press.` : `Uses ${llmConfig.model || 'your AI'} on this computer.`}
              </span>
            )}
          </>
        )}
      </div>
      {running && (
        <div className="fill-progress">
          <p className="small" role="status" aria-live="polite">
            Filling in your notes with {llmConfig.model || 'your AI'}… This can take a minute. Your notes are read-only until it
            finishes.
          </p>
          <progress aria-label="Filling in notes" />
        </div>
      )}
      {message && (
        <p className="notes-message small" role="alert">
          {message}
        </p>
      )}
      {e && !running && count === 0 && (
        <p className="small fill-nothing" role="status">
          {NOTHING_TO_ADD}
        </p>
      )}
      {e && count > 0 && (
        <section className="fill-result" aria-label="Notes with AI points">
          <p className="muted small">
            Your lines as typed, with {count === 1 ? '1 AI point' : `${count} AI points`} in grey from {e.model || 'the AI'}. Remove
            what you do not want; Keep brings it back.
          </p>
          <ul className="fill-lines">{placed.map(line)}</ul>
          {orphans.length > 0 && (
            <>
              <h3 className="fill-orphans small">AI points</h3>
              <p className="muted small">Their line in your notes changed, so they are shown here.</p>
              <ul className="fill-lines">{orphans.map(line)}</ul>
            </>
          )}
        </section>
      )}
    </div>
  );
}
