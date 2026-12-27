import type React from 'react';
import { useState } from 'react';
import type { Meeting } from '../../domain/meeting';
import { CopyButton } from './CopyButton';
import { NotesView } from './NotesView';
import { OLD_CORE_LINE, useNotesSession, useNotesSupport, type NotesSession } from '../notes';

/**
 * The owner's own notes of a meeting: a plain text field that saves itself
 * (see notes.ts). Used in the recording room, the "recording elsewhere"
 * banner, the meeting's Notes tab and the wrap-up. With `fillIn` (a stopped
 * meeting) it also offers Fill in notes (NotesView.tsx).
 */
export function NotesPane({
  meetingId,
  title = 'Your notes',
  hint,
  rows = 8,
  fillIn,
}: {
  meetingId: string;
  title?: string;
  hint?: string;
  rows?: number;
  fillIn?: Meeting;
}): React.JSX.Element | null {
  const supported = useNotesSupport();
  const session = useNotesSession(meetingId, supported === true);
  const [filling, setFilling] = useState(false);
  if (supported === false) {
    return (
      <section className="card room-card notes-card" aria-label="Notes">
        <div className="card-title">
          <strong>{title}</strong>
        </div>
        <p className="muted small pad notes-old">{OLD_CORE_LINE}</p>
      </section>
    );
  }
  return (
    <section className="card room-card notes-card" aria-label="Notes">
      <div className="card-title">
        <strong>{title}</strong>
        <span className="notes-status small muted" role="status" aria-live="polite">
          {statusText(session)}
        </span>
        {(session?.status === 'deleted' || session?.status === 'tooLong') && <CopyButton label="Copy your notes" text={() => session.text} />}
      </div>
      {session?.message && (
        <p className="notes-message small" role="alert">
          {session.message}
        </p>
      )}
      {session?.status !== 'unavailable' && (
        <textarea
          className="notes-field"
          aria-label="Your notes"
          placeholder="Type your notes here. They are saved by themselves."
          rows={rows}
          value={session?.text ?? ''}
          readOnly={!session?.loaded || session.status === 'deleted' || filling}
          onChange={(e) => session?.edit(e.target.value)}
          onBlur={() => void session?.flush()}
        />
      )}
      {fillIn && session?.status !== 'unavailable' && <NotesView m={fillIn} session={session} onRunning={setFilling} />}
      {hint && <p className="muted small">{hint}</p>}
    </section>
  );
}

function statusText(s: NotesSession | null): string {
  switch (s?.status) {
    case undefined:
    case 'loading':
      return 'Reading your notes…';
    case 'saved':
      return s.text ? 'Saved' : 'Saved as you type';
    case 'unsaved':
      return 'Saving in a moment…';
    case 'saving':
      return 'Saving…';
    case 'retrying':
      return 'Not saved yet';
    case 'tooLong':
      return 'Not saved: too long';
    case 'unreadable':
      return 'Could not read';
    case 'deleted':
      return 'Not saved: meeting deleted';
    case 'unavailable':
      return '';
  }
}
