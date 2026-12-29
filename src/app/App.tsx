import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useApp, ElapsedClock } from './store.tsx';
import { modelChipLabel } from '../asr/model-manager';
import { remoteAsrActive, remoteAsrLabel } from '../integrations/remote-asr';
import { Home } from './screens/Home.tsx';
import { Library } from './screens/Library.tsx';
import { Notetaker } from './screens/Notetaker.tsx';
import { RecordingRoom } from './screens/RecordingRoom.tsx';
import { MeetingScreen } from './screens/MeetingScreen.tsx';
import { WrapUp } from './screens/WrapUp.tsx';
import { Settings } from './screens/Settings.tsx';
import { Setup } from './screens/Setup.tsx';
import { ThemeQuick } from './components/ThemeQuick.tsx';
import { isTypingTarget, keyParts, matches, shortcuts, subscribeShortcuts } from './shortcuts';
import { useQuickRecord, useTakeNotes } from './quick-record';
import { remindToRecord, usePrefsVersion } from './preferences';
import { useUpcoming } from './upcoming';
import { agentChat } from './agent-chat';
import { AGENT_ACTION_EVENT, AGENT_STATE_EVENT } from '../platform/agent';
import { ChatPanel } from './components/ChatPanel.tsx';
import { drawAnswer, isUnread, LOOK_CHANGED, readLookAgain, restoreStandardLook } from './look';
import { loadAppearance } from './theme';
import { pollCoreEvents, isCoreApp } from '../platform/core';
import { RECORDING_CHANGED } from './core-recording';
import { dismissSaveRefusal, saveRefusal, watchSaveRefusal } from '../platform/save-refusal';
import { flushAllNotes, NOTES_EVENT, notesChangedElsewhere, useNotesSupport } from './notes';
import { OBSIDIAN_EVENT, obsidianWritten, type ObsidianToast } from './obsidian';
import { NOTETAKER_CHANGED_EVENT, NOTETAKER_STATE_EVENT, notetakerStore, useNotetaker } from './notetaker';
import { GOOGLE_CHANGED_EVENT, applyGoogleStatusEvent, refreshGoogleStatus } from '../integrations/google';
import { formatNotetakerDuration } from '../domain/notetaker';

/** Keys as <kbd> chips ("Ctrl N"). */
export function Keys({ binding }: { binding: string }): React.JSX.Element {
  return <kbd>{keyParts(binding).join(' ')}</kbd>;
}

export function useShortcuts(): ReturnType<typeof shortcuts> {
  const raw = useSyncExternalStore(subscribeShortcuts, () => JSON.stringify(shortcuts()));
  return useMemo(() => JSON.parse(raw) as ReturnType<typeof shortcuts>, [raw]);
}

