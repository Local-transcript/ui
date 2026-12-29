import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordingPrefs, setRecordingPrefs } from '../app/preferences';
import { importIntoCore } from '../features/migration/import-into-core';
import { DEFAULT_CALENDAR_CONFIG, type CalendarConfig } from '../integrations/calendar';
import { getCalendarStore, setActiveCalendarProvider, setCalendarConfig } from '../integrations/calendar-store';
import { DEFAULT_GITLAB_CONFIG } from '../integrations/gitlab';
import { getGitlabConfig, setGitlabConfig } from '../integrations/gitlab-store';
import { db } from '../storage/database';
import { setCoreMode } from './core';
import { loadNativeSettings, nativeSettingsTrusted, resetNativeSettingsCache } from './native-settings';
import { logNetwork, refreshNetworkLog } from './network-log';
import { getPref, setPref } from './prefs';
import { dismissSaveRefusal, saveRefusal } from './save-refusal';

/**
 * A core whose settings file cannot be read for a while. What the app read then
 * (nothing, or the older backup) must never be saved over what the file holds.
 */
const REFUSED = 'Your settings file cannot be read, so nothing was saved. Check that you are allowed to open it, then try again.';
const account = (provider: CalendarConfig['provider']): CalendarConfig =>
  ({ ...DEFAULT_CALENDAR_CONFIG, provider, serverUrl: `https://${provider}.example/dav`, username: 'u', password: `secret-${provider}` });
const FILE = {
  'recording-prefs': JSON.stringify({ consentReminder: false }),
  'gitlab-config': { url: 'https://git.example', project: 'team/notes', token: 'saved-token', labels: 'mine' },
  'calendar-config': JSON.stringify({ activeProvider: 'ews', configs: { ews: account('ews'), graph: account('graph') } }),
};

let file: Record<string, unknown>;
let backup: Record<string, unknown>;
let readable: boolean;
let older: boolean;
let sent: { method: string; params: Record<string, unknown> }[];
let rows: Record<string, unknown>;
let local: Map<string, string>;
/** Runs before the core answers. */
let before: (method: string) => Promise<void> | void;

const settle = () => new Promise((r) => setTimeout(r, 5));
const sets = () => sent.filter((c) => c.method === 'settings.set').map((c) => c.params.key);
const savedCalendars = () => JSON.parse(String(file['calendar-config'])) as { activeProvider: string; configs: Record<string, CalendarConfig> };

beforeEach(() => {
  file = structuredClone(FILE);
  [backup, readable, older, sent, rows, local, before] = [{}, false, false, [], {}, new Map(), () => undefined];
  vi.stubGlobal('localStorage', { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => void local.set(k, v) });
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {
      invoke: async (_: string, { method, params }: { method: string; params: Record<string, unknown> }) => {
        sent.push({ method, params });
        const values = structuredClone(readable ? file : backup);
        await before(method);
        if (method === 'settings.set') {
          if (!readable) throw REFUSED;
          file[String(params.key)] = params.value;
        }
        if (method === 'settings.get') return params.withState && !older ? { values, readable, message: readable ? null : REFUSED } : params.key ? (values[String(params.key)] ?? null) : values;
        if (method === 'db.get') return rows[String(params.key)] ?? null;
        return null;
      },
    },
  });
  setCoreMode(true);
  resetNativeSettingsCache();
  dismissSaveRefusal();
});
afterEach(() => {
  setCoreMode(false);
  resetNativeSettingsCache();
  vi.unstubAllGlobals();
});

for (const from of ['nothing', 'an older backup', 'an older core'] as const) {
  describe(`opened with ${from}, repaired, then "try again"`, () => {
    beforeEach(async () => {
      older = from === 'an older core';
      if (from === 'an older backup') {
        backup = { 'calendar-config': JSON.stringify({ activeProvider: 'graph', configs: { graph: { ...account('graph'), password: 'old' } } }), 'gitlab-config': { url: 'https://git.example', token: 'old-token' } };
      }
      await loadNativeSettings();
    });

    it('keeps the other calendar accounts', async () => {
      const shown = (await getCalendarStore()).configs.caldav;
      await expect(setCalendarConfig(account('caldav'), shown)).rejects.toThrow(older ? '' : REFUSED);
      readable = true;
      expect(await setCalendarConfig(account('caldav'), shown)).toEqual(account('caldav'));
      expect(savedCalendars()).toMatchObject({ activeProvider: 'caldav', configs: { caldav: account('caldav'), ews: account('ews'), graph: account('graph') } });
    });

    it('switches the calendar without changing an account', async () => {
      await setActiveCalendarProvider('caldav').catch(() => undefined);
      readable = true;
      await setActiveCalendarProvider('graph');
      expect(savedCalendars()).toMatchObject({ activeProvider: 'graph', configs: { ews: account('ews'), graph: account('graph') } });
    });

    it('changes only what was typed for GitLab', async () => {
      const shown = await getGitlabConfig();
      const typed = { ...shown, target: 'issue' as const };
      await setGitlabConfig(typed, shown).catch(() => undefined);
      readable = true;
      const next = await setGitlabConfig(typed, shown);
      expect(file['gitlab-config']).toMatchObject({ ...FILE['gitlab-config'], target: 'issue' });
      expect(next).toEqual(file['gitlab-config']);
    });

    it('changes only one of several choices kept together, also two at once', async () => {
      setRecordingPrefs({ keepAwake: true });
      await settle();
      expect(recordingPrefs().keepAwake).toBe(false);
      readable = true;
      setRecordingPrefs({ keepAwake: true });
      setRecordingPrefs({ audioWarnings: false });
      await settle();
      const now = { consentReminder: false, keepAwake: true, audioWarnings: false };
      expect(JSON.parse(String(file['recording-prefs']))).toMatchObject(now);
      expect(recordingPrefs()).toMatchObject(now);
      expect(saveRefusal()).toBeNull();
    });
  });
}

