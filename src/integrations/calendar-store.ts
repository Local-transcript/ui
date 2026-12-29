import { db } from '../storage/database';
import {
  DEFAULT_CALENDAR_CONFIG,
  type CalendarConfig,
  type CalendarProvider,
} from './calendar';
import { withEdits } from './edits';

const KEY = 'calendar-config';

/** One saved config per provider + which one the calendar view shows. */
export interface CalendarStoreShape {
  activeProvider: CalendarProvider;
  configs: Record<CalendarProvider, CalendarConfig>;
}

const PROVIDERS: readonly CalendarProvider[] = ['caldav', 'graph', 'ews', 'google'];

function configFor(provider: CalendarProvider): CalendarConfig {
  return {
    ...DEFAULT_CALENDAR_CONFIG,
    provider,
    ...(provider === 'google' ? { calendarId: 'primary' } : {}),
  };
}

export function defaultCalendarStore(): CalendarStoreShape {
  return {
    activeProvider: 'caldav',
    configs: {
      caldav: configFor('caldav'),
      graph: configFor('graph'),
      ews: configFor('ews'),
      google: configFor('google'),
    },
  };
}

function isProvider(p: unknown): p is CalendarProvider {
  return p === 'caldav' || p === 'graph' || p === 'ews' || p === 'google';
}

/** Load the store, migrating the legacy single-config shape. */
export async function getCalendarStore(): Promise<CalendarStoreShape> {
  return storeFrom(await db.kvGet<unknown>(KEY));
}

function storeFrom(stored: unknown): CalendarStoreShape {
  if (!stored) return defaultCalendarStore();
  let raw: unknown = stored;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return defaultCalendarStore();
    }
  }
  if (!raw) return defaultCalendarStore();
  try {
    const parsed = raw as Partial<CalendarStoreShape> & Partial<CalendarConfig>;
    if (parsed.configs && typeof parsed.configs === 'object') {
      const base = defaultCalendarStore();
      for (const p of PROVIDERS) {
        const c = (parsed.configs as Record<string, unknown>)[p];
        if (c && typeof c === 'object') base.configs[p] = { ...configFor(p), ...(c as Partial<CalendarConfig>), provider: p };
      }
      base.activeProvider = isProvider(parsed.activeProvider) ? parsed.activeProvider : 'caldav';
      return base;
    }
    // Legacy: the whole value was one CalendarConfig.
    if (isProvider((parsed as Partial<CalendarConfig>).provider)) {
      const legacy = parsed as unknown as CalendarConfig;
      const base = defaultCalendarStore();
      base.configs[legacy.provider] = { ...configFor(legacy.provider), ...legacy };
      base.activeProvider = legacy.provider;
      return base;
    }
  } catch {
    /* fall through */
  }
  return defaultCalendarStore();
}

/** Active provider's config (what the view and create/test use). */
export async function getCalendarConfig(): Promise<CalendarConfig> {
  const store = await getCalendarStore();
  return store.configs[store.activeProvider];
}

/** Change the saved store: always the one saved now, so that no other account is lost. */
async function changeStore(change: (store: CalendarStoreShape) => void): Promise<CalendarStoreShape> {
  let store = defaultCalendarStore();
  await db.kvUpdate<unknown>(KEY, (saved) => {
    store = storeFrom(saved);
    change(store);
    return JSON.stringify(store);
  });
  return store;
}

/** The calendar form as it is after `saved` was read: what was typed since `shown` stays. */
export function calendarWithEdits(shown: CalendarConfig, typed: CalendarConfig, saved: CalendarConfig): CalendarConfig {
  // Each provider has a config of its own: what was typed for one is never mixed into another.
  if (typed.provider !== saved.provider) return JSON.stringify(typed) === JSON.stringify(shown) ? saved : typed;
  return withEdits(shown, typed, saved, {
    kind: 'provider', address: 'serverUrl', login: ['username', 'password', 'token'], with: ['protocol', 'port', 'calendarUrl', 'useNtlm', 'calendarId'],
  });
}

/** Persist one provider's config (does not switch the active provider). */
export async function saveProviderConfig(config: CalendarConfig): Promise<CalendarStoreShape> {
  return changeStore((store) => {
    store.configs[config.provider] = { ...config };
  });
}

/** Switch which provider the calendar view shows. */
export async function setActiveCalendarProvider(provider: CalendarProvider): Promise<CalendarStoreShape> {
  return changeStore((store) => {
    store.activeProvider = provider;
  });
}

/** Save one config and make it active. `shown`: what the form started from; only what differs is saved. */
export async function setCalendarConfig(config: CalendarConfig, shown?: CalendarConfig): Promise<CalendarConfig> {
  const { configs } = await changeStore((store) => {
    const saved = store.configs[config.provider];
    store.configs[config.provider] = shown ? calendarWithEdits(shown, config, saved) : { ...config };
    store.activeProvider = config.provider;
  });
  return configs[config.provider];
}
