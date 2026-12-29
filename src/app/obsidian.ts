/**
 * Save to Obsidian (core 0.4.0, plan sections 1 and 7, U5). The core writes
 * each meeting as a Markdown note into the owner's vault by itself, after Stop,
 * a transcript or a notes save; the app never writes a file. The app only
 * keeps the setting, checks the chosen folder through `obsidian.setVault`, and
 * shows what the core reports in `obsidian.written`.
 *
 * The desktop shell passes only an error's message, so refusals are told apart
 * by their words and said again in plain words.
 */
import { useSyncExternalStore } from 'react';
import { coreCall } from '../platform/core';
import { changeNativeSetting, nativeSettingsSnapshot, reloadNativeSetting } from '../platform/native-settings';

export const OBSIDIAN_KEY = 'obsidian-config';
export const OBSIDIAN_EVENT = 'obsidian.written';

export interface ObsidianConfig {
  enabled: boolean;
  vaultDir: string;
  subfolder: string;
  notetakerAutoExport: boolean;
  notetakerSubfolder: string;
}

export const DEFAULT_OBSIDIAN: ObsidianConfig = {
  enabled: false,
  vaultDir: '',
  subfolder: 'Meetings',
  notetakerAutoExport: false,
  notetakerSubfolder: 'Notetaker',
};

export const OBSIDIAN_OLD_CORE_LINE =
  'Save to Obsidian needs a newer background part of the app (version 0.4.0 or later). Update the app to use it.';
export const SYNC_CAVEAT =
  'If this vault is synced (Obsidian Sync or a cloud folder), that sync uploads the notes too; the app itself sends nothing.';
export const SAVED_TEXT = 'Saved to Obsidian';
export const SIDE_COPY_TEXT =
  'The note in Obsidian was changed there, so the app kept your edits and saved its version next to it as "(app copy)".';

/** The setting as stored, with the defaults for anything missing or of the wrong kind. */
export function configFrom(value: unknown): ObsidianConfig {
  const v = (value && typeof value === 'object' ? value : {}) as Partial<Record<keyof ObsidianConfig, unknown>>;
  return {
    enabled: v.enabled === true,
    vaultDir: typeof v.vaultDir === 'string' ? v.vaultDir : '',
    subfolder: typeof v.subfolder === 'string' ? v.subfolder : DEFAULT_OBSIDIAN.subfolder,
    notetakerAutoExport: v.notetakerAutoExport === true,
    notetakerSubfolder: typeof v.notetakerSubfolder === 'string' ? v.notetakerSubfolder : DEFAULT_OBSIDIAN.notetakerSubfolder,
  };
}

/** The setting as loaded (off until the settings are read). */
export function obsidianConfig(): ObsidianConfig {
  return configFrom(nativeSettingsSnapshot()?.[OBSIDIAN_KEY]);
}

/** Change parts of the setting, made from what the settings file holds now. */
export function saveObsidianConfig(patch: Partial<ObsidianConfig>): Promise<void> {
  return changeNativeSetting(OBSIDIAN_KEY, (settings) => ({ ...configFrom(settings[OBSIDIAN_KEY]), ...patch }));
}

export interface VaultCheck {
  path: string;
  writable: boolean;
  /** The folder has an `.obsidian` folder, so Obsidian opened it as a vault. */
  isVault: boolean;
}

/** The core checks the folder and stores it; it never creates it. */
export async function setObsidianVault(path: string): Promise<VaultCheck> {
  const r = await coreCall<Partial<VaultCheck> | null>('obsidian.setVault', { path });
  await reloadNativeSetting(OBSIDIAN_KEY).catch(() => undefined);
  return { path: typeof r?.path === 'string' ? r.path : path, writable: r?.writable !== false, isVault: r?.isVault === true };
}

