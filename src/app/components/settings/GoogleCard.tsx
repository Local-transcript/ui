import { useEffect, useState } from 'react';
import {
  cancelGoogleAuth,
  disconnectGoogle,
  refreshGoogleStatus,
  setGoogleClient,
  startGoogleAuth,
  useGoogleStatus,
  type GoogleScope,
} from '../../../integrations/google';
import { isCoreApp } from '../../../platform/core';
import { openExternalUrl } from '../../../platform/desktop';

/** Settings → Integrations: Google OAuth 2.0 (Calendar & Gmail). */
export function GoogleCard(): React.JSX.Element | null {
  const status = useGoogleStatus();
  const [clientId, setClientId] = useState(status.clientId);
  const [clientSecret, setClientSecret] = useState('');
  const [wantCalendar, setWantCalendar] = useState(true);
  const [wantGmail, setWantGmail] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isCoreApp()) return;
    void refreshGoogleStatus();
  }, []);

  useEffect(() => {
    if (status.clientId && !clientId) setClientId(status.clientId);
  }, [status.clientId, clientId]);

  if (!isCoreApp()) return null;

  const selectedScopes: GoogleScope[] = [
    ...(wantCalendar ? (['calendar'] as const) : []),
    ...(wantGmail ? (['gmail'] as const) : []),
  ];

  const onSaveClient = async (): Promise<void> => {
    const trimmed = clientId.trim();
    if (!trimmed) {
      setError('Enter your Google Cloud Desktop OAuth Client ID first.');
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await setGoogleClient(trimmed, clientSecret.trim() ? clientSecret.trim() : undefined);
      setClientSecret('');
      setMessage('Google OAuth client saved on this device.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onConnect = async (): Promise<void> => {
    if (selectedScopes.length === 0) {
      setError('Pick at least one Google scope (Calendar or Gmail).');
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const { authUrl } = await startGoogleAuth(selectedScopes);
      await openExternalUrl(authUrl);
      setMessage('Finish signing in in your browser. This card updates automatically.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onCancel = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await cancelGoogleAuth();
      setMessage('Google sign-in cancelled.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onDisconnect = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await disconnectGoogle(true);
      setMessage('Disconnected from Google and cleared local tokens.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" aria-label="Google account">
      <div className="model-title">
        <strong>Google (Calendar &amp; Gmail)</strong>
        {status.connected ? (
          <span className="badge badge-ok">[x] Connected</span>
        ) : status.pending ? (
          <span className="badge">[~] Waiting for browser</span>
        ) : null}
      </div>
      <div className="muted">
        Connect your own Google Cloud Desktop OAuth client to list/create Google Calendar events and draft or send
        follow-up emails in Gmail. OAuth tokens stay on this device; the app contacts Google only when you sign in,
        refresh your calendar, or create/send an email.
      </div>

      {status.connected && (
        <div className="row wrap mt-3" aria-label="Connected Google account">
          <span className="pill">
            [x] {status.email ?? 'Signed in'}
          </span>
          <span className="pill">
            {status.scopes.includes('calendar') ? '[x]' : '[ ]'} Google Calendar
          </span>
          <span className="pill">
            {status.scopes.includes('gmail') ? '[x]' : '[ ]'} Gmail
          </span>
        </div>
      )}

      <label className="field-label" htmlFor="google-client-id">
        OAuth Client ID (Desktop app)
      </label>
      <input
        id="google-client-id"
        className="input"
        value={clientId}
        onChange={(e) => setClientId(e.target.value)}
        placeholder="1234567890-xxxx.apps.googleusercontent.com"
        autoComplete="off"
      />
      <label className="field-label" htmlFor="google-client-secret">
        OAuth Client Secret (optional{status.hasClientSecret ? ' · saved' : ''})
      </label>
      <input
        id="google-client-secret"
        className="input"
        type="password"
        value={clientSecret}
        onChange={(e) => setClientSecret(e.target.value)}
        placeholder={status.hasClientSecret ? 'Saved on this device (enter to replace)' : 'Optional for Desktop OAuth clients'}
        autoComplete="off"
      />
      <div className="btn-row">
        <button type="button" className="btn" disabled={busy || !clientId.trim()} onClick={() => void onSaveClient()}>
          Save client
        </button>
      </div>

      <div className="row wrap mt-3" role="group" aria-label="Google scopes">
        <label className="check-row mt-0">
          <input
            type="checkbox"
            checked={wantCalendar}
            disabled={busy || status.pending}
            onChange={(e) => setWantCalendar(e.target.checked)}
          />
          Google Calendar
        </label>
        <label className="check-row mt-0">
          <input
            type="checkbox"
            checked={wantGmail}
            disabled={busy || status.pending}
            onChange={(e) => setWantGmail(e.target.checked)}
          />
          Gmail
        </label>
      </div>

      <div className="btn-row">
        {!status.pending && (
          <button
            type="button"
            className="btn"
            disabled={busy || !status.hasClientId || selectedScopes.length === 0}
            onClick={() => void onConnect()}
          >
            {status.connected ? 'Reconnect with Google' : 'Connect with Google'}
          </button>
        )}
        {status.pending && (
          <button type="button" className="btn" disabled={busy} onClick={() => void onCancel()}>
            Cancel sign-in
          </button>
        )}
        {status.connected && (
          <button type="button" className="btn" disabled={busy} onClick={() => void onDisconnect()}>
            Disconnect
          </button>
        )}
      </div>

      {!status.hasClientId && (
        <p className="muted small mb-0">Save an OAuth Client ID first to enable signing in with Google.</p>
      )}
      {message && (
        <p className="muted small mb-0" role="status">
          {message}
        </p>
      )}
      {(error || status.lastError) && (
        <p className="error small mb-0" role="alert">
          {error ?? status.lastError}
        </p>
      )}
    </section>
  );
}
