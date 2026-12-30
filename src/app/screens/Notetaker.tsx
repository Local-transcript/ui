import { useEffect, useMemo, useRef, useState } from 'react';
import {
  NOTETAKER_CLI_TOGGLE,
  formatNotetakerDate,
  formatNotetakerDuration,
  formatNotetakerExportMarkdown,
  formatTimestamp,
  isNotetakerProcessing,
  normalizeNotetakerLevel,
  notetakerExportFilename,
  notetakerModeGlyph,
  notetakerModeLabel,
  notetakerPhaseLabel,
  type NotetakerMode,
  type NotetakerNote,
  type NotetakerPhase,
} from '../../domain/notetaker';
import { loadNativeSettings, watchNativeSettings } from '../../platform/native-settings';
import { Keys, useShortcuts } from '../App.tsx';
import { LevelBars } from '../components/LevelMeter.tsx';
import {
  notetakerStore,
  savedNotetakerMode,
  setSavedNotetakerMode,
  useNotetaker,
} from '../notetaker';
import {
  DEFAULT_OBSIDIAN,
  obsidianConfig,
  plainObsidianError,
  saveObsidianConfig,
  subfolderProblem,
  type ObsidianConfig,
} from '../obsidian';
import { revealExport, saveExport } from '../../features/meetings/exports';
import { useApp } from '../store.tsx';

const MODES: Array<{ value: NotetakerMode; label: string }> = [
  { value: 'speaker', label: 'Speaker' },
  { value: 'device', label: 'Device' },
  { value: 'dual', label: 'Two-way' },
];

type ReaderTab = 'comprehensive' | 'raw';

function phasePillClass(phase: NotetakerPhase): string {
  switch (phase) {
    case 'recording':
      return 'pill badge-rec';
    case 'paused':
      return 'pill pill-idle';
    case 'stopping':
    case 'transcribing':
    case 'preparing':
      return 'pill pill-processing';
    case 'ready':
      return 'pill pill-completed';
    case 'failed':
      return 'pill pill-failed';
  }
}

type MarkdownBlock =
  | { kind: 'h1' | 'h2' | 'h3'; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'p'; text: string };

