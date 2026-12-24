import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeCore, OTHER_ACCOUNT, REFUSALS, type Refusal } from '../../e2e/fake-core';
import { AgentChat, POLL_MS, UNCLEAR, UNCLEAR_NEW } from './agent-chat';
import { setCoreMode } from '../platform/core';

let core: FakeCore;
let chat: AgentChat;

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const texts = () => chat.get().chat?.messages.map((m) => m.text);

async function sendText(text: string): Promise<void> {
  chat.setDraft(text);
  await chat.send();
}

beforeEach(() => {
  vi.useFakeTimers();
  core = new FakeCore();
  // The real call module, on the shell's bridge.
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {
      invoke: (cmd: string, a: { method: string; params: Record<string, unknown> }) => {
        expect(cmd).toBe('core_call');
        return core.call(a.method, a.params);
      },
    },
  });
  setCoreMode(true);
  chat = new AgentChat();
});
afterEach(() => {
  setCoreMode(false);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('before a chat', () => {
  it('calls nothing until the panel is opened, and only asks for the status then', async () => {
    await tick(5_000);
    expect(core.calls).toEqual([]);
    chat.open();
    expect(chat.get().phase).toBe('loading');
    await tick(5_000);
    expect(core.calls.map((c) => c.method)).toEqual(['agent.status']);
    expect(chat.get()).toMatchObject({ phase: 'ready', status: { connected: null } });
  });

  it('says so without a core, and calls nothing', async () => {
    setCoreMode(false);
    chat.open();
    await tick(1_000);
    expect(chat.get().phase).toBe('no-core');
    expect(core.calls).toEqual([]);
  });

  it('"Check again" finds an agent that was installed meanwhile', async () => {
    core.agent = 'not-found';
    chat.open();
    await tick();
    expect(chat.get().status!.agents[0]).toMatchObject({ usable: false, problem: 'not-found' });
    core.agent = 'ok';
    await chat.refresh();
    expect(chat.get().status!.agents[0]!.usable).toBe(true);
  });

  it('shows the reason when connecting or the status fails', async () => {
    core.failNext.set('agent.status', 'The connection to the core is closed.');
    chat.open();
    await tick();
    expect(chat.get()).toMatchObject({ phase: 'error', error: 'The connection to the core is closed.' });
    await chat.refresh();
    core.failNext.set('agent.connect', 'No.');
    await chat.connect('claude-code');
    expect(chat.get()).toMatchObject({ phase: 'ready', connecting: false, error: 'No.' });
  });

  it('connects, and opens the newest chat', async () => {
    core.addChat('Older', 'a', 'b');
    core.addChat('Newer', 'c', 'd');
    chat.open();
    await tick();
    await chat.connect('claude-code');
    expect(chat.get().chats.map((c) => c.title)).toEqual(['Newer', 'Older']);
    expect(texts()).toEqual(['c', 'd']);
  });

  it('allows look changes with the Connect whose notice spoke of them', async () => {
    Object.assign(core, { lookState: { look: {}, rev: 1 }, lookSwitch: null });
    chat.open();
    await tick();
    expect(core.count('agent.setSwitch')).toBe(0);
    await chat.connect('claude-code');
    expect(core.calls.map((c) => c.method).filter((m) => /connect|setSwitch/.test(m))).toEqual(['agent.connect', 'agent.setSwitch']);
    expect(chat.get()).toMatchObject({ phase: 'ready', error: null, status: { connected: 'claude-code', switches: { look: true } } });
  });

  it('chat works, and the question stays, when that switch cannot be set', async () => {
    Object.assign(core, { lookState: { look: {}, rev: 1 }, lookSwitch: null });
    core.failNext.set('agent.setSwitch', 'No.');
    chat.open();
    await tick();
    await chat.connect('claude-code');
    expect(chat.get()).toMatchObject({ phase: 'ready', connecting: false, error: null, status: { connected: 'claude-code', switches: { look: null } } });
    await chat.allowLookChanges();
    expect(chat.get()).toMatchObject({ error: null, status: { switches: { look: true } } });
  });

  it('a deliberate off stays off with a new Connect, also when it was switched off after the notice was shown', async () => {
    Object.assign(core, { lookState: { look: {}, rev: 1 }, lookSwitch: false });
    chat.open();
    await tick();
    await chat.connect('claude-code');
    await chat.allowLookChanges();
    await chat.disconnect();
    core.lookSwitch = null;
    await chat.refresh();
    core.lookSwitch = false;
    await chat.connect('claude-code');
    expect([core.count('agent.setSwitch'), core.lookSwitch, chat.get().status!.switches!.look]).toEqual([0, false, false]);
  });

  it('switches look changes on and off without a connection, and during a reply', async () => {
    Object.assign(core, { lookState: { look: {}, rev: 1 }, lookSwitch: null });
    await chat.check();
    for (const on of [true, false]) {
      expect(await chat.setLookChanges(on)).toBeNull();
      expect([core.lookSwitch, chat.get().status!.switches!.look, chat.get().switching]).toEqual([on, on, false]);
    }
    chat.open();
    await tick();
    await chat.connect('claude-code');
    await sendText('hello');
    expect(chat.get().running).not.toBeNull();
    for (const on of [true, false]) {
      await chat.setLookChanges(on);
      expect([core.lookSwitch, chat.get().status!.switches!.look]).toEqual([on, on]);
    }
    core.end();
    await tick(1_000);
    expect(chat.get()).toMatchObject({ running: null, error: null });
    expect(texts()).toHaveLength(2);
  });

  it('a failed switch shows what the core has now', async () => {
    Object.assign(core, { lookState: { look: {}, rev: 1 }, lookSwitch: true });
    await chat.check();
    core.failNext.set('agent.setSwitch', 'No.');
    expect(await chat.setLookChanges(false)).toEqual({ message: 'No.', known: true });
    expect(chat.get().status!.switches!.look).toBe(true);
    // Done, but the answer was lost.
    const call = core.call.bind(core);
    core.call = async (m, p) => { const r = await call(m, p); if (m === 'agent.setSwitch') throw 'The core closed the connection.'; return r; };
    expect(await chat.setLookChanges(false)).toBeNull();
    expect(chat.get().status!.switches!.look).toBe(false);
    // Neither the switch nor the question is answered: not known.
    core.failNext.set('agent.setSwitch', 'Gone.').set('agent.status', 'Gone.');
    expect(await chat.setLookChanges(true)).toEqual({ message: 'Gone.', known: false });
  });

  it('Connect waits for the switch: its older answer does not undo it', async () => {
    Object.assign(core, { lookState: { look: {}, rev: 1 }, lookSwitch: true });
    chat.open();
    await tick();
    await Promise.all([chat.setLookChanges(false), chat.connect('claude-code')]);
    expect(core.calls.map((c) => c.method).filter((m) => /connect|setSwitch/.test(m))).toEqual(['agent.setSwitch', 'agent.connect']);
    expect(chat.get().status).toMatchObject({ connected: 'claude-code', switches: { look: false } });
  });

  it('allows nothing when the notice did not speak of it, or Connect failed', async () => {
    chat.open();
    await tick();
    Object.assign(core, { lookState: { look: {}, rev: 1 }, lookSwitch: null }); // a newer core since
    await chat.connect('claude-code');
    expect(chat.get().status).toMatchObject({ connected: 'claude-code', switches: { look: null } });
    await chat.disconnect();
    core.failNext.set('agent.connect', 'No.');
    await chat.connect('claude-code');
    expect(core.count('agent.setSwitch')).toBe(0);
  });
});

describe('a reply', () => {
  beforeEach(async () => {
    core.connected = true;
    chat.open();
    await tick();
  });

  it('grows while it is written; asking stops when it ends', async () => {
    await sendText('  Hello  ');
    expect(chat.get().draft).toBe('');
    expect(texts()).toEqual(['Hello', '']);
    core.write('Hi ');
    await tick(POLL_MS);
    expect(texts()).toEqual(['Hello', 'Hi ']);
    core.write('there');
    core.end();
    await tick(POLL_MS);
    expect(chat.get().running).toBeNull();
    expect(texts()).toEqual(['Hello', 'Hi there']);
    const calls = core.calls.length;
    await tick(10_000);
    expect(core.calls.length).toBe(calls);
  });

  it('asking stops when the panel is closed, and goes on when it is opened again', async () => {
    await sendText('Hello');
    await tick(POLL_MS * 2);
    chat.close();
    await tick(POLL_MS);
    const calls = core.calls.length;
    await tick(10_000);
    expect(core.calls.length).toBe(calls);
    core.write('Done meanwhile');
    core.end();
    chat.setDraft('half a mess');
    chat.open();
    await tick();
    expect(texts()).toEqual(['Hello', 'Done meanwhile']);
    expect(chat.get().draft).toBe('half a mess');
  });

  it('a slow core is never asked twice at the same time', async () => {
    core.delay.set('agent.chat', 2_000);
    await sendText('Hello');
    const before = core.count('agent.chat');
    await tick(1_900);
    expect(core.count('agent.chat') - before).toBe(1);
  });

  it('closing while an answer is on its way does not start the asking again', async () => {
    core.delay.set('agent.chat', 500);
    await sendText('Hello');
    await tick(POLL_MS + 10);
    chat.close();
    const calls = core.calls.length;
    await tick(10_000);
    expect(core.calls.length).toBe(calls);
  });

  it('Stop keeps the text that was there', async () => {
    await sendText('Hello');
    core.write('Half of');
    await chat.stop();
    expect(chat.get()).toMatchObject({ running: null, stopping: false });
    expect(chat.get().chat!.messages[1]).toMatchObject({ text: 'Half of', state: 'stopped' });
  });

  it('a second message waits: one reply at a time', async () => {
    await sendText('Hello');
    await sendText('And this?');
    expect(core.count('agent.send')).toBe(1);
    expect(chat.get().draft).toBe('And this?');
  });

  it('a refused message stays in the field, with the reason and the reply that is running', async () => {
    // Started by another window of the app.
    await core.call('agent.send', { text: 'From elsewhere' });
    await sendText('Hello');
    expect(chat.get()).toMatchObject({
      draft: 'Hello', sending: false, running: core.running()!.id,
      error: 'The agent is busy with another reply. Wait for it to finish, or stop it.',
    });
    core.end();
    await tick(POLL_MS);
    expect(chat.get()).toMatchObject({ running: null, error: null, draft: 'Hello' });
  });

  it('writing on while a message is being sent loses nothing', async () => {
    core.delay.set('agent.send', 100);
    chat.setDraft('First');
    const sent = chat.send();
    void chat.send(); // a double Enter
    chat.setDraft('Second');
    await tick(100);
    await sent;
    expect(core.count('agent.send')).toBe(1);
    expect(chat.get().draft).toBe('Second');
  });

  it('a lost question while a reply is written is asked again', async () => {
    await sendText('Hello');
    core.loseNext.add('agent.chat');
    core.write('Hi');
    core.end();
    await tick(6_000);
    expect(texts()).toEqual(['Hello', 'Hi']);
    expect(chat.get()).toMatchObject({ running: null, error: null });
  });

  it.each(['no answer', 'The core closed the connection.'])('a send that ends unclear is not repeated: %s', async (how) => {
    core.addChat('Old', 'Hello', 'b'); // the same words, from before
    await chat.refresh();
    await chat.openChat(core.chats[0]!.id);
    if (how === 'no answer') core.loseNext.add('agent.send');
    else core.failNext.set('agent.send', how);
    void sendText('Hello');
    await tick(30_000);
    expect(core.count('agent.send')).toBe(1);
    expect(chat.get()).toMatchObject({ sending: false, draft: 'Hello', error: UNCLEAR });
    expect(texts()).toEqual(['Hello', 'b']);
  });

  it.each([false, true])('a send that was done without an answer is shown, in a new chat: %s', async (isNew) => {
    const old = core.addChat('Old', 'a', 'b');
    await chat.refresh();
    if (isNew) chat.newChat();
    else await chat.openChat(old.id);
    const call = core.call.bind(core);
    core.call = async (m, p) => {
      const answer = await call(m, p);
      if (m === 'agent.send') throw 'The core closed the connection.';
      return answer;
    };
    await sendText('Hello');
    expect(core.count('agent.send')).toBe(1);
    expect(texts()).toEqual(isNew ? ['Hello', ''] : ['a', 'b', 'Hello', '']);
    expect(chat.get()).toMatchObject({ sending: false, draft: '', error: null, running: core.running()!.id });
    core.write('Hi');
    core.end();
    await tick(POLL_MS);
    expect(texts()!.at(-1)).toBe('Hi');
  });

  it('gives up after some failed questions, and goes on after "Check again"', async () => {
    await sendText('Hello');
    core.delay.clear();
    const call = core.call.bind(core);
    core.call = (m, p) => (m === 'agent.chat' ? Promise.reject('The core closed the connection.') : call(m, p));
    await tick(POLL_MS * 5);
    expect(chat.get().error).toBe('The core closed the connection.');
    core.call = call;
    const calls = core.calls.length;
    await tick(5_000);
    expect(core.calls.length).toBe(calls);
    core.write('Back');
    await chat.refresh();
    expect(chat.get().error).toBeNull();
    expect(texts()).toEqual(['Hello', 'Back']);
    core.end();
    await tick(POLL_MS);
    expect(chat.get().running).toBeNull();
  });
});

describe('several chats', () => {
  beforeEach(async () => {
    core.connected = true;
    core.addChat('Older', 'a', 'b');
    core.addChat('Newer', 'c', 'd');
    chat.open();
    await tick();
  });

  it('reading another chat while a reply is written keeps both right', async () => {
    const [newer, older] = core.chats;
    await sendText('Go');
    await chat.openChat(older!.id);
    core.write('text');
    await tick(POLL_MS);
    expect(texts()).toEqual(['a', 'b']);
    expect(chat.get().running).toBe(newer!.id);
    core.end();
    await tick(POLL_MS);
    expect(chat.get()).toMatchObject({ running: null, chatId: older!.id });
    await chat.openChat(newer!.id);
    expect(texts()).toEqual(['c', 'd', 'Go', 'text']);
  });

  it('a slow answer for a chat that was left does not replace the new one', async () => {
    const [newer, older] = core.chats;
    core.delay.set('agent.chat', 500);
    const slow = chat.openChat(newer!.id);
    core.delay.clear();
    await chat.openChat(older!.id);
    await tick(500);
    await slow;
    expect(texts()).toEqual(['a', 'b']);
  });

  it('an error about a chat that was left is not shown in the next one', async () => {
    const [newer, older] = core.chats;
    core.delay.set('agent.chat', 500);
    core.failNext.set('agent.chat', 'Lost.');
    const slow = chat.openChat(newer!.id);
    core.delay.clear();
    await tick(500);
    void slow;
    expect(chat.get().error).toBe('Lost.');
    core.delay.set('agent.chat', 500);
    const left = chat.openChat(newer!.id);
    core.delay.clear();
    await chat.openChat(older!.id);
    core.failNext.set('agent.chat', 'Lost.');
    await tick(500);
    await left;
    expect(chat.get()).toMatchObject({ chatId: older!.id, error: null });
    expect(texts()).toEqual(['a', 'b']);
  });

  it('a new chat stays new after closing and opening the panel', async () => {
    chat.newChat();
    chat.close();
    chat.open();
    await tick();
    expect(chat.get().chatId).toBeNull();
  });

  it('deletes the chat on screen with its running reply, and passes on the note', async () => {
    core.deleteNote = 'Claude Code keeps its own copy.';
    await sendText('Go');
    const id = chat.get().chatId!;
    core.delay.set('agent.chat', 100);
    await tick(POLL_MS); // an answer about it is still on its way
    await chat.remove(id);
    await tick(5_000);
    expect(chat.get()).toMatchObject({ chatId: null, chat: null, running: null, note: 'Claude Code keeps its own copy.', error: null });
    expect(chat.get().chats.map((c) => c.title)).toEqual(['Older']);
  });
});

describe('a core from before chat', () => {
  beforeEach(async () => {
    core.old = true;
    chat.open();
    await tick();
    expect(chat.get().phase).toBe('old-core');
  });

  it('is asked to stop when idle, never forced, and then chat works', async () => {
    void chat.restartCore(false);
    expect(chat.get().restart).toBe('working');
    await tick(1_000);
    expect(core.calls.find((c) => c.method === 'core.shutdown')!.params).toEqual({ whenIdle: true });
    expect(chat.get()).toMatchObject({ phase: 'ready', restart: null });
  });

  it('stays when it is busy, or when the app itself records', async () => {
    await chat.restartCore(true);
    expect(chat.get().restart).toBe('busy');
    expect(core.count('core.shutdown')).toBe(0);
    core.busy = true;
    await chat.restartCore(false);
    expect(chat.get().restart).toBe('busy');
    expect(core.old).toBe(true);
  });

  it('says so when the app brings no newer one', async () => {
    core.newerCore = false;
    void chat.restartCore(false);
    await tick(20_000);
    expect(chat.get()).toMatchObject({ phase: 'old-core', restart: 'still-old' });
    const calls = core.calls.length;
    await tick(20_000);
    expect(core.calls.length).toBe(calls);
  });

  it.each(['core.shutdown', 'agent.status', 'agent.chats'])('a lost %s does not hold up the restart', async (method) => {
    core.connected = true;
    core.loseNext.add(method);
    if (method === 'core.shutdown') core.old = false; // it did stop
    void chat.restartCore(false);
    await tick(12_000);
    expect(chat.get()).toMatchObject({ phase: 'ready', restart: null, error: null });
  });

  it('a core that never answers again ends the restart, and "Check again" still works', async () => {
    core.old = false;
    core.delay.set('agent.status', 7_000); // each answer comes too late for its question
    void chat.restartCore(false);
    await tick(25_000);
    expect(chat.get()).toMatchObject({ phase: 'error', restart: null, error: 'The background part of the app did not answer. Try again.' });
    await tick(20_000); // the late answers change nothing
    expect(chat.get().phase).toBe('error');
    void chat.refresh();
    await tick(7_000);
    expect(chat.get()).toMatchObject({ phase: 'ready', error: null });
  });

  it('a connection that closes during the restart is part of it', async () => {
    core.failNext.set('core.shutdown', 'The core closed the connection.');
    core.newerCore = true;
    void chat.restartCore(false);
    core.old = false;
    await tick(1_000);
    expect(chat.get().phase).toBe('ready');
  });
});

describe('an unclear send, and another chat is opened meanwhile', () => {
  let a: string;
  let b: string;
  beforeEach(async () => {
    core.connected = true;
    a = core.addChat('A', 'question', 'answer').id;
    b = core.addChat('B', 'Hello', 'old answer').id;
    chat.open();
    await tick();
  });
  /** The send ends without an answer; `done`: the core has the message. */
  function lose(done: boolean): void {
    const call = core.call.bind(core);
    core.call = async (m, p) => {
      if (m !== 'agent.send') return call(m, p);
      if (done) await call(m, p);
      else core.calls.push({ method: m, params: p ?? {}, at: 0 });
      return new Promise(() => undefined);
    };
  }
  async function sendThenOpenB(from: string | null): Promise<void> {
    if (from) await chat.openChat(from);
    else chat.newChat();
    chat.setDraft('Hello');
    void chat.send();
    await tick(3_000);
    void chat.openChat(b);
    await tick(40_000);
    expect(core.count('agent.send')).toBe(1);
    expect(chat.get()).toMatchObject({ sending: false, chatId: b });
    expect(texts()).toEqual(['Hello', 'old answer']);
  }

  it.each(['A', 'new'])('the same old words there do not count as sent, from: %s', async (from) => {
    lose(false);
    await sendThenOpenB(from === 'A' ? a : null);
    expect(chat.get().draft).toBe('Hello');
    expect(chat.get().error).toBe(from === 'A'
      ? 'It is unclear whether your message to the chat "A" was sent. Look at that chat before you send it again.'
      : UNCLEAR_NEW);
  });

  it.each(['A', 'new'])('a message that did arrive is found where it was sent to, from: %s', async (from) => {
    lose(true);
    await sendThenOpenB(from === 'A' ? a : null);
    expect(chat.get()).toMatchObject({ draft: '', error: null, running: core.running()!.id });
  });

  it('for a new chat, an older one the app did not know yet does not count', async () => {
    chat.newChat();
    core.addChat('From the terminal', 'Hello', 'x');
    await tick(1_000);
    lose(false);
    chat.setDraft('Hello');
    void chat.send();
    await tick(40_000);
    expect(chat.get()).toMatchObject({ draft: 'Hello', error: UNCLEAR, chatId: null });
  });

  it('a chat deleted meanwhile is still named', async () => {
    lose(false);
    await chat.openChat(a);
    chat.setDraft('Hello');
    void chat.send();
    await tick(1_000);
    await chat.remove(a);
    await tick(40_000);
    expect(chat.get().draft).toBe('Hello');
    expect(chat.get().error).toContain('to the chat "A"');
  });
});

describe.each(Object.keys(REFUSALS) as Refusal[])('refused: %s', (kind) => {
  const { problem } = REFUSALS[kind];

  it('before connecting: no error beside it, chats can be read and deleted, "Check again" ends it', async () => {
    core.agent = kind;
    core.addChat('Old', 'a', 'b');
    chat.open();
    await tick();
    expect(chat.get()).toMatchObject({ error: null, status: { connected: null, agents: [{ usable: false, problem }] } });
    expect(texts()).toEqual(['a', 'b']);
    await chat.remove(core.chats[0]!.id);
    expect(core.chats).toEqual([]);
    core.agent = 'ok';
    await chat.refresh();
    await chat.connect('claude-code');
    expect(chat.get()).toMatchObject({ error: null, status: { connected: 'claude-code' } });
  });

  it('found only on Connect: shown once, from the status', async () => {
    chat.open();
    await tick();
    core.agent = kind;
    await chat.connect('claude-code');
    expect(chat.get()).toMatchObject({ connecting: false, error: null, status: { connected: null, agents: [{ problem }] } });
  });

  it('while connected: nothing is sent, the text stays, the chats still work', async () => {
    core.connected = true;
    core.addChat('Older', 'a', 'b');
    core.addChat('Newer', 'c', 'd');
    chat.open();
    await tick();
    core.agent = kind;
    await sendText('Hello');
    expect(chat.get()).toMatchObject({
      draft: 'Hello', sending: false, running: null, error: null, status: { connected: 'claude-code', agents: [{ usable: false, problem }] },
    });
    expect(texts()).toEqual(['c', 'd']);
    expect(core.calls.slice(-4).map((c) => c.method)).toContain('agent.status');
    await chat.openChat(core.chats[1]!.id);
    expect(texts()).toEqual(['a', 'b']);
    await chat.remove(core.chats[1]!.id);
    expect(chat.get().chats.map((c) => c.title)).toEqual(['Newer']);
    core.agent = 'ok';
    await chat.refresh();
    await chat.send();
    expect(core.running()!.messages[0]!.text).toBe('Hello');
  });
});

it('a chat of another Claude account: an ordinary error, nothing is sent, and a new chat works', async () => {
  core.connected = true;
  const old = core.addChat('Old', 'a', 'b');
  core.otherAccount.add(old.id);
  chat.open();
  await tick();
  await sendText('Hello');
  expect(chat.get()).toMatchObject({ draft: 'Hello', error: OTHER_ACCOUNT, sending: false, running: null, lost: false, status: { agents: [{ usable: true }] } });
  expect(texts()).toEqual(['a', 'b']);
  expect(core.count('agent.send')).toBe(1);
  chat.newChat();
  expect(chat.get()).toMatchObject({ draft: 'Hello', error: null });
  await chat.send();
  expect(chat.get()).toMatchObject({ draft: '', error: null, running: core.running()!.id });
  expect(old.messages).toHaveLength(2);
});

it('the refusal is decided by the status, not by the words of the error', async () => {
  core.connected = true;
  chat.open();
  await tick();
  const { help } = REFUSALS['blocked-settings'];
  core.failNext.set('agent.send', help); // gone again when the status is asked
  await sendText('Hello');
  expect(chat.get()).toMatchObject({ draft: 'Hello', error: help, status: { agents: [{ usable: true }] } });
  core.agent = 'blocked-settings';
  core.failNext.set('agent.send', 'Other words.');
  await chat.send();
  expect(chat.get()).toMatchObject({ draft: 'Hello', error: null, status: { agents: [{ problem: 'blocked-settings' }] } });
});

describe('Disconnect', () => {
  beforeEach(async () => {
    core.connected = true;
    core.addChat('Old', 'a', 'b');
    chat.open();
    await tick();
  });

  it.each([false, true])('returns to the Connect view and keeps the chats; during a reply: %s', async (reply) => {
    if (reply) {
      await sendText('Go');
      core.write('Half');
    }
    chat.setDraft('not sent');
    await chat.disconnect();
    expect(chat.get()).toMatchObject({ disconnecting: false, running: null, error: null, draft: 'not sent', status: { connected: null } });
    expect(core.running()).toBeUndefined();
    const calls = core.calls.length;
    await tick(5_000);
    expect(core.calls.length).toBe(calls);
    await chat.connect('claude-code');
    expect(texts()).toEqual(reply ? ['a', 'b', 'Go', 'Half'] : ['a', 'b']);
    if (reply) expect(chat.get().chat!.messages.at(-1)!.state).toBe('stopped');
  });

  it('is asked once, and nothing is sent meanwhile', async () => {
    core.delay.set('agent.disconnect', 1_000);
    void chat.disconnect();
    void chat.disconnect();
    await sendText('Hello');
    await tick(1_000);
    expect(core.count('agent.disconnect')).toBe(1);
    expect(core.count('agent.send')).toBe(0);
    expect(chat.get()).toMatchObject({ draft: 'Hello', status: { connected: null } });
  });

  it('an older status check does not undo it', async () => {
    core.delay.set('agent.chats', 500);
    void chat.refresh(); // knows "connected", waits for the list
    await tick(100);
    core.delay.clear();
    await chat.disconnect();
    await tick(1_000);
    expect(chat.get()).toMatchObject({ checking: false, status: { connected: null } });
  });

  it('a lost answer: the status decides; a real failure is shown', async () => {
    core.failNext.set('agent.disconnect', 'No.');
    await chat.disconnect();
    expect(chat.get()).toMatchObject({ error: 'No.', disconnecting: false, status: { connected: 'claude-code' } });
    const call = core.call.bind(core);
    core.call = async (m, p) => {
      const answer = await call(m, p);
      if (m === 'agent.disconnect') throw 'The core closed the connection.';
      return answer;
    };
    await chat.disconnect();
    expect(chat.get()).toMatchObject({ error: null, status: { connected: null } });
  });
});

it('a core that cannot be reached during a reply: known as lost until it answers', async () => {
  core.connected = true;
  chat.open();
  await tick();
  await sendText('Go');
  expect(chat.get().lost).toBe(false);
  core.gone = true;
  await tick(POLL_MS * 6);
  expect(chat.get()).toMatchObject({ lost: true, error: 'The connection to the core is closed.' });
  await chat.refresh(); // still gone
  expect(chat.get()).toMatchObject({ lost: true, checking: false });
  // The shell could not start it again; also after Disconnect.
  for (const text of ['local-transcript-core did not start within 5 s (/run/core.sock).', 'Could not start local-transcript-core (/app/ltcd): not found']) {
    core.goneText = text;
    await chat.refresh();
    expect(chat.get()).toMatchObject({ lost: true, error: text });
    await chat.disconnect();
    expect(chat.get()).toMatchObject({ lost: true, error: text, disconnecting: false });
  }
  core.gone = false;
  await chat.refresh();
  expect(chat.get()).toMatchObject({ lost: false, error: null, running: core.running()!.id });
  // A Stop that was lost: the next answer about the reply takes the error away.
  core.failNext.set('agent.stop', 'The core closed the connection.');
  await chat.stop();
  expect(chat.get().lost).toBe(true);
  await tick(POLL_MS);
  expect(chat.get()).toMatchObject({ lost: false, error: null, running: core.running()!.id });
});
