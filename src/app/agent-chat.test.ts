import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeCore } from '../../e2e/fake-core';
import { AgentChat, POLL_MS, UNCLEAR } from './agent-chat';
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
