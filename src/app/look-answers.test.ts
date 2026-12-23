/** Answers of the core that come late, or without the stored look, and a second window. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lookCore } from '../../e2e/look-screens';
import { AgentChat } from './agent-chat';
import { applyFirstLook, applyLook, activeLook, danger, drawAnswer, loadAndApplyLook, lookApi, NIGHT_LOOK, readLookAgain, STANDARD_LOOK, withChanges, type Look } from './look';
import { DEFAULT_APPEARANCE, readablePair } from './theme';

let core: ReturnType<typeof lookCore>;
const kept = new Map<string, string>();
const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
/** While `hold` is on, an answer to `held` waits here. */
let waiting: Array<() => void> = [];
let hold = '';
let fail = false;
const release = (): void => { hold = ''; waiting.splice(0).forEach((go) => go()); };

beforeEach(() => {
  vi.useFakeTimers();
  core = lookCore();
  kept.clear();
  [waiting, hold, fail] = [[], '', false];
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
  vi.stubGlobal('document', { documentElement: { style: { setProperty: () => undefined, removeProperty: () => undefined }, classList: { toggle: () => undefined } } });
  vi.stubGlobal('window', { dispatchEvent: () => true, __TAURI_INTERNALS__: { invoke: async (_: string, { method, params }: { method: string; params: Record<string, unknown> }) => {
    if (fail && method === 'look.get') throw 'The connection to the core is closed.';
    const answer = await core.call(method, params);
    if (method === hold) await new Promise<void>((go) => waiting.push(go));
    return answer;
  } } });
});
afterEach(async () => {
  fail = false;
  release();
  await pass(600_000);
  applyLook(STANDARD_LOOK, true);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const put = (look: Look, more: object = {}): void => { core.lookState = { ...core.lookState!, look: { ...look }, ...more }; };
const start = async (look: Look): Promise<void> => {
  kept.set('look-copy', JSON.stringify(look));
  applyFirstLook();
  await loadAndApplyLook(DEFAULT_APPEARANCE, true);
};

it('a late answer to a retry never puts the older look back', async () => {
  put(STANDARD_LOOK);
  fail = true;
  await start(STANDARD_LOOK);
  [fail, hold] = [false, 'look.get'];
  await pass(1_000);
  expect(waiting).toHaveLength(1);
  hold = '';
  put(NIGHT_LOOK, { rev: 0 }); // the number starts again after a damaged file
  applyLook((await lookApi.get()).look);
  release();
  await pass(20_000);
  expect(activeLook()).toEqual(NIGHT_LOOK);
  expect(kept.get('look-copy')).toBe(JSON.stringify(NIGHT_LOOK));
});

it('the later of two answers decides, also when one is of a change', async () => {
  put(STANDARD_LOOK);
  await start(STANDARD_LOOK);
  hold = 'look.use';
  const chosen = drawAnswer(() => lookApi.use('night'));
  await pass(0);
  const blue = withChanges(NIGHT_LOOK, { corners: 3 });
  put(blue); // the chat changed it since
  await drawAnswer();
  release();
  await chosen;
  expect(activeLook()).toEqual(blue);
});

it('an unread look keeps the look on screen and its copy, and is asked for again', async () => {
  put(STANDARD_LOOK, { unread: true });
  await start(NIGHT_LOOK);
  await pass(3_500);
  expect(activeLook()).toEqual(NIGHT_LOOK);
  expect(kept.get('look-copy')).toBe(JSON.stringify(NIGHT_LOOK));
  const now = withChanges(NIGHT_LOOK, { corners: 3 });
  put(now, { unread: undefined });
  await pass(5_000);
  expect(activeLook()).toEqual(now);
});

it('without a copy an unread look draws the standard one until it can be read', async () => {
  applyLook(STANDARD_LOOK, true);
  put(STANDARD_LOOK, { unread: true });
  await loadAndApplyLook(DEFAULT_APPEARANCE, true);
  expect(activeLook()).toBeNull();
  put(NIGHT_LOOK, { unread: undefined });
  readLookAgain(DEFAULT_APPEARANCE); // one row of tries, however often it is asked for
  await pass(1_000);
  expect(activeLook()).toEqual(NIGHT_LOOK);
});

const second = async (): Promise<AgentChat> => {
  Object.assign(core, { lookSwitch: null, connected: true });
  const chat = new AgentChat(undefined, () => true);
  chat.open();
  await pass(0);
  expect(chat.get().status!.switches!.look).toBeNull();
  core.lookSwitch = false; // in the first window
  return chat;
};
it('a second window follows an off made in the first', async () => {
  const chat = await second();
  await chat.stateChanged();
  expect(chat.get().status!.switches!.look).toBe(false);
});
it('Allow in a second window does not undo an off made in the first', async () => {
  const chat = await second();
  await chat.allowLookChanges();
  expect([core.lookSwitch, chat.get().status!.switches!.look]).toEqual([false, false]);
  expect(core.count('agent.setSwitch')).toBe(0);
});
it('No stores off', async () => {
  const chat = await second();
  core.lookSwitch = null;
  await chat.refuseLookChanges();
  expect([core.lookSwitch, chat.get().status!.switches!.look]).toEqual([false, false]);
});
it('a report of our own Connect or switch does not disturb it', async () => {
  Object.assign(core, { lookSwitch: null, connected: false });
  const chat = new AgentChat(undefined, () => true);
  chat.open();
  await pass(0);
  const seen = new Set<unknown>();
  chat.subscribe(() => { const { status } = chat.get(); if (status?.connected) seen.add(status.switches!.look); });
  core.delay.set('agent.setSwitch', 300);
  const done = chat.connect('claude-code');
  await pass(50);
  void chat.stateChanged();
  await pass(2_000);
  await done;
  expect([...seen]).toEqual([true]);
});
it('a report before the chat was ever used asks nothing', async () => {
  const chat = new AgentChat(undefined, () => true);
  await chat.stateChanged();
  expect(core.calls).toEqual([]);
});

it('errors and Delete have a readable red in Night, and the usual one in every look with red links', () => {
  const c = NIGHT_LOOK.colors;
  const red = danger(NIGHT_LOOK);
  expect(red).not.toBe(c.link);
  expect(parseInt(red.slice(1, 3), 16)).toBeGreaterThan(parseInt(red.slice(5), 16) + 60);
  for (const on of [c.page, c.surface, c.panel, c.wash]) expect(readablePair(red, on)).toBe(true);
  expect(danger(STANDARD_LOOK)).toBe(STANDARD_LOOK.colors.link);
  // No red can be read on it: the link colour, which was checked.
  const grey = withChanges(NIGHT_LOOK, { colors: { surface: '#7a7a7a', link: '#000000' } });
  expect(danger(grey)).toBe('#000000');
});
