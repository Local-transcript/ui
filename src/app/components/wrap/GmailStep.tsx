import { useEffect, useState } from 'react';
import type { Meeting } from '../../../domain/meeting';
import {
  buildGmailDraft,
  createGmailDraft,
  parseEmailList,
  sendGmail,
} from '../../../integrations/gmail';
import { useGoogleStatus } from '../../../integrations/google';
import { isCoreApp } from '../../../platform/core';
import { openExternalUrl } from '../../../platform/desktop';
import { useApp } from '../../store.tsx';
import { ConfirmButton } from '../ConfirmButton.tsx';

/** Compact Gmail follow-up composer rendered inside ExportStep. */
export function GmailStep({
  meeting,
  onError,
}: {
  meeting: Meeting;
  onError: (e: string) => void;
}): React.JSX.Element | null {
  const { go, loadDetail } = useApp();
  const google = useGoogleStatus();
  const gmailReady = google.connected && google.scopes.includes('gmail');

  const [toRaw, setToRaw] = useState('');
  const [ccRaw, setCcRaw] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<'draft' | 'send' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!isCoreApp() || !gmailReady || loadedFor === meeting.id) return;
    let cancelled = false;
    setLoading(true);
    setNotice(null);
    buildGmailDraft(meeting.id)
      .then((d) => {
        if (cancelled) return;
        setToRaw(d.to.join(', '));
        setCcRaw(d.cc.join(', '));
        setSubject(d.subject);
        setBody(d.body);
        setLoadedFor(meeting.id);
      })
      .catch((e: unknown) => {
        if (!cancelled) onError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [gmailReady, loadedFor, meeting.id, onError]);

  if (!isCoreApp()) return null;

  if (!gmailReady) {
    return (
      <div className="mt-4" aria-label="Gmail follow-up">
        <p className="muted small mb-0">
          [ ] Gmail follow-up is not connected.{' '}
          <button type="button" className="link-btn" onClick={() => go({ name: 'settings', tab: 'integrations' })}>
            Connect Google in Settings → Integrations
          </button>
          .
        </p>
      </div>
    );
  }

  const to = parseEmailList(toRaw);
  const cc = parseEmailList(ccRaw);
  const canDraft = !busy && !loading && (subject.trim().length > 0 || body.trim().length > 0);
  const canSend = !busy && !loading && to.length > 0 && subject.trim().length > 0 && body.trim().length > 0;

  const submit = async (kind: 'draft' | 'send'): Promise<void> => {
    setBusy(kind);
    setNotice(null);
    try {
      const draft = { to, cc, subject: subject.trim(), body };
      if (kind === 'draft') {
        await createGmailDraft(meeting.id, draft);
        setNotice('[x] Saved draft in Gmail.');
      } else {
        await sendGmail(meeting.id, draft);
        setNotice(`[x] Sent email to ${to.join(', ')}.`);
      }
      await loadDetail(meeting.id);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const messages = meeting.gmailMessages ?? [];

  return (
    <div className="mt-4" aria-label="Gmail follow-up">
      <h4 className="sub-head">
        Gmail follow-up{google.email ? ` · ${google.email}` : ''}
      </h4>
      {loading ? (
        <p className="muted small">Preparing draft…</p>
      ) : (
        <>
          <label className="field-label mt-2" htmlFor={`gmail-to-${meeting.id}`}>
            To
          </label>
          <input
            id={`gmail-to-${meeting.id}`}
            className="input"
            value={toRaw}
            onChange={(e) => setToRaw(e.target.value)}
            placeholder="alice@example.com, bob@example.com"
          />
          <label className="field-label" htmlFor={`gmail-cc-${meeting.id}`}>
            Cc (optional)
          </label>
          <input
            id={`gmail-cc-${meeting.id}`}
            className="input"
            value={ccRaw}
            onChange={(e) => setCcRaw(e.target.value)}
            placeholder="team@example.com"
          />
          <label className="field-label" htmlFor={`gmail-subject-${meeting.id}`}>
            Subject
          </label>
          <input
            id={`gmail-subject-${meeting.id}`}
            className="input"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="Follow-up"
          />
          <label className="field-label" htmlFor={`gmail-body-${meeting.id}`}>
            Body
          </label>
          <textarea
            id={`gmail-body-${meeting.id}`}
            className="input"
            rows={6}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          <div className="btn-row">
            <button
              type="button"
              className="btn"
              disabled={!canDraft}
              onClick={() => void submit('draft')}
            >
              {busy === 'draft' ? 'Creating draft…' : 'Create Gmail draft'}
            </button>
            <ConfirmButton
              className="btn"
              disabled={!canSend}
              prompt={`Send this email to ${to.join(', ')}?`}
              confirmLabel="Yes, send email"
              onConfirm={() => void submit('send')}
            >
              {busy === 'send' ? 'Sending…' : 'Send email'}
            </ConfirmButton>
          </div>
          {notice && (
            <p className="muted small mb-0" role="status">
              {notice}
            </p>
          )}
        </>
      )}

      {messages.length > 0 && (
        <ul className="issue-list mt-3" aria-label="Gmail activity">
          {messages.map((msg) => (
            <li key={`${msg.kind}:${msg.id}`} className="issue-row">
              <span className="grow">
                <strong>
                  {msg.kind === 'sent' ? '[x] Sent' : '[x] Draft'} · {msg.subject || '(no subject)'}
                </strong>
                <small className="muted">
                  {msg.to.length > 0 ? ` · to ${msg.to.join(', ')}` : ''} ·{' '}
                  {new Date(msg.createdAt).toLocaleString(undefined, {
                    day: 'numeric',
                    month: 'short',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </small>
              </span>
              {msg.webUrl && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void openExternalUrl(msg.webUrl!)}
                >
                  Open in Gmail
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
