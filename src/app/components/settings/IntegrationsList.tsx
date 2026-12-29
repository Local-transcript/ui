import { useEffect, useState } from 'react';
import { useApp, type IntegrationId } from '../../store.tsx';
import { obsidianConfig } from '../../obsidian';
import { loadNativeSettings, watchNativeSettings } from '../../../platform/native-settings';
import { useGoogleStatus } from '../../../integrations/google';

/** Brand-coloured tiles (inline, so nothing is fetched from the network). */
function Icon({ id }: { id: IntegrationId }): React.JSX.Element {
  const common = { className: 'integration-icon', viewBox: '0 0 32 32', 'aria-hidden': true } as const;
  switch (id) {
    case 'obsidian':
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill="#7c3aed" />
          <path d="M19.5 5 11 9.5 8.5 17l4 8.5 7.5 1.5 3.5-6-1.5-7.5z" fill="#fff" fillOpacity=".92" />
          <path d="M19.5 5 14 13l6.5 1.5M12.5 25.5 14 13l-5.5 4" fill="none" stroke="#7c3aed" strokeWidth="1.2" strokeLinejoin="round" />
        </svg>
      );
    case 'google':
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill="#fff" stroke="#dadce0" />
          <rect x="7" y="8" width="18" height="17" rx="2.5" fill="#fff" stroke="#4285f4" strokeWidth="2" />
          <rect x="7" y="8" width="18" height="5" rx="2" fill="#4285f4" />
          <text x="16" y="22.5" textAnchor="middle" fontSize="9" fontWeight="700" fill="#4285f4" fontFamily="sans-serif">31</text>
        </svg>
      );
    case 'gitlab':
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill="#2b2b3a" />
          <path d="M16 26 6.5 18.4l1.7-5.6 2-6 2.4 6h6.8l2.4-6 2 6 1.7 5.6z" fill="#fc6d26" />
          <path d="M16 26 12.6 12.8h6.8z" fill="#e24329" />
        </svg>
      );
    case 'calendar':
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill="#0f766e" />
          <rect x="7" y="8.5" width="18" height="16" rx="2.5" fill="none" stroke="#fff" strokeWidth="2" />
          <path d="M7 14h18M12 6v4M20 6v4" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );
  }
}

interface Row {
  id: IntegrationId;
  name: string;
  about: string;
  status: string;
  connected: boolean;
}

/** Settings → Integrations: one collapsible box per tool; Configure opens its own page. */
export function IntegrationsList(): React.JSX.Element {
  const { go, gitlabConfig, calendarConfig } = useApp();
  const google = useGoogleStatus();
  const [obsidian, setObsidian] = useState(obsidianConfig);

  useEffect(() => {
    const read = (): void => setObsidian(obsidianConfig());
    void loadNativeSettings().then(read, () => undefined);
    return watchNativeSettings(read);
  }, []);

  const rows: Row[] = [
    {
      id: 'obsidian',
      name: 'Obsidian',
      about: 'Save each meeting as a Markdown note in your vault, or in a local export folder.',
      connected: (obsidian.enabled || obsidian.notetakerAutoExport) && obsidian.vaultDir !== '',
      status: obsidian.vaultDir ? `${obsidian.enabled ? 'On' : 'Off'} · ${obsidian.vaultDir}` : 'Not set up',
    },
    {
      id: 'google',
      name: 'Google (Calendar & Gmail)',
      about: 'Sign in with your own Google OAuth client to read your calendar and create events.',
      connected: google.connected,
      status: google.connected ? `Connected${google.email ? ` as ${google.email}` : ''}` : 'Not connected',
    },
    {
      id: 'gitlab',
      name: 'GitLab',
      about: 'Publish transcripts to a project as a wiki page, issue, or repository file.',
      connected: Boolean(gitlabConfig.token && gitlabConfig.project),
      status: gitlabConfig.token && gitlabConfig.project ? gitlabConfig.project : 'Not set up',
    },
    {
      id: 'calendar',
      name: 'Company calendar',
      about: 'Create calendar events from action items on your company CalDAV server.',
      connected: Boolean(calendarConfig.serverUrl && calendarConfig.username),
      status: calendarConfig.serverUrl ? calendarConfig.serverUrl : 'Not set up',
    },
  ];

  return (
    <div className="integration-list" aria-label="Integrations">
      {rows.map((r) => (
        <details key={r.id} className="integration-row" data-integration={r.id}>
          <summary>
            <Icon id={r.id} />
            <span className="grow">
              <b>{r.name}</b>
              <br />
              <small className="muted" style={{ overflowWrap: 'anywhere' }}>
                {r.status}
              </small>
            </span>
            {r.connected && <span className="badge badge-ok">On</span>}
          </summary>
          <div className="integration-body">
            <div className="muted">{r.about}</div>
            <div>
              <button type="button" className="btn btn-sm" onClick={() => go({ name: 'settings', tab: 'integrations', integration: r.id })}>
                Configure…
              </button>
            </div>
          </div>
        </details>
      ))}
    </div>
  );
}
