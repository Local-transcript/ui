import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../../store.tsx';
import { isCoreApp } from '../../../platform/core';
import { loadNativeSettings, watchNativeSettings } from '../../../platform/native-settings';
import { detectObsidian, pickFolder, type ObsidianInstall } from '../../../platform/system';
import { useNotesSupport } from '../../notes';
import {
  DEFAULT_OBSIDIAN,
  OBSIDIAN_OLD_CORE_LINE,
  SYNC_CAVEAT,
  obsidianConfig,
  plainObsidianError,
  saveObsidianConfig,
  setObsidianVault,
  subfolderProblem,
  useLastObsidianWrite,
  type ObsidianConfig,
} from '../../obsidian';

const when = (at: number): string => new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * Settings → After recording: Save to Obsidian (U5). Off by default; the core
 * writes the notes, this card only keeps the setting and shows the last write.
 */
export function ObsidianCard(): React.JSX.Element | null {
  const supported = useNotesSupport();
  const { meetings } = useApp();
  const last = useLastObsidianWrite();
  const [config, setConfig] = useState<ObsidianConfig>(obsidianConfig);
  const [subfolder, setSubfolder] = useState(config.subfolder);
  const [notetakerSubfolder, setNotetakerSubfolder] = useState(config.notetakerSubfolder);
  const [notVault, setNotVault] = useState(false);
  const [install, setInstall] = useState<ObsidianInstall | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const read = (): void => {
      const c = obsidianConfig();
      setConfig(c);
      setSubfolder(c.subfolder);
      setNotetakerSubfolder(c.notetakerSubfolder);
    };
    void loadNativeSettings().then(read, () => undefined);
    return watchNativeSettings(read);
  }, []);

  useEffect(() => {
    void detectObsidian().then(setInstall, () => setInstall({ installed: false, foundAt: '', vaults: [] }));
  }, []);

  const lastSaved = useMemo(() => {
    let best: { path: string; at: number; title: string } | null = null;
    for (const m of meetings) {
      const o = m.obsidian;
      if (o?.writtenAt && (!best || o.writtenAt > best.at)) best = { path: o.copyPath ?? o.path, at: o.writtenAt, title: m.title };
    }
    return best;
  }, [meetings]);

  if (!isCoreApp() || supported === null) return null;
  if (supported === false)
    return (
      <section className="card" aria-label="Save to Obsidian">
        <div className="model-title">
          <strong>Save to Obsidian</strong>
        </div>
        <p className="muted mb-0">{OBSIDIAN_OLD_CORE_LINE}</p>
      </section>
    );

  const save = async (patch: Partial<ObsidianConfig>): Promise<void> => {
    setBusy(true);
    setError(null);
    setConfig((c) => ({ ...c, ...patch })); // shown at once; set back below if it was not saved
    try {
      await saveObsidianConfig(patch);
      const c = obsidianConfig();
      setConfig(c);
      setSubfolder(c.subfolder);
      setNotetakerSubfolder(c.notetakerSubfolder);
    } catch (err) {
      const c = obsidianConfig();
      setConfig(c);
      setSubfolder(c.subfolder);
      setNotetakerSubfolder(c.notetakerSubfolder);
      setError(plainObsidianError(err));
    } finally {
      setBusy(false);
    }
  };

  const pick = async (known?: string): Promise<void> => {
    setError(null);
    try {
      const path = known ?? (await pickFolder(hasObsidian ? 'Pick your Obsidian vault folder' : 'Pick the export folder'));
      if (!path) return;
      setBusy(true);
      const check = await setObsidianVault(path);
      setNotVault(!check.isVault);
      if (!check.writable) setError(plainObsidianError('not writable'));
      setConfig({ ...obsidianConfig(), vaultDir: check.path });
    } catch (err) {
      setError(plainObsidianError(err));
    } finally {
      setBusy(false);
    }
  };

  const commitSubfolder = (): void => {
    const next = subfolder.trim() || 'Meetings';
    const problem = subfolderProblem(next);
    if (problem) return setError(problem);
    if (next !== config.subfolder) void save({ subfolder: next });
    else setSubfolder(next);
  };

  const commitNotetakerSubfolder = (): void => {
    const next = notetakerSubfolder.trim() || DEFAULT_OBSIDIAN.notetakerSubfolder;
    const problem = subfolderProblem(next);
    if (problem) return setError(problem);
    if (next !== config.notetakerSubfolder) void save({ notetakerSubfolder: next });
    else setNotetakerSubfolder(next);
  };

  const hasObsidian = install?.installed === true;
  const vaults = install?.vaults ?? [];
  const problem = subfolderProblem(subfolder);
  const ntProblem = subfolderProblem(notetakerSubfolder);
  const status = last
    ? last.status === 'failed'
      ? `Last save failed: ${last.error ?? ''}`
      : last.status === 'side-copy'
        ? `Last saved ${when(last.at)} as an app copy beside your edited note${last.path ? `: ${last.path}` : ''}`
        : `Last saved ${when(last.at)}${last.path ? `: ${last.path}` : ''}`
    : lastSaved
      ? `Last saved ${when(lastSaved.at)}: ${lastSaved.path}`
      : 'Nothing written yet.';

  return (
    <section className="card" aria-label="Save to Obsidian">
      <div className="model-title">
        <strong>Obsidian</strong>
        {(config.enabled || config.notetakerAutoExport) && config.vaultDir && <span className="badge badge-ok">On</span>}
      </div>
      <div className="muted">
        Writes each meeting as a Markdown note into your Obsidian vault (or a local export folder) after Stop, a transcript or a notes change. Off by
        default.
      </div>
      {install === null ? (
        <p className="muted small">Looking for Obsidian…</p>
      ) : hasObsidian ? (
        <p className="small" role="status">
          [x] Obsidian is installed{vaults.length === 0 ? ', but it has no vault yet. Create one in Obsidian, or export to a plain folder below.' : '.'}
        </p>
      ) : (
        <p className="small" role="status">
          [ ] Obsidian was not found on this computer. Install it from obsidian.md to save into a vault, or export plain Markdown
          files to a local folder instead.
        </p>
      )}
      {hasObsidian && vaults.length > 0 && (
        <label className="set-row">
          <span className="grow">
            <b>Vault</b>
          </span>
          <select
            className="input input-sm"
            aria-label="Obsidian vault"
            disabled={busy}
            value={vaults.some((v) => v.path === config.vaultDir) ? config.vaultDir : ''}
            onChange={(e) => e.target.value && void pick(e.target.value)}
          >
            <option value="">Choose a vault…</option>
            {vaults.map((v) => (
              <option key={v.path} value={v.path}>
                {v.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="set-row">
        <span className="grow">
          <b>{hasObsidian && vaults.length > 0 ? 'Other folder' : hasObsidian ? 'Vault folder' : 'Export folder'}</b>{' '}
          <small className="muted" style={{ overflowWrap: 'anywhere' }}>{config.vaultDir || 'No folder picked yet.'}</small>
        </span>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void pick()}>
          {config.vaultDir ? 'Change folder…' : 'Pick folder…'}
        </button>
      </div>
      {notVault && config.vaultDir && (
        <p className="muted small" role="note">
          {hasObsidian
            ? 'This folder has no .obsidian folder, so Obsidian has not opened it as a vault yet. Notes are still saved here; open it in Obsidian to see them.'
            : 'Notes are saved here as plain Markdown files. The folder must already exist; the app never creates it.'}
        </p>
      )}
      <label className="check-row">
        <input
          type="checkbox"
          checked={config.enabled}
          disabled={busy || !config.vaultDir}
          onChange={(e) => void save({ enabled: e.target.checked })}
        />
        Save meetings to Obsidian
      </label>
      {!config.vaultDir && <p className="muted small">Pick a vault or folder first.</p>}
      <label className="set-row">
        <span className="grow">
          <b>Subfolder</b>
        </span>
        <input
          className="input input-sm"
          aria-label="Subfolder"
          value={subfolder}
          disabled={busy}
          aria-invalid={problem ? true : undefined}
          onChange={(e) => setSubfolder(e.target.value)}
          onBlur={commitSubfolder}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitSubfolder();
          }}
        />
      </label>
      {config.vaultDir && !problem && (
        <p className="muted small" style={{ overflowWrap: 'anywhere' }}>
          Notes go to {config.vaultDir.replace(/[\\/]+$/, '')}/{(subfolder.trim() || 'Meetings').replace(/^[\\/]+|[\\/]+$/g, '')}/
          as “YYYY-MM-DD HH-mm Title.md”.
        </p>
      )}
      {config.vaultDir.trim() !== '' && (
        <>
          <label className="check-row">
            <input
              type="checkbox"
              checked={config.notetakerAutoExport}
              disabled={busy}
              onChange={(e) => void save({ notetakerAutoExport: e.target.checked })}
            />
            Auto-export Mind Flow notes
          </label>
          <label className="set-row">
            <span className="grow">
              <b>Mind Flow subfolder</b>
            </span>
            <input
              className="input input-sm"
              aria-label="Mind Flow subfolder"
              value={notetakerSubfolder}
              disabled={busy}
              aria-invalid={ntProblem ? true : undefined}
              onChange={(e) => setNotetakerSubfolder(e.target.value)}
              onBlur={commitNotetakerSubfolder}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitNotetakerSubfolder();
              }}
            />
          </label>
          {!ntProblem && (
            <p className="muted small" style={{ overflowWrap: 'anywhere' }}>
              Mind Flow notes go to {config.vaultDir.replace(/[\\/]+$/, '')}/
              {(notetakerSubfolder.trim() || DEFAULT_OBSIDIAN.notetakerSubfolder).replace(/^[\\/]+|[\\/]+$/g, '')}/.
            </p>
          )}
        </>
      )}
      <p className="muted small">{SYNC_CAVEAT}</p>
      <p className="small mb-0" style={{ overflowWrap: 'anywhere' }}>
        {status}
      </p>
      {error && (
        <p className="error small mb-0" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
