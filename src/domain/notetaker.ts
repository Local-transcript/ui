export type NotetakerPhase =
  | 'recording'
  | 'paused'
  | 'stopping'
  | 'transcribing'
  | 'preparing'
  | 'ready'
  | 'failed';

export type NotetakerMode = 'speaker' | 'device' | 'dual';

export interface ComprehensiveTranscript {
  markdown: string;
  mode: 'llm' | 'fallback';
  model?: string;
  fallbackReason?: string;
  createdAt: number;
}

export interface NotetakerSegment {
  id: string;
  sessionId: string;
  sequence: number;
  startMs: number;
  endMs: number;
  text: string;
}

export interface NotetakerObsidianMeta {
  path: string;
  sha256?: string;
  updatedAt?: number;
}

export interface NotetakerNote {
  id: string;
  title: string;
  mode: NotetakerMode;
  phase: NotetakerPhase;
  createdAt: number;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  error?: string;
  transcript?: ComprehensiveTranscript;
  segmentCount: number;
  asrModel?: string;
  obsidian?: NotetakerObsidianMeta;
}

export interface NotetakerActive {
  id: string;
  title: string;
  phase: 'recording' | 'paused' | 'stopping';
  mode: NotetakerMode;
  startedAt: number;
  elapsedMs: number;
  levels: number[];
}

export interface NotetakerStatus {
  active: NotetakerActive | null;
  processingIds: string[];
}

export const NOTETAKER_CLI_TOGGLE = 'local-transcribe --cli notetaker toggle';

/** MM:SS, or H:MM:SS once an hour is reached. */
export function formatNotetakerDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Timestamp prefix for raw transcript lines (MM:SS or H:MM:SS). */
export function formatTimestamp(ms: number): string {
  return formatNotetakerDuration(ms);
}

export function notetakerPhaseLabel(phase: NotetakerPhase): string {
  switch (phase) {
    case 'recording':
      return '[REC]';
    case 'paused':
      return '[~] Paused';
    case 'stopping':
      return '[~] Stopping';
    case 'transcribing':
      return '[~] Transcribing';
    case 'preparing':
      return '[~] Preparing';
    case 'ready':
      return '[x] Ready';
    case 'failed':
      return '[!] Failed';
  }
}

export function notetakerModeLabel(mode: NotetakerMode): string {
  switch (mode) {
    case 'speaker':
      return 'Speaker';
    case 'device':
      return 'Device';
    case 'dual':
      return 'Two-way';
  }
}

export function notetakerModeGlyph(mode: NotetakerMode): string {
  switch (mode) {
    case 'speaker':
      return '●';
    case 'device':
      return '▣';
    case 'dual':
      return '◐';
  }
}

export function formatNotetakerDate(ts: number): string {
  if (!ts) return '';
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function isNotetakerProcessing(phase: NotetakerPhase): boolean {
  return phase === 'stopping' || phase === 'transcribing' || phase === 'preparing';
}

/** Convert dBFS levels (e.g. -60..0) or linear 0..1 levels to linear 0..1 for LevelBars. */
export function normalizeNotetakerLevel(levels: number[]): number {
  if (!levels.length) return 0;
  let peak = 0;
  for (const raw of levels) {
    if (!Number.isFinite(raw)) continue;
    const lin = raw <= 0 ? Math.pow(10, raw / 20) : Math.min(1, raw);
    if (lin > peak) peak = lin;
  }
  return Math.max(0, Math.min(1, peak));
}

/** Format a Mind Flow note and its timestamped segments as a portable Markdown document. */
export function formatNotetakerExportMarkdown(note: NotetakerNote, segments: NotetakerSegment[]): string {
  const title = note.title.trim() || 'Untitled Mind Flow';
  const lines: string[] = [`# ${title}`, ''];
  const meta: string[] = [];
  if (note.createdAt) {
    meta.push(`- Date: ${new Date(note.createdAt).toISOString()}`);
  }
  meta.push(`- Source: ${notetakerModeLabel(note.mode)}`);
  meta.push(`- Duration: ${formatNotetakerDuration(note.durationMs)}`);
  if (note.asrModel) {
    meta.push(`- ASR: ${note.asrModel}`);
  }
  lines.push(...meta);

  const body = note.transcript?.markdown?.trim();
  if (body) {
    lines.push('', body);
  }

  if (segments.length > 0) {
    lines.push('', '## Raw Transcript', '');
    for (const seg of segments) {
      const text = seg.text.trim();
      if (!text) continue;
      lines.push(`- [${formatTimestamp(seg.startMs)}] ${text}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

/** Build a filesystem-safe `.md` filename for a Mind Flow note. */
export function notetakerExportFilename(note: NotetakerNote): string {
  const rawTitle = (note.title || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 80)
    .trim();
  const safeTitle = rawTitle || note.id.replace(/[^a-zA-Z0-9_-]+/g, '-') || 'mind-flow-note';

  let datePrefix = '';
  if (note.createdAt && Number.isFinite(note.createdAt)) {
    const d = new Date(note.createdAt);
    if (!Number.isNaN(d.getTime())) {
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      datePrefix = `${yyyy}-${mm}-${dd} `;
    }
  }

  return `${datePrefix}${safeTitle}.md`;
}