/** Why a subfolder cannot be used, or null. It must be a plain name (or names) inside the vault. */
export function subfolderProblem(subfolder: string): string | null {
  const s = subfolder.trim();
  if (!s) return null;
  if (/^[\\/]/.test(s) || /^[a-z]:/i.test(s) || s.split(/[\\/]+/).some((part) => part === '..'))
    return 'The subfolder must stay inside the vault. Use a plain name like Meetings or Work/Meetings.';
  return null;
}

/** A refusal of the core, in plain words. */
export function plainObsidianError(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err ?? '')).trim();
  if (/symlink|symbolic|\blink/i.test(msg))
    return 'That folder or note is a link to somewhere else. Pick the real folder; the app does not follow links.';
  if (/outside|escape|inside the vault|\.\./i.test(msg))
    return 'The subfolder must stay inside the vault. Use a plain name like Meetings or Work/Meetings.';
  if (/missing|not found|does not exist|no such|not a folder|not a directory/i.test(msg))
    return 'That vault folder is gone. Pick it again; the app never creates the vault folder.';
  if (/cannot write|writ|permission|denied|read-only/i.test(msg))
    return 'The app cannot write in that folder. Pick a folder you can change, or check its permissions.';
  if (/unknown method/i.test(msg)) return OBSIDIAN_OLD_CORE_LINE;
  return msg ? `Could not save to Obsidian: ${msg}` : 'Could not save to Obsidian.';
}

export type WriteStatus = 'written' | 'side-copy' | 'off' | 'unchanged' | 'failed';

export interface ObsidianWrite {
  meetingId: string;
  path: string;
  status: WriteStatus;
  error: string | null;
  /** When this window heard of it. */
  at: number;
}

export interface ObsidianToast {
  kind: 'ok' | 'error';
  text: string;
  path: string;
}

let last: ObsidianWrite | null = null;
const listeners = new Set<() => void>();
const sideCopied = new Set<string>();

/**
 * An `obsidian.written` event: remembered for the card, and the toast to show,
 * if any. A bare event (the shell lost the details) and `off`/`unchanged` show
 * nothing; the side-copy message comes once per meeting while the app runs.
 */
export function obsidianWritten(event: Record<string, unknown>, now = Date.now()): ObsidianToast | null {
  const status = event.status as WriteStatus | undefined;
  const meetingId = typeof event.meetingId === 'string' ? event.meetingId : '';
  if (!status || !['written', 'side-copy', 'off', 'unchanged', 'failed'].includes(status)) return null;
  const path = typeof event.path === 'string' ? event.path : '';
  const raw = typeof event.error === 'string' ? event.error : typeof event.message === 'string' ? event.message : '';
  const error = status === 'failed' ? plainObsidianError(raw) : null;
  if (status !== 'off' && status !== 'unchanged') {
    last = { meetingId, path, status, error, at: now };
    listeners.forEach((l) => l());
  }
  if (status === 'written') return { kind: 'ok', text: SAVED_TEXT, path };
  if (status === 'failed') return { kind: 'error', text: error!, path };
  if (status === 'side-copy') {
    if (sideCopied.has(meetingId)) return null;
    sideCopied.add(meetingId);
    return { kind: 'ok', text: SIDE_COPY_TEXT, path };
  }
  return null;
}

/** The last write this window heard of. */
export function lastObsidianWrite(): ObsidianWrite | null {
  return last;
}

export function useLastObsidianWrite(): ObsidianWrite | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    lastObsidianWrite,
  );
}

/** Test hook. */
export function resetObsidianSession(): void {
  last = null;
  sideCopied.clear();
}

export interface ObsidianWriteResult {
  path: string | null;
  status: 'written' | 'side-copy' | 'off' | 'unchanged';
}

/** Ask the core to write a meeting's note into the Obsidian vault right now. */
export async function writeMeetingToObsidian(meetingId: string): Promise<ObsidianWriteResult> {
  const res = await coreCall<ObsidianWriteResult>('obsidian.write', { meetingId });
  obsidianWritten({ meetingId, path: res.path ?? '', status: res.status });
  return res;
}