/** Minimal safe Markdown block parser for comprehensive transcripts (no raw HTML). */
function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let para: string[] = [];
  let list: string[] = [];

  const flushPara = (): void => {
    if (para.length > 0) {
      blocks.push({ kind: 'p', text: para.join(' ').trim() });
      para = [];
    }
  };
  const flushList = (): void => {
    if (list.length > 0) {
      blocks.push({ kind: 'ul', items: list });
      list = [];
    }
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flushPara();
      flushList();
      continue;
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      const level = heading[1]!.length;
      blocks.push({
        kind: level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3',
        text: heading[2]!.trim(),
      });
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    if (bullet) {
      flushPara();
      list.push(bullet[1]!.trim());
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return blocks;
}

function ComprehensiveMarkdown({ markdown }: { markdown: string }): React.JSX.Element {
  const blocks = useMemo(() => parseMarkdownBlocks(markdown), [markdown]);
  if (blocks.length === 0) {
    return <p className="muted">No transcript content yet.</p>;
  }
  return (
    <div className="nt-markdown">
      {blocks.map((b, i) => {
        if (b.kind === 'h1') return <h2 key={i} className="nt-md-h1">{b.text}</h2>;
        if (b.kind === 'h2') return <h3 key={i} className="nt-md-h2">{b.text}</h3>;
        if (b.kind === 'h3') return <h4 key={i} className="nt-md-h3">{b.text}</h4>;
        if (b.kind === 'ul') {
          return (
            <ul key={i} className="nt-md-list">
              {b.items.map((item, j) => (
                <li key={j}>{item}</li>
              ))}
            </ul>
          );
        }
        return <p key={i}>{b.text}</p>;
      })}
    </div>
  );
}

export function Notetaker({ id }: { id?: string }): React.JSX.Element {
  const { go } = useApp();
  const keys = useShortcuts();
  const nt = useNotetaker();

  const [mode, setMode] = useState<NotetakerMode>(savedNotetakerMode);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<ReaderTab>('comprehensive');
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copiedMd, setCopiedMd] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [copiedCli, setCopiedCli] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [exportSaved, setExportSaved] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [obs, setObs] = useState<ObsidianConfig>(obsidianConfig);
  const [obsSubfolder, setObsSubfolder] = useState<string>(() => obsidianConfig().notetakerSubfolder);
  const [obsSaving, setObsSaving] = useState(false);
  const [obsConfigError, setObsConfigError] = useState<string | null>(null);
  const [obsExporting, setObsExporting] = useState(false);
  const [obsFeedback, setObsFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    void notetakerStore.refreshStatus();
    void notetakerStore.refreshList();
    notetakerStore.dismissToast();
  }, []);

  useEffect(() => {
    const read = (): void => {
      const c = obsidianConfig();
      setObs(c);
      setObsSubfolder(c.notetakerSubfolder);
    };
    void loadNativeSettings().then(read, () => undefined);
    return watchNativeSettings(read);
  }, []);

  useEffect(() => {
    setRenaming(false);
    setConfirmDelete(false);
    setCopiedMd('idle');
    setExportSaved(null);
    setExportError(null);
    setObsFeedback(null);
    if (id) {
      void notetakerStore.select(id);
    }
  }, [id]);

  // Auto-select the newest note when landing on #/notetaker without an id.
  useEffect(() => {
    if (!id && !nt.selected && nt.notes.length > 0) {
      void notetakerStore.select(nt.notes[0]!.id);
    }
  }, [id, nt.selected, nt.notes]);

  const onSearchChange = (value: string): void => {
    setQuery(value);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => {
      void notetakerStore.refreshList(value);
    }, 180);
  };

  useEffect(() => () => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
  }, []);

  const active = nt.status.active;
  const selectedNote: NotetakerNote | null = nt.selected?.note ?? null;
  const segments = nt.selected?.segments ?? [];
  const hasVault = obs.vaultDir.trim() !== '';
  const obsSubfolderProblem = subfolderProblem(obsSubfolder);

  const handleModeChange = (next: NotetakerMode): void => {
    setMode(next);
    setSavedNotetakerMode(next);
  };

  const handleCopyCli = async (): Promise<void> => {
    const ok = await copyText(NOTETAKER_CLI_TOGGLE);
    setCopiedCli(ok ? 'copied' : 'failed');
    setTimeout(() => setCopiedCli('idle'), 1800);
  };

  const handleCopyMarkdown = async (): Promise<void> => {
    if (!selectedNote) return;
    const text =
      selectedNote.transcript?.markdown?.trim() ||
      segments.map((s) => `[${formatTimestamp(s.startMs)}] ${s.text}`).join('\n');
    if (!text) return;
    const ok = await copyText(text);
    setCopiedMd(ok ? 'copied' : 'failed');
    setTimeout(() => setCopiedMd('idle'), 1800);
  };

  const handleDownloadMarkdown = async (): Promise<void> => {
    if (!selectedNote) return;
    setExportError(null);
    setExportSaved(null);
    try {
      const md = formatNotetakerExportMarkdown(selectedNote, segments);
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      // Desktop webviews ignore <a download>; saveExport writes through the shell.
      const path = await saveExport(notetakerExportFilename(selectedNote), blob);
      if (path) setExportSaved(path);
    } catch (e) {
      setExportError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleExportObsidian = async (): Promise<void> => {
    if (!selectedNote) return;
    setObsExporting(true);
    setObsFeedback(null);
    try {
      const res = await notetakerStore.exportObsidian(selectedNote.id);
      if (res.status === 'written') {
        setObsFeedback({ kind: 'ok', text: '[x] Saved to Obsidian' });
      } else if (res.status === 'side-copy') {
        setObsFeedback({ kind: 'ok', text: '[x] Saved to Obsidian (app copy)' });
      } else if (res.status === 'unchanged') {
        setObsFeedback({ kind: 'ok', text: '[x] Already up to date in Obsidian' });
      } else {
        setObsFeedback({ kind: 'error', text: 'Obsidian export is unavailable for this vault.' });
      }
    } catch (err) {
      setObsFeedback({ kind: 'error', text: plainObsidianError(err) });
    } finally {
      setObsExporting(false);
    }
  };

  const saveObsidianPref = async (patch: Partial<ObsidianConfig>): Promise<void> => {
    setObsSaving(true);
    setObsConfigError(null);
    setObs((c) => ({ ...c, ...patch }));
    try {
      await saveObsidianConfig(patch);
      const next = obsidianConfig();
      setObs(next);
      setObsSubfolder(next.notetakerSubfolder);
    } catch (err) {
      const prev = obsidianConfig();
      setObs(prev);
      setObsSubfolder(prev.notetakerSubfolder);
      setObsConfigError(plainObsidianError(err));
    } finally {
      setObsSaving(false);
    }
  };

  const commitObsSubfolder = (): void => {
    const next = obsSubfolder.trim() || DEFAULT_OBSIDIAN.notetakerSubfolder;
    const problem = subfolderProblem(next);
    if (problem) {
      setObsConfigError(problem);
      return;
    }
    setObsConfigError(null);
    if (next !== obs.notetakerSubfolder) {
      void saveObsidianPref({ notetakerSubfolder: next });
    } else {
      setObsSubfolder(next);
    }
  };

  const startRename = (): void => {
    if (!selectedNote) return;
    setDraftTitle(selectedNote.title);
    setRenaming(true);
  };

  const submitRename = async (): Promise<void> => {
    if (!selectedNote) return;
    const ok = await notetakerStore.rename(selectedNote.id, draftTitle);
    if (ok) setRenaming(false);
  };

  const handleDelete = async (): Promise<void> => {
    if (!selectedNote) return;
    const deletedId = selectedNote.id;
    const ok = await notetakerStore.remove(deletedId);
    if (ok) {
      setConfirmDelete(false);
      if (id === deletedId) go({ name: 'notetaker' });
    }
  };

  const handleSelectNote = (noteId: string): void => {
    setRenaming(false);
    setConfirmDelete(false);
    setObsFeedback(null);
    setTab('comprehensive');
    go({ name: 'notetaker', id: noteId });
    void notetakerStore.select(noteId);
  };

  return (
    <div className="nt-screen">
      <header className="page-head">
        <div>
          <h1>NOTETAKER · MIND FLOW</h1>
          <p>
            Background voice capture that prepares a comprehensive transcript alongside your meetings.
          </p>
        </div>
        <div className="nt-head-actions">
          <div className="seg-control" role="radiogroup" aria-label="Mind Flow audio source">
            {MODES.map((m) => (
              <label key={m.value} className={mode === m.value ? 'on' : undefined}>
                <input
                  type="radio"
                  name="nt-mode"
                  checked={mode === m.value}
                  disabled={!!active || !nt.supported}
                  onChange={() => handleModeChange(m.value)}
                />
                {notetakerModeGlyph(m.value)} {m.label}
              </label>
            ))}
          </div>
          <div className="row wrap">
            {active ? (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={nt.busy || active.phase === 'stopping'}
                  onClick={() => void (active.phase === 'paused' ? notetakerStore.resume() : notetakerStore.pause())}
                >
                  {active.phase === 'paused' ? 'Resume' : 'Pause'}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  disabled={nt.busy || active.phase === 'stopping'}
                  onClick={() => void notetakerStore.stop()}
                >
                  Stop Mind Flow <Keys binding={keys.notetaker} />
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-lg"
                disabled={nt.busy || !nt.supported}
                onClick={() => void notetakerStore.start({ mode })}
              >
                ● Start Mind Flow <Keys binding={keys.notetaker} />
              </button>
            )}
          </div>
        </div>
      </header>

      {!nt.supported && (
        <section className="card" aria-label="Notetaker unavailable">
          <div className="card-title">
            <strong>Mind Flow requires local-transcript-core</strong>
          </div>
          <p className="mb-0">
            Mind Flow runs in the desktop background core (<code>ltcd</code>). Open the desktop app with an up-to-date core to use Notetaker.
          </p>
        </section>
      )}

      {nt.error && (
        <div className="warn row between wrap" role="alert">
          <span>{nt.error}</span>
          <button type="button" className="btn btn-sm" onClick={() => notetakerStore.clearError()}>
            Dismiss
          </button>
        </div>
      )}

      {active && (
        <section className="nt-live-bar" aria-label="Active Mind Flow recording">
          <div className="nt-live-meta">
            <span className={`nt-live-lamp${active.phase === 'paused' ? ' paused' : ''}`} aria-hidden="true" />
            <span className="pill badge-rec">{notetakerPhaseLabel(active.phase)}</span>
            <strong className="nt-live-title">{active.title}</strong>
            <span className="nt-live-timer">{formatNotetakerDuration(active.elapsedMs)}</span>
          </div>
          <div className="nt-live-meter">
            <LevelBars level={normalizeNotetakerLevel(active.levels)} label="Mind Flow input level" onInk />
          </div>
        </section>
      )}

      <details className="card nt-cli-tip">
        <summary className="card-title">
          <strong>System-wide shortcut</strong>
          <span className="muted small">Bind Mind Flow in Hyprland, GNOME, or Windows</span>
        </summary>
        <div className="nt-cli-body">
          <p className="muted small mt-0 mb-1">
            In-app toggle uses <Keys binding={keys.notetaker} />. For a global OS shortcut while focused in another window, bind:
          </p>
          <div className="row wrap">
            <code className="select-all">{NOTETAKER_CLI_TOGGLE}</code>
            <button type="button" className="btn btn-sm" aria-label="Copy shortcut command" onClick={() => void handleCopyCli()}>
              {copiedCli === 'copied' ? '[x] Copied' : copiedCli === 'failed' ? '[!] Copy failed' : 'Copy'}
            </button>
          </div>
        </div>
      </details>

      {nt.supported && hasVault && (
        <details className="card nt-cli-tip" aria-label="Obsidian export">
          <summary className="card-title">
            <strong>Obsidian export</strong>
            <span className="muted small">
              {obs.notetakerAutoExport ? '[x] Auto-export on' : '[ ] Manual only'} · {obs.notetakerSubfolder || DEFAULT_OBSIDIAN.notetakerSubfolder}
            </span>
          </summary>
          <div className="nt-cli-body">
            <label className="check-row">
              <input
                type="checkbox"
                checked={obs.notetakerAutoExport}
                disabled={obsSaving}
                onChange={(e) => void saveObsidianPref({ notetakerAutoExport: e.target.checked })}
              />
              Auto-export Mind Flow notes to Obsidian
            </label>
            <label className="set-row">
              <span className="grow">
                <b>Subfolder</b>{' '}
                <small className="muted" style={{ overflowWrap: 'anywhere' }}>
                  Inside {obs.vaultDir}
                </small>
              </span>
              <input
                className="input input-sm"
                aria-label="Obsidian Mind Flow subfolder"
                value={obsSubfolder}
                disabled={obsSaving}
                aria-invalid={obsSubfolderProblem ? true : undefined}
                onChange={(e) => {
                  setObsSubfolder(e.target.value);
                  setObsConfigError(null);
                }}
                onBlur={commitObsSubfolder}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitObsSubfolder();
                }}
              />
            </label>
            {!obsSubfolderProblem && (
              <p className="muted small mb-0" style={{ overflowWrap: 'anywhere' }}>
                Notes go to {obs.vaultDir.replace(/[\\/]+$/, '')}/
                {(obsSubfolder.trim() || DEFAULT_OBSIDIAN.notetakerSubfolder).replace(/^[\\/]+|[\\/]+$/g, '')}/
              </p>
            )}
            {(obsSubfolderProblem || obsConfigError) && (
              <p className="error small mb-0" role="alert">
                {obsSubfolderProblem || obsConfigError}
              </p>
            )}
          </div>
        </details>
      )}

      {nt.supported && (
        <div className="nt-workspace">
          <section className="card nt-list-col" aria-label="Mind Flow notes">
            <div className="card-title">
              <strong>Notes · {nt.notes.length}</strong>
              {nt.status.processingIds.length > 0 && (
                <span className="muted small">[~] {nt.status.processingIds.length} processing</span>
              )}
            </div>
            <div className="nt-search">
              <input
                type="search"
                className="input"
                aria-label="Search Mind Flow notes"
                placeholder="Search notes…"
                value={query}
                onChange={(e) => onSearchChange(e.target.value)}
              />
            </div>
            {nt.notes.length === 0 ? (
              <div className="empty mt-3">
                <h3>NO MIND FLOW NOTES YET</h3>
                <p className="muted">
                  Press <Keys binding={keys.notetaker} /> anywhere in the app or click <strong>Start Mind Flow</strong> to capture a thought in the background.
                </p>
              </div>
            ) : (
              <ul className="nt-list" aria-label="Mind Flow note list">
                {nt.notes.map((n) => {
                  const isSelected = selectedNote?.id === n.id;
                  return (
                    <li key={n.id}>
                      <button
                        type="button"
                        className={`nt-row${isSelected ? ' is-selected' : ''}`}
                        aria-current={isSelected ? 'true' : undefined}
                        onClick={() => handleSelectNote(n.id)}
                      >
                        <div className="nt-row-top">
                          <span className="nt-row-title">{n.title}</span>
                          <span className={phasePillClass(n.phase)}>{notetakerPhaseLabel(n.phase)}</span>
                        </div>
                        <div className="nt-row-meta">
                          <span>{notetakerModeGlyph(n.mode)} {notetakerModeLabel(n.mode)}</span>
                          <span>{formatNotetakerDuration(n.durationMs)}</span>
                          <span>{formatNotetakerDate(n.createdAt)}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="card nt-reader-col" aria-label="Mind Flow reader">
            <div className="card-title">
              <strong>{selectedNote ? selectedNote.title : 'Reader'}</strong>
              {selectedNote && (
                <span className="muted small">
                  {notetakerModeGlyph(selectedNote.mode)} {notetakerModeLabel(selectedNote.mode)} · {formatNotetakerDuration(selectedNote.durationMs)}
                </span>
              )}
            </div>

            {!selectedNote ? (
              <div className="empty">
                <h3>SELECT A NOTE</h3>
                <p className="muted mb-0">
                  Pick a Mind Flow note on the left to read its comprehensive transcript or inspect the raw timestamped segments.
                </p>
              </div>
            ) : (
              <>
                <div className="nt-reader-head">
                  {renaming ? (
                    <form
                      className="row wrap grow"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitRename();
                      }}
                    >
                      <input
                        className="input grow"
                        aria-label="Note title"
                        value={draftTitle}
                        autoFocus
                        onChange={(e) => setDraftTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setRenaming(false);
                        }}
                      />
                      <button type="submit" className="btn btn-sm btn-primary" disabled={!draftTitle.trim()}>
                        Save
                      </button>
                      <button type="button" className="btn btn-sm" onClick={() => setRenaming(false)}>
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <div className="row between wrap grow">
                      <h2 className="nt-reader-title">{selectedNote.title}</h2>
                      <button type="button" className="btn btn-sm" onClick={startRename}>
                        Rename
                      </button>
                    </div>
                  )}
                </div>

                <div className="nt-reader-meta">
                  <span className={phasePillClass(selectedNote.phase)}>{notetakerPhaseLabel(selectedNote.phase)}</span>
                  <span className="muted small">{formatNotetakerDate(selectedNote.createdAt)}</span>
                  {selectedNote.asrModel && <span className="muted small">ASR: {selectedNote.asrModel}</span>}
                </div>

                <div className="nt-actions row wrap">
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-label="Copy Markdown"
                    disabled={!selectedNote.transcript?.markdown && segments.length === 0}
                    onClick={() => void handleCopyMarkdown()}
                  >
                    {copiedMd === 'copied' ? '[x] Copied' : copiedMd === 'failed' ? '[!] Copy failed' : 'Copy Markdown'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!selectedNote.transcript?.markdown && segments.length === 0}
                    onClick={() => void handleDownloadMarkdown()}
                  >
                    Export .md
                  </button>
                  {hasVault && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={
                        obsExporting ||
                        nt.busy ||
                        selectedNote.phase === 'recording' ||
                        selectedNote.phase === 'paused' ||
                        isNotetakerProcessing(selectedNote.phase) ||
                        (!selectedNote.transcript?.markdown && segments.length === 0)
                      }
                      onClick={() => void handleExportObsidian()}
                    >
                      {obsExporting ? '[~] Exporting…' : 'Export to Obsidian'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={nt.busy || selectedNote.phase === 'recording' || selectedNote.phase === 'paused' || isNotetakerProcessing(selectedNote.phase)}
                    onClick={() => void notetakerStore.prepare(selectedNote.id, false)}
                  >
                    Re-prepare (AI)
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={nt.busy || selectedNote.phase === 'recording' || selectedNote.phase === 'paused' || isNotetakerProcessing(selectedNote.phase)}
                    onClick={() => void notetakerStore.prepare(selectedNote.id, true)}
                  >
                    Clean paragraphs
                  </button>
                  {confirmDelete ? (
                    <span className="row">
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={nt.busy}
                        onClick={() => void handleDelete()}
                      >
                        Confirm delete
                      </button>
                      <button type="button" className="btn btn-sm" onClick={() => setConfirmDelete(false)}>
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={nt.busy || selectedNote.phase === 'recording' || selectedNote.phase === 'paused'}
                      onClick={() => setConfirmDelete(true)}
                    >
                      Delete
                    </button>
                  )}
                </div>

                {exportSaved && (
                  <p className="muted small mt-0 mb-2" role="status" aria-label="Export saved">
                    Saved to {exportSaved}{' '}
                    <button type="button" className="link-btn" onClick={() => void revealExport(exportSaved).catch(() => undefined)}>
                      Show in folder
                    </button>
                  </p>
                )}
                {exportError && (
                  <p className="error small mt-0 mb-2" role="alert">
                    [!] {exportError}
                  </p>
                )}
                {obsFeedback && (
                  <p
                    className={`${obsFeedback.kind === 'error' ? 'error' : 'muted'} small mt-0 mb-2`}
                    role={obsFeedback.kind === 'error' ? 'alert' : 'status'}
                  >
                    {obsFeedback.text}
                  </p>
                )}

                {(selectedNote.phase === 'recording' || selectedNote.phase === 'paused' || isNotetakerProcessing(selectedNote.phase)) && (
                  <div className="loader mt-3" role="status">
                    <div className="loader-head">
                      <span className="spinner" aria-hidden="true" />
                      <strong>
                        {selectedNote.phase === 'recording'
                          ? 'Recording in progress…'
                          : selectedNote.phase === 'paused'
                            ? 'Recording paused.'
                            : selectedNote.phase === 'transcribing'
                              ? 'Transcribing speech locally…'
                              : selectedNote.phase === 'preparing'
                                ? 'Preparing comprehensive transcript…'
                                : 'Finishing recording…'}
                      </strong>
                    </div>
                  </div>
                )}

                {selectedNote.phase === 'failed' && (
                  <div className="warn mt-3" role="alert">
                    <strong>[!] Preparation failed:</strong> {selectedNote.error || 'Unknown error.'}
                  </div>
                )}

                <div className="tabs nt-tabs" role="tablist" aria-label="Transcript view">
                  <button
                    type="button"
                    role="tab"
                    className={`tab${tab === 'comprehensive' ? ' active' : ''}`}
                    aria-selected={tab === 'comprehensive'}
                    onClick={() => setTab('comprehensive')}
                  >
                    Comprehensive Transcript
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className={`tab${tab === 'raw' ? ' active' : ''}`}
                    aria-selected={tab === 'raw'}
                    onClick={() => setTab('raw')}
                  >
                    Raw Transcript ({segments.length || selectedNote.segmentCount})
                  </button>
                </div>

                {tab === 'comprehensive' ? (
                  <div className="nt-panel" role="tabpanel" aria-label="Comprehensive Transcript">
                    {selectedNote.transcript ? (
                      <>
                        <div className="nt-prep-meta">
                          <span className="pill pill-completed">
                            {selectedNote.transcript.mode === 'llm'
                              ? `AI · ${selectedNote.transcript.model || 'local'}`
                              : 'Clean paragraphs'}
                          </span>
                          {selectedNote.transcript.fallbackReason && (
                            <span className="muted small">{selectedNote.transcript.fallbackReason}</span>
                          )}
                        </div>
                        <ComprehensiveMarkdown markdown={selectedNote.transcript.markdown} />
                      </>
                    ) : (
                      <p className="muted">
                        {isNotetakerProcessing(selectedNote.phase) || selectedNote.phase === 'recording'
                          ? 'Comprehensive transcript will appear here once processing finishes.'
                          : 'No comprehensive transcript yet. Use Re-prepare (AI) or Clean paragraphs to generate one.'}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="nt-panel" role="tabpanel" aria-label="Raw Transcript">
                    {segments.length === 0 ? (
                      <p className="muted">No timestamped segments yet.</p>
                    ) : (
                      <ol className="transcript">
                        {segments.map((seg) => (
                          <li key={seg.id}>
                            <span className="ts">{formatTimestamp(seg.startMs)}</span>
                            <span>{seg.text}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