// Layout per DESIGN.md (Halftone Window): dotted desk → nav window (wordmark,
// Home / Library / Settings / Chat, background-run cells, model status, theme, REC /
// Record) → content (with the chat beside it) → footer. Setup is full-screen; the recording room is ink.
function Shell(): React.JSX.Element {
  const {
    route, go, recordingState, modelMeta, remoteAsrConfig, updateInfo, txStage, txProgress, meetings, pauseRecording, resumeRecording,
    addMoment,
  } = useApp();
  const keys = useShortcuts();
  const quickRecord = useQuickRecord();
  const takeNotes = useTakeNotes();
  const notesOk = useNotesSupport();
  const nt = useNotetaker();
  const [obsidianToast, setObsidianToast] = useState<ObsidianToast | null>(null);
  usePrefsVersion();
  useEffect(() => {
    if (isCoreApp()) {
      void notetakerStore.refreshStatus();
      void refreshGoogleStatus();
    }
  }, []);
  useEffect(() => {
    let running = false;
    const refresh = async (): Promise<void> => {
      if (running) return;
      running = true;
      try {
        const events = await pollCoreEvents();
        if (events.some((event) => event.type === AGENT_ACTION_EVENT)) void agentChat.refreshCurrent();
        if (events.some((event) => event.type === AGENT_STATE_EVENT)) void agentChat.stateChanged();
        // Started or stopped anywhere (another window, `ltc`): the store reads the core's recording again.
        if (events.some((event) => event.type === 'recording.state')) window.dispatchEvent(new Event(RECORDING_CHANGED));
        // Notes saved anywhere: each open notes field reads its meeting's notes again.
        if (events.some((event) => event.type === NOTES_EVENT)) notesChangedElsewhere();
        // Mind Flow (Notetaker) state/list updates.
        for (const event of events) {
          if (event.type === NOTETAKER_STATE_EVENT || event.type === NOTETAKER_CHANGED_EVENT) {
            void notetakerStore.onCoreEvent(event as { type?: string; id?: string; phase?: string });
          }
        }
        // The core wrote a meeting into the Obsidian vault (or could not).
        for (const event of events) {
          if (event.type !== OBSIDIAN_EVENT) continue;
          const toast = obsidianWritten(event as Record<string, unknown>);
          if (toast) setObsidianToast(toast);
        }
        for (const event of events) {
          if (event.type === GOOGLE_CHANGED_EVENT) {
            applyGoogleStatusEvent(event as Record<string, unknown>);
          }
        }
        if (events.some((event) => event.type === 'look.changed')) {
          try {
            await drawAnswer();
            window.dispatchEvent(new Event(LOOK_CHANGED));
          } catch { readLookAgain(loadAppearance()); }
        }
      } catch { /* Reconnect and focus recovery below will fetch the current value. */ }
      finally { running = false; }
    };
    const timer = window.setInterval(() => void refresh(), 250);
    const focus = (): void => { void drawAnswer().catch((err) => { if (isUnread(err)) readLookAgain(loadAppearance()); }); };
    window.addEventListener('focus', focus);
    // The window closes or goes to the background: save typed notes now.
    const leave = (): void => flushAllNotes();
    const hidden = (): void => { if (document.visibilityState === 'hidden') flushAllNotes(); };
    window.addEventListener('pagehide', leave);
    window.addEventListener('beforeunload', leave);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', focus);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('beforeunload', leave);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);
  const live = recordingState === 'RECORDING' || recordingState === 'PAUSED';

  // Global keys (Settings → App & updates lets the user rebind them).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const typing = isTypingTarget(e.target);
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'l' && !e.altKey && !e.metaKey) {
        // Also while typing: right after the chat made an ugly look, the cursor is in its message field.
        e.preventDefault();
        void restoreStandardLook();
        return;
      }
      if (matches(e, keys.notetaker)) {
        e.preventDefault();
        void notetakerStore.toggle();
        return;
      }
      if (matches(e, keys.record)) {
        e.preventDefault();
        if (live) go({ name: 'active' });
        else void quickRecord();
        return;
      }
      if (matches(e, keys.search) && route.name !== 'detail') {
        e.preventDefault();
        if (route.name !== 'library') go({ name: 'library' });
        requestAnimationFrame(() => document.querySelector<HTMLInputElement>('#library-search')?.focus());
        return;
      }
      if (typing || route.name !== 'active') return;
      if (matches(e, keys.pause)) {
        e.preventDefault();
        if (recordingState === 'RECORDING') void pauseRecording();
        else if (recordingState === 'PAUSED') void resumeRecording();
      } else if (matches(e, keys.moment) && live) {
        e.preventDefault();
        void addMoment().then(() =>
          requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.moment-label:last-of-type')?.focus()),
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go, route.name, recordingState, pauseRecording, resumeRecording, addMoment, keys, live, quickRecord]);

  // Transcriptions run in the background: show them in the nav window, and
  // say when one finishes while the user is elsewhere.
  const running = Object.keys(txStage);
  const titleOf = (id: string): string => meetings.find((m) => m.id === id)?.title ?? 'Meeting';
  const [finished, setFinished] = useState<{ id: string; ok: boolean } | null>(null);
  const prevRunning = useRef<string[]>([]);
  /** Runs that ended; reported once the meeting list shows their outcome. */
  const ended = useRef<string[]>([]);
  useEffect(() => {
    ended.current.push(...prevRunning.current.filter((id) => !running.includes(id)));
    prevRunning.current = running;
    for (const id of [...ended.current]) {
      const meeting = meetings.find((m) => m.id === id);
      if (meeting?.transcriptionStatus === 'processing') continue; // list not refreshed yet
      ended.current = ended.current.filter((x) => x !== id);
      const status = meeting?.transcriptionStatus;
      // Cancelled runs (back to not_started) and deleted meetings need no notice.
      if (status !== 'completed' && status !== 'failed') continue;
      if ((route.name === 'detail' || route.name === 'wrapup') && route.id === id) continue;
      setFinished({ id, ok: status === 'completed' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running.join(','), meetings]);

  // "Saved to Obsidian" goes by itself; a failure stays until dismissed.
  useEffect(() => {
    if (obsidianToast?.kind !== 'ok') return;
    const timer = window.setTimeout(() => setObsidianToast(null), 8000);
    return () => window.clearTimeout(timer);
  }, [obsidianToast]);

  // Remind to record when a calendar meeting starts (Home → Coming up).
  const upcoming = useUpcoming();
  const [reminder, setReminder] = useState<{ id: string; title: string } | null>(null);
  const reminded = useRef(new Set<string>());
  useEffect(() => {
    if (!remindToRecord() || upcoming.events.length === 0) return;
    const check = (): void => {
      if (live) return;
      const now = Date.now();
      const due = upcoming.events.find((e) => {
        const s = new Date(e.startIso).getTime();
        return !reminded.current.has(e.id) && s <= now + 60_000 && s > now - 5 * 60_000;
      });
      if (due) {
        reminded.current.add(due.id);
        setReminder({ id: due.id, title: due.title });
      }
    };
    check();
    const t = setInterval(check, 20_000);
    return () => clearInterval(t);
  }, [upcoming.events, live]);

  const remoteServer = remoteAsrActive(remoteAsrConfig) ? remoteAsrLabel(remoteAsrConfig) : null;
  const modelReady = remoteServer
    ? 'ready'
    : modelMeta.state === 'ready' ? 'ready' : modelMeta.state === 'downloading' ? 'working' : '';
  const onHome = route.name === 'home';
  const onLibrary = route.name === 'library' || route.name === 'detail' || route.name === 'wrapup';
  const onNotetaker = route.name === 'notetaker';

  // Chat with the user's own agent: beside the screen, or in its place on a
  // narrow window (`.has-chat` in styles.css), where going to a screen closes it.
  const chatOpen = useSyncExternalStore(agentChat.subscribe, () => agentChat.get().open);
  const chatButton = useRef<HTMLButtonElement>(null);
  const closeChat = useCallback(() => {
    agentChat.close();
    chatButton.current?.focus();
  }, []);
  const place = JSON.stringify(route);
  useEffect(() => {
    if (route.name === 'setup' || chatCoversScreen()) agentChat.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [place]);

  if (route.name === 'setup') return <Setup step={route.step ?? 1} />;

  return (
    <div className={`layout${route.name === 'active' ? ' is-room' : ''}${chatOpen ? ' has-chat' : ''}`}>
      <nav
        className="topbar"
        aria-label="Main"
        onClick={(e) => {
          // Also when the screen asked for is the one behind the chat.
          const to = (e.target as Element).closest('.brand, .navlink, .cell:not(.theme-cell)');
          if (to && to !== chatButton.current && chatCoversScreen()) agentChat.close();
        }}
      >
        <button type="button" className="brand" title="Home" onClick={() => go({ name: 'home' })}>
          <span className="dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span className="brand-name">local-transcriber</span>
        </button>
        <button type="button" className={`navlink${onHome ? ' active' : ''}`} aria-current={onHome ? 'page' : undefined} onClick={() => go({ name: 'home' })}>
          Home
        </button>
        <button
          type="button"
          className={`navlink${onLibrary ? ' active' : ''}`}
          aria-current={onLibrary ? 'page' : undefined}
          onClick={() => go({ name: 'library' })}
        >
          Library
        </button>
        <button
          type="button"
          className={`navlink${onNotetaker ? ' active' : ''}`}
          aria-current={onNotetaker ? 'page' : undefined}
          onClick={() => go({ name: 'notetaker' })}
        >
          Notetaker
        </button>
        <button
          type="button"
          className={`navlink${route.name === 'settings' ? ' active' : ''}`}
          aria-current={route.name === 'settings' ? 'page' : undefined}
          onClick={() => go({ name: 'settings' })}
        >
          Settings
        </button>
        <button
          ref={chatButton}
          type="button"
          className={`navlink${chatOpen ? ' is-open' : ''}`}
          aria-expanded={chatOpen}
          aria-controls={chatOpen ? 'agent-chat' : undefined}
          onClick={() => (chatOpen ? agentChat.close() : agentChat.open())}
        >
          Chat
        </button>
        <span className="topbar-fill" aria-hidden="true" />
        {nt.status.active ? (
          <button
            type="button"
            className={`cell mindflow-chip${nt.status.active.phase === 'paused' ? ' paused' : ''}`}
            title="Open Mind Flow (Notetaker)"
            onClick={() => go({ name: 'notetaker', id: nt.status.active?.id })}
          >
            <span className="lamp" aria-hidden="true" />
            MIND FLOW {nt.status.active.phase === 'paused' ? 'PAUSED' : ''} {formatNotetakerDuration(nt.status.active.elapsedMs)}
          </button>
        ) : nt.status.processingIds.length > 0 ? (
          <button
            type="button"
            className="cell busy-chip mindflow-chip"
            title="Open Mind Flow (Notetaker)"
            onClick={() => go({ name: 'notetaker', id: nt.status.processingIds[0] })}
          >
            MIND FLOW [~] Preparing
          </button>
        ) : null}
        {running.map((id) => (
          <button
            key={id}
            type="button"
            className="cell busy-chip"
            title={`Open ${titleOf(id)}`}
            onClick={() => go({ name: 'detail', id })}
          >
            {txStage[id] === 'queued' ? 'Queued' : `Transcribing ${Math.round((txProgress[id] ?? 0) * 100)}%`} · {titleOf(id)}
          </button>
        ))}
        {updateInfo?.available && (
          <button type="button" className="cell update-chip" onClick={() => go({ name: 'settings', tab: 'app' })}>
            Update available · v{updateInfo.version}
          </button>
        )}
        <button
          type="button"
          className={`cell model-chip ${modelReady}`}
          title={remoteServer ? `Transcription server: ${remoteServer}: open model settings` : `${modelMeta.modelId} (${modelMeta.state.replace('_', ' ')}): open model settings`}
          onClick={() => go({ name: 'settings', tab: 'models' })}
        >
          {remoteServer ? 'Server · Open WebUI' : modelChipLabel(modelMeta)}
        </button>
        <ThemeQuick />
        {live ? (
          <button
            type="button"
            className={`cell live${recordingState === 'PAUSED' ? ' paused' : ''}`}
            title="Open the recording in progress"
            onClick={() => go({ name: 'active' })}
          >
            <span className="lamp" aria-hidden="true" />
            {recordingState === 'PAUSED' ? 'PAUSED' : 'REC'} <ElapsedClock />
          </button>
        ) : (
          <button type="button" className="cell record" title="Start recording" onClick={() => void quickRecord()}>
            ● Record <Keys binding={keys.record} />
          </button>
        )}
      </nav>

      <div className="workspace">
        <main className="main">
          <div className={`container${route.name === 'home' || route.name === 'library' || route.name === 'notetaker' || route.name === 'detail' || route.name === 'active' || route.name === 'settings' || route.name === 'wrapup' ? ' wide' : ''}`}>
            {route.name === 'active' ? (
              <RecordingRoom />
            ) : route.name === 'notetaker' ? (
              <Notetaker id={route.id} />
            ) : route.name === 'detail' ? (
              <MeetingScreen id={route.id} query={route.q} tab={route.tab} />
            ) : route.name === 'wrapup' ? (
              <WrapUp id={route.id} step={route.step} />
            ) : route.name === 'settings' ? (
              <Settings />
            ) : route.name === 'library' ? (
              <Library view={route.view ?? 'list'} initialQuery={route.q} />
            ) : (
              <Home />
            )}
          </div>
          {finished && (
            <div className="notice-toast" role="status">
              <span>
                {finished.ok ? 'Transcript ready' : 'Transcription failed'}: {titleOf(finished.id)}
              </span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  go({ name: 'detail', id: finished.id });
                  setFinished(null);
                }}
              >
                Open
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setFinished(null)}>
                Dismiss
              </button>
            </div>
          )}
          {reminder && !finished && (
            <div className="notice-toast" role="status" aria-label="Meeting starting">
              <span>{reminder.title} starts now.</span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  setReminder(null);
                  void quickRecord(reminder.id);
                }}
              >
                ● Record
              </button>
              {notesOk === true && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setReminder(null);
                    void takeNotes({ eventId: reminder.id, title: reminder.title });
                  }}
                >
                  ✎ Take notes
                </button>
              )}
              <button type="button" className="btn btn-sm" onClick={() => setReminder(null)}>
                Dismiss
              </button>
            </div>
          )}
          {nt.readyToast && !onNotetaker && !finished && (
            <div className="notice-toast" role="status" aria-label="Mind Flow ready">
              <span>Mind Flow transcript ready: {nt.readyToast.title}</span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  const id = nt.readyToast!.id;
                  notetakerStore.dismissToast();
                  go({ name: 'notetaker', id });
                }}
              >
                Open
              </button>
              <button type="button" className="btn btn-sm" onClick={() => notetakerStore.dismissToast()}>
                Dismiss
              </button>
            </div>
          )}
          {nt.error && !onNotetaker && (
            <div className="error-toast" role="alert" aria-label="Mind Flow error">
              <span>{nt.error}</span>
              <button type="button" className="btn btn-sm" onClick={() => notetakerStore.clearError()}>
                Dismiss
              </button>
            </div>
          )}
          {obsidianToast && (obsidianToast.kind === 'error' || (!finished && !reminder && !nt.readyToast)) && (
            <div
              className={obsidianToast.kind === 'error' ? 'error-toast' : 'notice-toast'}
              role={obsidianToast.kind === 'error' ? 'alert' : 'status'}
              aria-label="Obsidian"
            >
              <span>{obsidianToast.text}</span>
              <button type="button" className="btn btn-sm" onClick={() => setObsidianToast(null)}>
                Dismiss
              </button>
            </div>
          )}
        </main>
        {chatOpen && <ChatPanel onClose={closeChat} />}
      </div>
      <footer className="footer-band">
        {remoteServer
          ? `Your recordings stay on this device; Transcribe sends their speech to ${remoteServer}.`
          : 'Your recording and transcript stay on this device. Nothing leaves it unless you upload it or send it in Chat.'}
      </footer>
    </div>
  );
}

/** The chat takes the place of the screen (same width as in styles.css). */
function chatCoversScreen(): boolean {
  return window.matchMedia('(max-width: 980px)').matches;
}

/** A change that was not saved, on every screen (also during setup). */
function SaveRefusal(): React.JSX.Element | null {
  const text = useSyncExternalStore(watchSaveRefusal, saveRefusal);
  const beside = useSyncExternalStore(agentChat.subscribe, () => agentChat.get().open);
  if (!text) return null;
  return (
    <div className={`error-toast${beside ? ' beside-chat' : ''}`} role="alert">
      <span>{text}</span>
      <button type="button" className="btn btn-sm" onClick={dismissSaveRefusal}>
        Dismiss
      </button>
    </div>
  );
}

export function App(): React.JSX.Element {
  return (
    <>
      <Shell />
      <SaveRefusal />
    </>
  );
}

/** Shared by screens that need to wait for a click before a long action. */
export function useBusy(): [string | null, (what: string, work: () => Promise<unknown>) => void, string | null, (e: string | null) => void] {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback((what: string, work: () => Promise<unknown>) => {
    setBusy(what);
    setError(null);
    work()
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(null));
  }, []);
  return [busy, run, error, setError];
}
