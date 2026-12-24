/**
 * Every network connection the app makes, each one started by the user
 * (Settings → Storage & privacy: "Network activity"). Kept on this device
 * (last 30 days, at most 300 entries). Nothing here is ever sent anywhere.
 */
import { isCoreApp, within } from './core';
import { changeNativeSetting, reloadNativeSetting } from './native-settings';
import { getPref, savePref, setPref } from './prefs';

export interface NetworkEntry {
  at: number;
  host: string;
  /** What the user did ("Created 3 issues from \"Q4 sync\""). */
  why: string;
  /** What left the computer ("3 titles", "Nothing (download)"). */
  sent: string;
}

const PREF = 'network-log';
const KEEP_MS = 30 * 24 * 3600 * 1000;
const MAX = 300;

export function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0] || url;
  }
}

export function networkLog(now = Date.now()): NetworkEntry[] {
  try {
    const rows = JSON.parse(getPref(PREF) ?? '[]') as NetworkEntry[];
    return Array.isArray(rows) ? rows.filter((r) => now - r.at < KEEP_MS) : [];
  } catch {
    return [];
  }
}

/** The core adds its own connections (chat messages, calendar): fetch them. */
export async function refreshNetworkLog(): Promise<void> {
  await reloadNativeSetting(PREF).catch(() => undefined);
}

/** On the core, new entries wait for each other: each one stores the whole list. */
let adding: Promise<void> = Promise.resolve();
const ADD_MS = 5_000; // a lost call must not hold up the next entries

/** Resolves when the entry is saved. */
function add(urlOrHost: string, why: string, sent: string, now: number): Promise<void> {
  const entry: NetworkEntry = { at: now, host: hostOf(urlOrHost), why, sent };
  const list = (): string => JSON.stringify([entry, ...networkLog(now)].slice(0, MAX));
  if (!isCoreApp()) {
    return savePref(PREF, list).then(() => {
      // The browser's own storage does not tell when it is full or off.
      if (!networkLog(now).some((e) => e.at === now && e.why === why)) throw new Error('not saved');
    });
  }
  // Start from the core's list, not from an old copy.
  const added = adding
    .then(() => within(ADD_MS, refreshNetworkLog()).catch(() => undefined))
    .then(() => within(ADD_MS, changeNativeSetting(PREF, list)));
  adding = added.catch(() => undefined);
  return added;
}

/** Record a connection; `urlOrHost` may be a full URL. Best-effort. */
export function logNetwork(urlOrHost: string, why: string, sent: string, now = Date.now()): void {
  void add(urlOrHost, why, sent, now).catch(() => undefined);
}

/** Word for word the core's sentence for its own requests. */
export const NOT_NOTED =
  'Nothing was sent, because it could not be noted in Network activity. Check that you are allowed to open and change your settings file, then try again.';

/** The entry could not be saved, so the request must not be made. */
export class NotNoted extends Error {
  constructor() {
    super(NOT_NOTED);
  }
}

/** The same rule as in the core: only these names, whatever else the address holds. */
export function onThisComputer(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url.includes('://') ? url : `https://${url}`).hostname);
  } catch {
    return false;
  }
}

/**
 * Before a request that carries meeting content: wait for its entry, or throw
 * `NotNoted`. A server on this computer is used either way; false: no entry.
 */
export async function noteFirst(urlOrHost: string, why: string, sent: string, now = Date.now()): Promise<boolean> {
  try {
    await add(urlOrHost, why, sent, now);
    return true;
  } catch {
    if (onThisComputer(urlOrHost)) return false;
    throw new NotNoted();
  }
}

/** False when it was refused. */
export function clearNetworkLog(): Promise<boolean> {
  return setPref(PREF, '[]');
}
