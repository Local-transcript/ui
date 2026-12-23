import { useEffect, useState } from 'react';
import { applyLook, isSaved, LOOK_CHANGED, lookApi, readLook, type LookEntry, type LookState } from '../look';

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
  const [message, setMessage] = useState('');

  const refresh = async (): Promise<void> => {
    const [current, list] = await Promise.all([lookApi.get(), lookApi.list()]);
    setState(current);
    setEntries(list);
    applyLook(readLook(current.look));
  };
  useEffect(() => {
    let live = true;
    void Promise.all([lookApi.get(), lookApi.list()]).then(([current, list]) => {
      if (!live) return;
      setState(current);
      setEntries(list);
      applyLook(readLook(current.look));
      setAvailable(true);
    }).catch(() => { if (live) setAvailable(false); });
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (!available) return;
    const changed = (): void => void refresh().catch(() => undefined);
    window.addEventListener(LOOK_CHANGED, changed);
    return () => window.removeEventListener(LOOK_CHANGED, changed);
  }, [available]);

  if (available === null || available === false) return null;

  const useEntry = async (entry: LookEntry): Promise<void> => {
    setBusy(true); setMessage('');
    try {
      await lookApi.use(entry.id);
      await refresh();
      setMessage(`${entry.name} is in use.`);
    } catch (error) { setMessage(String(error)); }
    finally { setBusy(false); }
  };
  const save = async (replace = false): Promise<void> => {
    setBusy(true); setMessage('');
    try {
      await lookApi.save(name.trim(), replace);
      setName(''); setSaving(false); setReplaceId(null);
      await refresh();
      setMessage(`Look saved as “${name.trim()}”.`);
    } catch (error) { setMessage(String(error)); }
    finally { setBusy(false); }
  };
  const renameEntry = async (entry: LookEntry): Promise<void> => {
    setBusy(true); setMessage('');
    try {
      await lookApi.rename(entry.id, rename.trim());
      setEditing(null); await refresh();
      setMessage(`Look renamed to “${rename.trim()}”.`);
    } catch (error) { setMessage(String(error)); }
    finally { setBusy(false); }
  };
  const deleteEntry = async (entry: LookEntry): Promise<void> => {
    setBusy(true); setMessage('');
    try {
      await lookApi.remove(entry.id);
      setDeleting(null); await refresh();
      setMessage(`Look “${entry.name}” deleted.`);
    } catch (error) { setMessage(String(error)); }
    finally { setBusy(false); }
  };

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
                  <input id={`rename-look-${entry.id}`} className="input" value={rename} onChange={(event) => setRename(event.target.value)} />
                  <button className="btn btn-sm" type="submit" disabled={busy}>Save name</button>
                  <button className="btn btn-sm" type="button" onClick={() => setEditing(null)}>Cancel</button>
                </form>
              ) : deleting === entry.id ? (
                <div className="look-inline">
                  <span>Delete this look?</span>
                  <button className="btn btn-sm" type="button" disabled={busy} onClick={() => void deleteEntry(entry)}>Delete</button>
                  <button className="btn btn-sm" type="button" onClick={() => setDeleting(null)}>Cancel</button>
                </div>
              ) : (
                <div className="look-tools">
                  <button className="btn btn-sm" type="button" disabled={busy} onClick={() => { setEditing(entry.id); setRename(entry.name); }}>Rename</button>
                  <button className="btn btn-sm" type="button" disabled={busy} onClick={() => setDeleting(entry.id)}>Delete</button>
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
        <button type="button" className="btn" disabled={busy || saving} onClick={() => { setSaving(true); setMessage(''); }}>Save this look…</button>
      </div>
      {saving && (
        <form className="look-save" onSubmit={(event) => {
          event.preventDefault();
          if (duplicate && replaceId !== duplicate.id) setReplaceId(duplicate.id);
          else void save(replaceId !== null);
        }}>
          <label className="field-label" htmlFor="look-save-name">Look name</label>
          <div className="row wrap">
            <input id="look-save-name" className="input" value={name} onChange={(event) => { setName(event.target.value); setReplaceId(null); }} autoFocus />
            <button type="submit" className="btn" disabled={busy || !name.trim()}>{replaceId ? 'Replace look' : 'Save'}</button>
            <button type="button" className="btn" onClick={() => { setSaving(false); setName(''); setReplaceId(null); }}>Cancel</button>
          </div>
          {duplicate && <p className="warn" role="alert">There is already a look called “{duplicate.name}”. Replace it?</p>}
        </form>
      )}
      <p className="muted small" role="status" aria-live="polite">{message}</p>
    </section>
  );
}
