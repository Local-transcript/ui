import { useEffect, useState } from 'react';
import { drawAnswer, isSaved, isUnread, LOOK_CHANGED, lookApi, readLookAgain, type LookEntry, type LookState } from '../look';
import { loadAppearance } from '../theme';

/** What happened last. `at`: the name form a refusal belongs to. `inUse`: true only while this look is on. */
interface Note { text: string; failed?: boolean; at?: 'save' | 'rename'; inUse?: string }

/** Core-owned looks and the always available route back to the standard look. */
export function LookSettings(): React.JSX.Element | null {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [state, setState] = useState<LookState | null>(null);
  const [entries, setEntries] = useState<LookEntry[]>([]);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [replaceId, setReplaceId] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [rename, setRename] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);

  const refresh = async (): Promise<void> => {
    const [current, list] = await Promise.all([drawAnswer(), lookApi.list()]);
    setState(current);
    setEntries(list);
    setAvailable(true);
  };
  // Also when the first read failed: the look may be readable again by now.
  useEffect(() => {
    const read = (): void => void refresh().catch((err) => {
      setAvailable((was) => was ?? false);
      if (isUnread(err)) readLookAgain(loadAppearance());
    });
    read();
    window.addEventListener(LOOK_CHANGED, read);
    return () => window.removeEventListener(LOOK_CHANGED, read);
  }, []);

  if (available === null || available === false) return null;

  const run = async (work: () => Promise<Note>, failedAt?: Note['at']): Promise<void> => {
    setBusy(true); setNote(null);
    try { setNote(await work()); }
    catch (error) { setNote({ text: String(error), failed: true, at: failedAt }); }
    finally { setBusy(false); }
  };
  const useEntry = (entry: LookEntry): Promise<void> => run(async () => {
    await lookApi.use(entry.id);
    await refresh();
    return { text: `${entry.name} is in use.`, inUse: entry.id };
  });
  const save = (replace = false): Promise<void> => run(async () => {
    await lookApi.save(name.trim(), replace);
    setName(''); setSaving(false); setReplaceId(null);
    await refresh();
    return { text: `Look saved as “${name.trim()}”.` };
  }, 'save');
  const renameEntry = (entry: LookEntry): Promise<void> => run(async () => {
    await lookApi.rename(entry.id, rename.trim());
    setEditing(null);
    await refresh();
    return { text: `Look renamed to “${rename.trim()}”.` };
  }, 'rename');
  const deleteEntry = (entry: LookEntry): Promise<void> => run(async () => {
    await lookApi.remove(entry.id);
    setDeleting(null);
    await refresh();
    return { text: `Look “${entry.name}” deleted.` };
  });

  /** A refused name is said beside its field. */
  const nameError = (at: Note['at']): React.JSX.Element | null =>
    note?.failed && note.at === at ? <p id="look-name-error" className="error small" role="alert">{note.text}</p> : null;
  const refused = (at: Note['at']): object => (note?.failed && note.at === at ? { 'aria-invalid': true, 'aria-describedby': 'look-name-error' } : {});
  // "In use" is over when another look came since: the shortcut, the chat, another window.
  const below = note && !note.at && (!note.inUse || note.inUse === state?.id) ? note : null;
  const duplicate = entries.find((entry) => isSaved(entry) && entry.name.toLowerCase() === name.trim().replace(/\s+/g, ' ').toLowerCase());
  return (
    <section className="card look-settings" aria-label="Look">
      <strong>Look</strong>
      <p className="muted small">Choose a look for every screen. Your current look is saved on this computer. Press Ctrl+Shift+L to return to Standard.</p>
      <div className="look-list" role="list" aria-label="Saved looks">
        {entries.map((entry) => {
          const active = state?.id === entry.id;
          return (
            <div className={`look-option${active ? ' active' : ''}`} role="listitem" key={entry.id}>
              <button type="button" className="look-pick" aria-pressed={active} disabled={busy} onClick={() => void useEntry(entry)}>
                <span className="look-swatches" aria-hidden="true">
                  <i style={{ background: entry.look.colors.brand }} /><i style={{ background: entry.look.colors.accent }} /><i style={{ background: entry.look.colors.bar }} />
                </span>
                <span className="look-name">{isSaved(entry) ? `“${entry.name}”` : entry.name}</span>
                {active && <span className="look-current">In use</span>}
                {entry.readyMade && <span className="muted small">Ready-made</span>}
              </button>
              {isSaved(entry) && (editing === entry.id ? (
                <form className="look-inline" onSubmit={(event) => { event.preventDefault(); void renameEntry(entry); }}>
                  <label className="sr-only" htmlFor={`rename-look-${entry.id}`}>New look name</label>
                  <input id={`rename-look-${entry.id}`} className="input" value={rename} onChange={(event) => { setRename(event.target.value); setNote(null); }} autoFocus {...refused('rename')} />
                  <button className="btn btn-sm" type="submit" disabled={busy}>Save name</button>
                  <button className="btn btn-sm" type="button" onClick={() => { setEditing(null); setNote(null); }}>Cancel</button>
                  {nameError('rename')}
                </form>
              ) : deleting === entry.id ? (
                <div className="look-inline">
                  <span>Delete this look?</span>
                  <button className="btn btn-sm btn-danger" type="button" disabled={busy} onClick={() => void deleteEntry(entry)}>Delete</button>
                  <button className="btn btn-sm" type="button" onClick={() => setDeleting(null)}>Cancel</button>
                </div>
              ) : (
                <div className="look-tools">
                  <button className="btn btn-sm" type="button" disabled={busy} onClick={() => { setEditing(entry.id); setRename(entry.name); setNote(null); }}>Rename</button>
                  <button className="btn btn-sm btn-danger" type="button" disabled={busy} onClick={() => setDeleting(entry.id)}>Delete</button>
                </div>
              ))}
            </div>
          );
        })}
      </div>
      <div className="btn-row look-actions">
        <button type="button" className="btn" disabled={busy || state?.id === 'standard'} onClick={() => {
          const standard = entries.find((entry) => entry.id === 'standard');
          if (standard) void useEntry(standard);
        }}>Standard look</button>
        <button type="button" className="btn" disabled={busy || saving} onClick={() => { setSaving(true); setNote(null); }}>Save this look…</button>
      </div>
      {saving && (
        <form className="look-save" onSubmit={(event) => {
          event.preventDefault();
          if (duplicate && replaceId !== duplicate.id) setReplaceId(duplicate.id);
          else void save(replaceId !== null);
        }}>
          <label className="field-label" htmlFor="look-save-name">Look name</label>
          <div className="row wrap">
            <input id="look-save-name" className="input" value={name} onChange={(event) => { setName(event.target.value); setReplaceId(null); setNote(null); }} autoFocus {...refused('save')} />
            <button type="submit" className="btn" disabled={busy || !name.trim()}>{replaceId ? 'Replace look' : 'Save'}</button>
            <button type="button" className="btn" onClick={() => { setSaving(false); setName(''); setReplaceId(null); setNote(null); }}>Cancel</button>
          </div>
          {nameError('save')}
          {duplicate && <p className="warn" role="alert">There is already a look called “{duplicate.name}”. Replace it?</p>}
        </form>
      )}
      <p className={`small ${below?.failed ? 'error' : 'muted'}`} role="status" aria-live="polite">{below?.text}</p>
    </section>
  );
}
