import { beforeEach, describe, expect, it, vi } from 'vitest';

const coreCallMock = vi.fn();
let coreApp = true;

vi.mock('../platform/core', () => ({
  coreCall: (...args: unknown[]) => coreCallMock(...args),
  isCoreApp: () => coreApp,
}));

import {
  EMPTY_GOOGLE_STATUS,
  applyGoogleStatusEvent,
  cancelGoogleAuth,
  disconnectGoogle,
  getGoogleStatus,
  getGoogleStatusSnapshot,
  normalizeGoogleStatus,
  refreshGoogleStatus,
  resetGoogleStatusForTest,
  setGoogleClient,
  startGoogleAuth,
} from './google';

beforeEach(() => {
  coreCallMock.mockReset();
  coreApp = true;
  resetGoogleStatusForTest();
});

describe('google integration', () => {
  it('normalizes partial and malformed payloads to GoogleStatus', () => {
    expect(normalizeGoogleStatus(null)).toEqual(EMPTY_GOOGLE_STATUS);
    expect(
      normalizeGoogleStatus({
        connected: true,
        email: 'alex@example.com',
        scopes: ['calendar', 'gmail', 'calendar', 'invalid'],
        clientId: 'cid-1',
        hasClientSecret: true,
        expiresAtMs: 12345,
      }),
    ).toEqual({
      connected: true,
      pending: false,
      email: 'alex@example.com',
      scopes: ['calendar', 'gmail'],
      hasClientId: true,
      clientId: 'cid-1',
      hasClientSecret: true,
      expiresAtMs: 12345,
      lastError: null,
    });
  });

  it('fetches and stores status via google.status', async () => {
    coreCallMock.mockResolvedValueOnce({
      connected: true,
      pending: false,
      email: 'sam@example.com',
      scopes: ['calendar'],
      hasClientId: true,
      clientId: 'cid',
      hasClientSecret: false,
      expiresAtMs: null,
      lastError: null,
    });
    const st = await getGoogleStatus();
    expect(coreCallMock).toHaveBeenCalledWith('google.status', {});
    expect(st.connected).toBe(true);
    expect(getGoogleStatusSnapshot().email).toBe('sam@example.com');
  });

  it('saves client credentials and trims whitespace', async () => {
    coreCallMock.mockResolvedValueOnce({ ...EMPTY_GOOGLE_STATUS, hasClientId: true, clientId: 'cid-2', hasClientSecret: true });
    const st = await setGoogleClient('  cid-2  ', '  sec  ');
    expect(coreCallMock).toHaveBeenCalledWith('google.setClient', { clientId: 'cid-2', clientSecret: 'sec' });
    expect(st.hasClientId).toBe(true);
    expect(st.hasClientSecret).toBe(true);
  });

  it('starts and cancels OAuth sign-in', async () => {
    coreCallMock.mockResolvedValueOnce({ authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=s1', state: 's1' });
    const started = await startGoogleAuth(['calendar', 'gmail']);
    expect(coreCallMock).toHaveBeenCalledWith('google.authStart', { scopes: ['calendar', 'gmail'] });
    expect(started.state).toBe('s1');
    expect(getGoogleStatusSnapshot().pending).toBe(true);

    coreCallMock.mockResolvedValueOnce({ cancelled: true });
    const cancelled = await cancelGoogleAuth();
    expect(coreCallMock).toHaveBeenCalledWith('google.authCancel', {});
    expect(cancelled.cancelled).toBe(true);
    expect(getGoogleStatusSnapshot().pending).toBe(false);
  });

  it('disconnects and clears status', async () => {
    coreCallMock.mockResolvedValueOnce({ ...EMPTY_GOOGLE_STATUS, hasClientId: true, clientId: 'cid' });
    const st = await disconnectGoogle(true);
    expect(coreCallMock).toHaveBeenCalledWith('google.disconnect', { revoke: true });
    expect(st.connected).toBe(false);
  });

  it('applies google.changed events directly and refreshes on bare events', async () => {
    applyGoogleStatusEvent({
      type: 'google.changed',
      connected: true,
      pending: false,
      email: 'event@example.com',
      scopes: ['gmail'],
      hasClientId: true,
      clientId: 'cid',
      hasClientSecret: false,
      expiresAtMs: null,
      lastError: null,
    });
    expect(getGoogleStatusSnapshot().email).toBe('event@example.com');
    expect(coreCallMock).not.toHaveBeenCalled();

    coreCallMock.mockResolvedValueOnce({ ...EMPTY_GOOGLE_STATUS, email: 'refreshed@example.com', connected: true });
    applyGoogleStatusEvent({ type: 'google.changed' });
    await vi.waitFor(() => expect(getGoogleStatusSnapshot().email).toBe('refreshed@example.com'));
  });

  it('skips refreshGoogleStatus outside core mode', async () => {
    coreApp = false;
    const st = await refreshGoogleStatus();
    expect(st).toEqual(EMPTY_GOOGLE_STATUS);
    expect(coreCallMock).not.toHaveBeenCalled();
  });
});