it('moves no old browser value while the file cannot be read, nor over what it holds', async () => {
  local.set('recording-prefs', JSON.stringify({ consentReminder: true }));
  local.set('only-here', 'moved');
  rows['gitlab-config'] = { key: 'gitlab-config', value: { url: 'https://old.example', token: 'old' } };
  await loadNativeSettings();
  expect(getPref('recording-prefs')).toContain('true'); // shown, not moved
  expect(await getGitlabConfig()).toMatchObject({ token: 'old' });
  readable = true;
  expect(getPref('recording-prefs')).toContain('true');
  expect(await getGitlabConfig()).toMatchObject({ token: 'old' });
  await settle();
  expect(sets()).toEqual([]);

  await setPref('theme', 'x'); // reads again first
  expect(recordingPrefs().consentReminder).toBe(false);
  expect(await getGitlabConfig()).toMatchObject({ token: 'saved-token' });
  expect(getPref('only-here')).toBe('moved');
  await settle();
  expect(sets()).toEqual(['theme', 'only-here']);
});

it('builds on an old browser value when the file has none', async () => {
  delete file['calendar-config'];
  rows['calendar-config'] = { key: 'calendar-config', value: FILE['calendar-config'] };
  readable = true;
  await loadNativeSettings();
  await setCalendarConfig(account('caldav'));
  expect(Object.values(savedCalendars().configs).map((c) => c.password)).toEqual(['secret-caldav', 'secret-graph', 'secret-ews', '']);
});

it('imports nothing of the old app while the file cannot be read', async () => {
  expect(await importIntoCore(1_000, () => undefined)).toMatchObject({ error: REFUSED });
  expect(sent.map((c) => c.method)).toEqual(['settings.get']);
  readable = true;
  await importIntoCore(1_000, () => undefined);
  expect(sent.map((c) => c.method)).toContain('migrate.importFiles');
});

it('a refused save makes the next one read again first, also what the app saves by itself', async () => {
  readable = true;
  await loadNativeSettings();
  readable = false;
  expect(await setPref('theme', 'x')).toBe(false);
  expect(nativeSettingsTrusted()).toBe(false);
  file['network-log'] = JSON.stringify([{ at: Date.now(), host: 'a', why: 'By the core', sent: '' }]);
  await refreshNetworkLog(); // unreadable: keeps what is shown
  expect(recordingPrefs().consentReminder).toBe(false);
  readable = true;
  logNetwork('b.example', 'By the app', '');
  await vi.waitFor(() => expect(JSON.parse(String(file['network-log']))).toHaveLength(2));
});

it('a save that takes very long holds up the next ones only for a while, and is not lost when they read', async () => {
  vi.useFakeTimers();
  readable = true;
  await loadNativeSettings();
  let accept = (): void => undefined;
  before = (method) => (method === 'settings.set' ? new Promise((done) => (accept = done)) : undefined);
  const slow = setPref('slow', 'saved');
  const next = setPref('theme', 'y');
  await vi.advanceTimersByTimeAsync(100);
  before = async (method) => { if (method === 'settings.get') { accept(); await settle(); } };
  await vi.advanceTimersByTimeAsync(5_000);
  vi.useRealTimers();
  expect([await slow, await next, getPref('slow'), getPref('theme')]).toEqual([true, true, 'saved', 'y']);
});

it('a GitLab login never goes to another server than it was typed or saved for', async () => {
  readable = true;
  await loadNativeSettings();
  const shown = DEFAULT_GITLAB_CONFIG; // the file could not be read when the form was opened
  await setGitlabConfig({ ...shown, url: 'https://other.example' }, shown);
  expect(await getGitlabConfig()).toMatchObject({ url: 'https://other.example', token: '', labels: 'mine' });
  file = structuredClone(FILE);
  resetNativeSettingsCache();
  await setGitlabConfig({ ...shown, token: 'typed' }, shown);
  expect(await getGitlabConfig()).toMatchObject({ url: 'https://gitlab.com', token: 'typed' });
  await db.kvSet('gitlab-config', FILE['gitlab-config']);
  await setGitlabConfig({ ...shown, url: 'https://git.example' }, shown);
  expect(await getGitlabConfig()).toMatchObject({ url: 'https://git.example', token: 'saved-token' });
});
