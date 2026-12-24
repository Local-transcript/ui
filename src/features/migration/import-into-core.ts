/**
 * One-time move of the desktop app's data into local-transcript-core.
 *
 * - Files the core can read itself (native recordings, settings.json):
 *   `migrate.importFiles`, once (`migrate.filesImportedAt`).
 * - What only this webview can read — meetings, transcripts and kv rows in
 *   IndexedDB, and recordings in OPFS (webviews that had it): pushed through
 *   the core API, once (`migrate.webviewImportedAt`). Records the core
 *   already has are never overwritten.
 *
 * The old data is left in place (nothing is deleted), so a failed import can
 * simply run again at the next start.
 */
import { coreCall, isCoreApp, within } from '../../platform/core';
import { settingsAnswer } from '../../platform/native-settings';
import { readLocalStore } from '../../storage/database';
import { bytesToBase64 } from '../../asr/wav';

export const FILES_DONE = 'migrate.filesImportedAt';
export const WEBVIEW_DONE = 'migrate.webviewImportedAt';

export interface ImportReport {
  files?: { recordingsCopied: number; recordingsSkipped: number; settingsImported: number };
  meetings: number;
  segments: number;
  kv: number;
  opfsMeetings: number;
  error?: string;
}

interface Row {
  id?: string;
  key?: string;
  meetingId?: string;
  value?: unknown;
}

/**
 * Run whatever part of the import has not happened yet. Null outside core mode.
 * `began`: there is something to do, which may take minutes. Rejects only when
 * the core does not say within `ms` what was imported; a failed import is in the report.
 */
export async function importIntoCore(ms: number, began: () => void): Promise<ImportReport | null> {
  if (!isCoreApp()) return null;
  const report: ImportReport = { meetings: 0, segments: 0, kv: 0, opfsMeetings: 0 };
  // While the settings cannot be read, nobody knows what was imported: wait for the next start.
  const settings = settingsAnswer(await within(ms, coreCall('settings.get', { withState: true })));
  if (settings?.readable === false) return { ...report, error: settings.message ?? 'The settings cannot be read.' };
  const done = settings?.values ?? {};
  if (done[FILES_DONE] != null && done[WEBVIEW_DONE] != null) return report;
  began();
  try {
    if (done[FILES_DONE] == null) report.files = await coreCall('migrate.importFiles');
    if (done[WEBVIEW_DONE] != null) return report;
    await importWebview(report);
    await coreCall('settings.set', { key: WEBVIEW_DONE, value: Date.now() });
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
  }
  return report;
}

async function importWebview(report: ImportReport): Promise<void> {
  let meetings: Row[];
  try {
    meetings = await readLocalStore<Row>('meetings');
  } catch {
    // No (readable) webview database: nothing of it to import.
    return;
  }
  const segments = await readLocalStore<Row>('segments').catch(() => [] as Row[]);
  const kv = await readLocalStore<Row>('kv').catch(() => [] as Row[]);

  for (const m of meetings) {
    if (!m.id) continue;
    const existing = await coreCall<unknown>('db.get', { store: 'meetings', key: m.id });
    if (existing != null) continue;
    const mine = segments.filter((s) => s.meetingId === m.id);
    // Meeting and transcript together; segments first so a crash in between
    // never leaves a "completed" meeting without its lines.
    for (const s of mine) await coreCall('db.put', { store: 'segments', value: s });
    await coreCall('db.put', { store: 'meetings', value: m });
    report.meetings++;
    report.segments += mine.length;
    if (await copyOpfsRecording(m.id)) report.opfsMeetings++;
  }
  for (const row of kv) {
    if (!row.key) continue;
    const existing = await coreCall<unknown>('db.get', { store: 'kv', key: row.key });
    if (existing != null) continue;
    await coreCall('db.put', { store: 'kv', value: row });
    report.kv++;
  }
}

/** OPFS `meetings/<id>/[<track>/]<chunk>` → the core's recording store. */
async function copyOpfsRecording(id: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return false;
  const tracks = await coreCall<{ track: string; chunks: string[] }[] | null>('recordings.list', { meetingId: id }).catch(() => null);
  if (tracks?.some((t) => t.chunks.length > 0)) return false;
  let dir: FileSystemDirectoryHandle;
  try {
    const root = await navigator.storage.getDirectory();
    dir = await (await root.getDirectoryHandle('meetings')).getDirectoryHandle(id);
  } catch {
    return false;
  }
  let copied = false;
  const copyDir = async (handle: FileSystemDirectoryHandle, track: string) => {
    const entries: [string, FileSystemHandle][] = [];
    for await (const entry of (handle as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      entries.push(entry);
    }
    entries.sort(([a], [b]) => a.localeCompare(b));
    for (const [name, h] of entries) {
      if (h.kind === 'directory') {
        if (!track) await copyDir(h as FileSystemDirectoryHandle, name);
        continue;
      }
      const file = await (h as FileSystemFileHandle).getFile();
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (name === 'meta.json') {
        await coreCall('recordings.writeMeta', { meetingId: id, meta: new TextDecoder().decode(bytes) });
      } else {
        await coreCall('recordings.writeChunk', { request: { meetingId: id, track, name, dataBase64: bytesToBase64(bytes) } });
        copied = true;
      }
    }
  };
  await copyDir(dir, '');
  return copied;
}
