/**
 * One-click recording (nav "● Record", Ctrl+N, "Record now" on a calendar
 * event, the start reminder): the default source, named after the calendar
 * meeting that is on (Settings → Recording), with its agenda. A failure
 * (e.g. the microphone is blocked) lands on Home, which shows it.
 */
import { useCallback, useSyncExternalStore } from 'react';
import { useApp } from './store.tsx';
import { defaultSource, recordingPrefs } from './preferences';
import { agendaFromEvent, eventNow, useUpcoming } from './upcoming';
import { MediaAccessError, type MediaAccessFailure } from '../audio/permissions';
import type { Meeting, RecordingMode } from '../domain/meeting';
import type { AgendaItem } from '../domain/agenda';
import type { ServerEvent } from '../integrations/calendar';

let lastError: MediaAccessFailure | string | null = null;
const listeners = new Set<() => void>();
export function setStartError(e: MediaAccessFailure | string | null): void {
  lastError = e;
  listeners.forEach((l) => l());
}
export function useStartError(): MediaAccessFailure | string | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => lastError,
  );
}

export function errorOf(e: unknown): MediaAccessFailure | string {
  return e instanceof MediaAccessError ? e.failure : e instanceof Error ? e.message : String(e);
}

/** Recording settings an event implies: its title, agenda, and Call when it has a video link. */
export function fromEvent(e: ServerEvent & { hasCallLink?: boolean }, mode: RecordingMode) {
  return {
    title: e.title,
    mode: e.hasCallLink ? ('dual' as const) : mode,
    agenda: agendaFromEvent(e),
    calendarSource: { title: e.title, startIso: e.startIso, ...(e.location ? { location: e.location } : {}) },
  };
}

export function useQuickRecord(): (eventId?: string) => Promise<void> {
  const { startRecording, go } = useApp();
  const upcoming = useUpcoming();
  return useCallback(
    async (eventId?: string) => {
      setStartError(null);
      const ev = eventId ? upcoming.events.find((e) => e.id === eventId) : recordingPrefs().nameFromCalendar ? eventNow(upcoming.events) : null;
      const mode = defaultSource();
      const plan = ev ? fromEvent(ev, mode) : { title: '', mode, agenda: [], calendarSource: undefined };
      try {
        await startRecording(plan.title, plan.mode, plan.agenda, plan.calendarSource ? { calendarSource: plan.calendarSource } : {});
      } catch (e) {
        setStartError(errorOf(e));
        go({ name: 'home' });
      }
    },
    [startRecording, go, upcoming.events],
  );
}

/* ---------- "Take notes": record the call with the live draft and a notes field ---------- */

let needLiveModel = false;
const offerListeners = new Set<() => void>();
/** Take notes was pressed with no live speech model: Home offers to download one. */
export function setLiveModelOffer(on: boolean): void {
  needLiveModel = on;
  offerListeners.forEach((l) => l());
}
export function useLiveModelOffer(): boolean {
  return useSyncExternalStore(
    (l) => {
      offerListeners.add(l);
      return () => offerListeners.delete(l);
    },
    () => needLiveModel,
  );
}

/**
 * Start "Take notes": a Call recording (mic + call) with live transcription on,
 * even when the live switch is off. No live model yet: nothing starts and Home
 * offers to download one.
 */
export function useTakeNotes(): (plan: { title: string; agenda?: AgendaItem[]; calendarSource?: Meeting['calendarSource'] } | { eventId: string; title?: string }) => Promise<void> {
  const { startRecording, go, liveChoice } = useApp();
  const upcoming = useUpcoming();
  return useCallback(
    async (plan) => {
      setStartError(null);
      if (!liveChoice) {
        setLiveModelOffer(true);
        go({ name: 'home' });
        return;
      }
      setLiveModelOffer(false);
      let title = '';
      let agenda: AgendaItem[] = [];
      let calendarSource: Meeting['calendarSource'];
      if ('eventId' in plan) {
        const ev = upcoming.events.find((e) => e.id === plan.eventId);
        if (ev) ({ title, agenda, calendarSource } = fromEvent(ev, 'dual'));
        else title = plan.title ?? '';
      } else {
        ({ title } = plan);
        agenda = plan.agenda ?? [];
        calendarSource = plan.calendarSource;
      }
      try {
        await startRecording(title, 'dual', agenda, { notes: true, ...(calendarSource ? { calendarSource } : {}) });
      } catch (e) {
        setStartError(errorOf(e));
        go({ name: 'home' });
      }
    },
    [startRecording, go, liveChoice, upcoming.events],
  );
}
