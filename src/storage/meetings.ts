import type { Meeting } from '../domain/meeting';
import { db } from './database';
import { invokeDesktop } from '../platform/desktop';
import { isCoreApp } from '../platform/core';

const STORE = 'meetings';

export async function saveMeeting(meeting: Meeting): Promise<void> {
  await db.put(STORE, meeting);
}

export async function getMeeting(id: string): Promise<Meeting | undefined> {
  return db.get<Meeting>(STORE, id);
}

export async function listMeetings(): Promise<Meeting[]> {
  const all = await db.getAll<Meeting>(STORE);
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteMeetingRecord(id: string): Promise<void> {
  // Core: the meeting and its segments go in one transaction.
  if (isCoreApp()) {
    await invokeDesktop('server_db_delete_meeting', { id });
    return;
  }
  await db.delete(STORE, id);
}

export async function findUnfinishedMeetings(): Promise<Meeting[]> {
  const all = await listMeetings();
  return all.filter((m) => m.unfinished || m.endedAt === undefined);
}

/**
 * Read-modify-write a meeting in ONE transaction, and only if it still exists.
 * Long-running work (transcription, uploads, summaries) must use this instead
 * of getMeeting → saveMeeting: if the user deletes the meeting meanwhile, a
 * plain save would resurrect it as a zombie record with no audio (§23).
 * Returns the stored meeting, or undefined when it no longer exists.
 */
export async function updateMeeting(
  id: string,
  change: Partial<Meeting> | ((m: Meeting) => Meeting),
): Promise<Meeting | undefined> {
  let result: Meeting | undefined;
  if (isCoreApp()) return updateInCore(id, change);
  await db.transaction([STORE], 'readwrite', (t) => {
    const os = t.objectStore(STORE);
    const req = os.get(id);
    req.onsuccess = () => {
      const current = req.result as Meeting | undefined;
      if (!current) return;
      result = typeof change === 'function' ? change(current) : { ...current, ...change };
      os.put(result);
    };
  });
  return result;
}

/** Attempts of the compare-and-set loop before a contended update gives up. */
const CORE_UPDATE_ATTEMPTS = 5;

/**
 * With the core: a partial change is merged by the core in ONE transaction
 * (`db.patch`). A function needs the current value, so it is compare-and-set:
 * read, apply, write only when the stored value is still the one read
 * (`db.putIfUnchanged`), else read again — the core's recorder and
 * transcription write the same records.
 */
async function updateInCore(
  id: string,
  change: Partial<Meeting> | ((m: Meeting) => Meeting),
): Promise<Meeting | undefined> {
  if (typeof change !== 'function') {
    const merged = await invokeDesktop<Meeting | null>('server_db_patch', { store: STORE, key: id, patch: change });
    return merged ?? undefined;
  }
  for (let attempt = 0; attempt < CORE_UPDATE_ATTEMPTS; attempt++) {
    const current = await db.get<Meeting>(STORE, id);
    if (!current) return undefined;
    const expected = JSON.parse(JSON.stringify(current)) as Meeting;
    const next = change(current);
    const stored = await invokeDesktop<boolean>('server_db_put_if_unchanged', { store: STORE, value: next, expected });
    if (stored) return next;
  }
  throw new Error(`The meeting kept changing while it was being updated (${CORE_UPDATE_ATTEMPTS} attempts). Try again.`);
}
