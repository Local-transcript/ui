import { useSyncExternalStore } from 'react';
import { coreCall, isCoreApp } from '../platform/core';

export const GOOGLE_CHANGED_EVENT = 'google.changed';

export type GoogleScope = 'calendar' | 'gmail';

export interface GoogleStatus {
  connected: boolean;
  pending: boolean;
  email: string | null;
  scopes: GoogleScope[];
  hasClientId: boolean;
  clientId: string;
  hasClientSecret: boolean;
  expiresAtMs: number | null;
  lastError: string | null;
}

export interface GoogleAuthStartResult {
  authUrl: string;
  state: string;
}

export const EMPTY_GOOGLE_STATUS: GoogleStatus = {
  connected: false,
  pending: false,
  email: null,
  scopes: [],
  hasClientId: false,
  clientId: '',
  hasClientSecret: false,
  expiresAtMs: null,
  lastError: null,
};

function normalizeScopes(raw: unknown): GoogleScope[] {
  if (!Array.isArray(raw)) return [];
  const out: GoogleScope[] = [];
  for (const s of raw) {
    if ((s === 'calendar' || s === 'gmail') && !out.includes(s)) out.push(s);
  }
  return out;
}

export function normalizeGoogleStatus(raw: unknown): GoogleStatus {
  if (!raw || typeof raw !== 'object') return EMPTY_GOOGLE_STATUS;
  const v = raw as Record<string, unknown>;
  const clientId = typeof v.clientId === 'string' ? v.clientId : '';
  return {
    connected: v.connected === true,
    pending: v.pending === true,
    email: typeof v.email === 'string' && v.email ? v.email : null,
    scopes: normalizeScopes(v.scopes),
    hasClientId: v.hasClientId === true || clientId.length > 0,
    clientId,
    hasClientSecret: v.hasClientSecret === true,
    expiresAtMs: typeof v.expiresAtMs === 'number' && Number.isFinite(v.expiresAtMs) ? v.expiresAtMs : null,
    lastError: typeof v.lastError === 'string' && v.lastError ? v.lastError : null,
  };
}

let current: GoogleStatus = EMPTY_GOOGLE_STATUS;
const listeners = new Set<() => void>();

function publish(next: GoogleStatus): GoogleStatus {
  current = next;
  listeners.forEach((l) => l());
  return next;
}

export function getGoogleStatusSnapshot(): GoogleStatus {
  return current;
}

export function useGoogleStatus(): GoogleStatus {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    getGoogleStatusSnapshot,
  );
}

export async function getGoogleStatus(): Promise<GoogleStatus> {
  const res = await coreCall<unknown>('google.status', {});
  return publish(normalizeGoogleStatus(res));
}

export async function refreshGoogleStatus(): Promise<GoogleStatus> {
  if (!isCoreApp()) return current;
  try {
    return await getGoogleStatus();
  } catch {
    return current;
  }
}

export function applyGoogleStatusEvent(payload: unknown): void {
  // Initial synthetic event from pollCoreEvents has only `{ type: 'google.changed' }`.
  if (payload && typeof payload === 'object' && typeof (payload as Record<string, unknown>).connected === 'boolean') {
    publish(normalizeGoogleStatus(payload));
    return;
  }
  void refreshGoogleStatus();
}

export async function setGoogleClient(clientId: string, clientSecret?: string): Promise<GoogleStatus> {
  const params: Record<string, unknown> = { clientId: clientId.trim() };
  if (clientSecret !== undefined) params.clientSecret = clientSecret.trim();
  const res = await coreCall<unknown>('google.setClient', params);
  return publish(normalizeGoogleStatus(res));
}

export async function startGoogleAuth(scopes?: GoogleScope[]): Promise<GoogleAuthStartResult> {
  const params: Record<string, unknown> = scopes && scopes.length > 0 ? { scopes } : {};
  const res = await coreCall<GoogleAuthStartResult>('google.authStart', params);
  publish({ ...current, pending: true, lastError: null });
  return res;
}

export async function cancelGoogleAuth(): Promise<{ cancelled: boolean }> {
  const res = await coreCall<{ cancelled: boolean }>('google.authCancel', {});
  publish({ ...current, pending: false });
  return res;
}

export async function disconnectGoogle(revoke = false): Promise<GoogleStatus> {
  const res = await coreCall<unknown>('google.disconnect', { revoke });
  return publish(normalizeGoogleStatus(res));
}

export function resetGoogleStatusForTest(): void {
  current = EMPTY_GOOGLE_STATUS;
  listeners.clear();
}
