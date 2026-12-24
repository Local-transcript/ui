/**
 * State of the Chat panel. It lives outside React, so changing screen or
 * closing the panel loses nothing (also not a half-written message).
 *
 * - Nothing is called before the panel, or Settings, Chat, is opened for the first time.
 * - The app has no event stream: `agent.chat` is asked every 250 ms, only
 *   while the panel is open and a reply is being written.
 */
import { agentApi, errorText, isBlocked, isOldCore, isUnclear, isUnreachable, type AgentAction, type AgentApi, type AgentStatus, type Chat, type ChatSummary } from '../platform/agent';
import { isCoreApp } from '../platform/core';
import { drawAnswer, lookApi } from './look';

export const POLL_MS = 250;
/** Failed polls in a row before the panel says so. */
const POLL_TRIES = 5;
/** How long a restarted core may take to answer. */
const RESTART_MS = 15_000;
const RESTART_STEP_MS = 500;
/** For one question during a restart: the first one may get lost with the old core. */
const RESTART_TRY_MS = 5_000;
export const UNCLEAR = 'It is unclear whether your message was sent. Look at the chat before you send it again.';
export const UNCLEAR_NEW = 'It is unclear whether your message to a new chat was sent. Look at the list of chats before you send it again.';

export interface ChatState {
  open: boolean;
  phase: 'idle' | 'loading' | 'no-core' | 'old-core' | 'error' | 'ready';
  /** A status check is on its way ("Check again"). */
  checking: boolean;
  connecting: boolean;
  disconnecting: boolean;
  /** The switch for look changes is being set. */
  switching: boolean;
  /** Replacing a core that is too old: running, refused (busy), or no help. */
  restart: null | 'working' | 'busy' | 'still-old';
  status: AgentStatus | null;
  chats: ChatSummary[];
  /** The chat on screen; null = a new one. */
  chatId: string | null;
  /** Its messages; null while they load. */
  chat: Chat | null;
  /** The chat a reply is being written in (one in the whole core). */
  running: string | null;
  draft: string;
  sending: boolean;
  stopping: boolean;
  error: string | null;
  /** `error` says the core cannot be reached: a running reply is not known to go on. */
  lost: boolean;
  note: string | null;
}

const INITIAL: ChatState = {
  open: false, phase: 'idle', checking: false, connecting: false, disconnecting: false, switching: false, restart: null, status: null, chats: [],
  chatId: null, chat: null, running: null, draft: '', sending: false, stopping: false, error: null, lost: false, note: null,
};

/** What to say about look changes: nothing (the core has no looks), what the agent can do, or that they are switched off. */
export function lookNotice(status: AgentStatus | null): 'none' | 'can' | 'off' {
  if (!status?.actions?.includes('look')) return 'none';
  return status.switches?.look === false ? 'off' : 'can';
}

export class AgentChat {
  private state = INITIAL;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private failedPolls = 0;
  /** The user (or the first load) has chosen what is on screen. */
  private picked = false;
  private refreshes = 0;
  /** The connect, disconnect or switch under way; never fails. */
  private changing: Promise<unknown> = Promise.resolve();
  /** The last use of the look switch, done or not: Connect and Disconnect wait for it. */
  private switched: Promise<unknown> = Promise.resolve();
  /** Requests for a chat are numbered: a late, older answer is dropped. */
  private asked = 0;
  private answered = new Map<string, number>();
  /** Counts sends and deletes: a list asked for before one is out of date. */
  private changes = 0;

  constructor(
    private api: AgentApi = agentApi,
    private hasCore: () => boolean = isCoreApp,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get = (): ChatState => this.state;

  private set(patch: Partial<ChatState>): void {
    this.state = { ...this.state, ...('error' in patch ? { lost: false } : {}), ...patch };
    this.listeners.forEach((l) => l());
  }

  open(): void {
    if (this.state.open) return;
    this.set({ open: true, note: null });
    void this.check();
  }

  /** As `refresh`, but not during a restart: that goes on while the panel is closed, and checks by itself. */
  async check(): Promise<boolean> {
    return this.state.restart !== 'working' && this.refresh();
  }

  close(): void {
    this.set({ open: false });
    this.schedule();
  }

  setDraft(draft: string): void {
    this.set({ draft });
  }

  /** Ask for the status and, when connected, the chats. An error stays until there is an answer. False: there was none. */
  async refresh(): Promise<boolean> {
    if (!this.hasCore()) {
      this.set({ phase: 'no-core' });
      return false;
    }
    const turn = ++this.refreshes;
    this.set({ checking: true, phase: this.state.phase === 'idle' ? 'loading' : this.state.phase });
    try {
      const status = await this.api.status();
      if (turn === this.refreshes) await this.show(status);
      return true;
    } catch (err) {
      if (turn === this.refreshes) this.failed(err);
      return false;
    } finally {
      if (turn === this.refreshes) this.set({ checking: false });
    }
  }

  async connect(agent: string): Promise<void> {
    if (this.state.connecting || this.state.disconnecting) return;
    // Only a notice that spoke of look changes counts as asking for them.
    this.set({ connecting: true, error: null, note: null });
    try {
      await this.switched;
      const told = lookNotice(this.state.status) === 'can';
      await this.change(this.api.connect(agent).then((status) => (told ? this.withLook(status) : status)));
    } catch (err) {
      const known = await this.refresh();
      const connected = this.state.status?.connected === agent;
      if (!known || (!connected && !this.problem(agent))) this.failed(err);
    } finally {
      this.set({ connecting: false });
    }
  }

  /**
   * Connected after a notice about look changes: allow them. If that fails, chat works and "Allow look changes" is shown.
   * Switched off by the user (`false`): it stays off, only the switch in Settings turns it on again.
   */
  private withLook(status: AgentStatus): Promise<AgentStatus> {
    if (status.connected === null || !status.actions?.includes('look') || typeof status.switches?.look === 'boolean') return Promise.resolve(status);
    return this.api.setSwitch('look', true).catch(() => ({ ...status, switches: { ...status.switches, look: null } }));
  }

  /** Back to the Connect view. The core stops a running reply and keeps the chats. */
  async disconnect(): Promise<void> {
    if (this.state.connecting || this.state.disconnecting) return;
    this.set({ disconnecting: true, error: null, note: null });
    try {
      await this.switched;
      await this.change(this.api.disconnect());
    } catch (err) {
      const known = await this.refresh();
      if (!known || this.state.status?.connected) this.failed(err);
    } finally {
      this.set({ disconnecting: false });
    }
  }

  /** Show the status after a change. A status asked for before the answer must not undo it. */
  private async change(call: Promise<AgentStatus>): Promise<void> {
    this.refreshes++;
    this.set({ checking: false });
    this.changing = call.catch(() => undefined);
    const status = await call;
    this.refreshes++;
    this.set({ checking: false });
    await this.show(status);
  }

  /** What the core says now, after our own changes: an answer from before one is asked for again. */
  private async statusNow(): Promise<AgentStatus> {
    for (;;) {
      await this.changing;
      const before = this.refreshes;
      const status = await this.api.status();
      if (before === this.refreshes) return status;
    }
  }

  /** The core reported a connect, a disconnect or a switch: maybe of another window. */
  async stateChanged(): Promise<void> {
    if (this.state.phase !== 'ready' && this.state.phase !== 'loading') return;
    try {
      const status = await this.statusNow();
      const what = (s: AgentStatus | null): string => JSON.stringify([s?.connected, s?.switches]);
      if (this.state.restart !== 'working' && (this.state.checking || what(status) !== what(this.state.status))) await this.change(Promise.resolve(status));
    } catch { /* the next check says so */ }
  }

  /** The panel already shows why this agent cannot be used. */
  private problem(agent: string | null | undefined): boolean {
    return this.state.status?.agents.some((a) => a.id === agent && !a.usable) ?? false;
  }

  private async show(status: AgentStatus): Promise<void> {
    const turn = this.refreshes;
    const readable = status.connected !== null || status.agents.some(isBlocked);
    const chats = readable ? await this.list() : [];
    if (turn !== this.refreshes) return;
    if (!this.picked) this.set({ chatId: chats[0]?.id ?? null });
    this.picked = status.connected !== null || chats.length > 0;
    this.failedPolls = 0;
    this.set({ status, phase: 'ready', restart: null, error: null });
    this.setChats(chats);
    const { chatId } = this.state;
    if (chatId) await this.loadShown(chatId);
  }

  private async list(): Promise<ChatSummary[]> {
    for (;;) {
      const before = this.changes;
      const chats = await this.api.chats();
      if (before === this.changes) return chats;
    }
  }

  private setChats(chats: ChatSummary[]): void {
    const { chatId } = this.state;
    const gone = chatId !== null && !chats.some((c) => c.id === chatId);
    this.set({ chats, running: chats.find((c) => c.running)?.id ?? null, ...(gone ? { chatId: null, chat: null } : {}) });
    this.schedule();
  }

  private async refreshChats(): Promise<void> {
    try {
      this.setChats(await this.list());
    } catch (err) {
      this.failed(err);
    }
  }

  /** What went wrong, on the view it belongs to. */
  private failed(err: unknown): void {
    if (isOldCore(err)) this.set({ phase: 'old-core', error: null });
    else this.set({ error: errorText(err), lost: isUnreachable(err), ...(this.state.status ? {} : { phase: 'error' as const }) });
  }

  private async loadShown(id: string): Promise<void> {
    try {
      await this.load(id);
    } catch (err) {
      if (this.state.chatId === id) this.failed(err); // not in a chat opened meanwhile
    }
  }

  private async load(id: string): Promise<void> {
    const n = ++this.asked;
    const chat = await this.api.chat(id);
    if (n < (this.answered.get(id) ?? 0)) return;
    this.answered.set(id, n);
    const ended = !chat.running && this.state.running === id;
    this.set({
      ...(this.state.chatId === id ? { chat } : {}),
      ...(chat.running ? { running: id } : ended ? { running: null, error: null } : {}),
      ...(this.state.lost ? { error: null } : {}), // it can be reached again
    });
    this.schedule();
    if (ended && this.state.open) await this.refreshChats(); // its title and place in the list
  }

  private schedule(): void {
    const { open, running } = this.state;
    if (!open || !running || this.failedPolls >= POLL_TRIES) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      return;
    }
    if (!this.timer && !this.polling) this.timer = setTimeout(() => void this.poll(), POLL_MS);
  }

  private async poll(): Promise<void> {
    this.timer = null;
    const id = this.state.running;
    if (!id) return;
    this.polling = true;
    try {
      await this.load(id);
      this.failedPolls = 0;
    } catch (err) {
      // Deleted meanwhile: nothing to report.
      if (this.state.running === id && ++this.failedPolls >= POLL_TRIES) {
        this.failed(err);
        if (this.state.error) this.set({ lost: true });
      }
    } finally {
      this.polling = false;
      this.schedule();
    }
  }

  newChat(): void {
    this.picked = true;
    this.set({ chatId: null, chat: null, error: null, note: null });
  }

  async openChat(id: string): Promise<void> {
    this.picked = true;
    this.set({ chatId: id, chat: null, error: null, note: null });
    await this.loadShown(id);
  }

  async send(): Promise<void> {
    const { draft, chatId, chat, chats, sending, running, disconnecting, status } = this.state;
    const text = draft.trim();
    if (!text || sending || running || disconnecting) return;
    const startedAt = Date.now();
    this.set({ sending: true, error: null, note: null });
    try {
      const sent = await this.api.send(text, chatId, status?.actions?.includes('look') === true);
      const now = Date.now();
      this.changes++;
      this.answered.set(sent.chatId, ++this.asked);
      this.failedPolls = 0;
      this.set({ running: sent.chatId, ...(this.state.draft === draft ? { draft: '' } : {}) });
      if (this.state.chatId === chatId) {
        const base = chat ?? { id: sent.chatId, title: '', createdAt: now, updatedAt: now, running: true, messages: [] };
        this.set({
          chatId: sent.chatId,
          chat: {
            ...base,
            running: true,
            messages: [
              ...base.messages,
              { id: sent.messageId, role: 'user', text, at: now, state: 'done', error: null },
              { id: sent.replyId, role: 'agent', text: '', at: now, state: 'streaming', error: null },
            ],
          },
        });
      }
      this.schedule();
      // The new chat belongs in the list; the poll brings the text.
      if (!chatId) await this.refreshChats();
    } catch (err) {
      // Never sent again from here. The message stays in the field. Another
      // reply may be running, or the agent may be gone: look again, then say
      // why it was not sent, unless the panel already does.
      const known = await this.refresh();
      let message = this.problem(status?.connected) ? null : errorText(err);
      if (isUnclear(err)) {
        const at = known ? await this.findSent(text, chatId, chat, chats, startedAt) : null;
        if (at) {
          if (this.state.draft === draft) this.set({ draft: '' });
          if (!chatId && this.state.chatId === null && this.state.status?.connected) await this.openChat(at);
        }
        message = at ? null : this.unclear(chatId, chats);
      }
      if (message && this.state.phase === 'ready') this.set({ error: message });
    } finally {
      this.set({ sending: false });
    }
  }

  /** Asks first: it may have been switched off in another window since this one drew the question. */
  async allowLookChanges(): Promise<void> {
    if (!this.state.status?.actions?.includes('look') || this.state.status.switches?.look !== null) return;
    try {
      const status = await this.statusNow();
      if (status.switches?.look !== null) return await this.change(Promise.resolve(status));
    } catch (err) {
      return this.failed(err);
    }
    const failure = await this.setLookChanges(true);
    if (failure) this.set({ error: failure.message });
  }

  /** "No" to the look question: off, as with the switch in Settings, so nothing asks again. */
  async refuseLookChanges(): Promise<void> {
    const failure = await this.setLookChanges(false);
    if (failure) this.set({ error: failure.message });
  }

  /**
   * Switch look changes on or off; works during a reply (the core asks at every
   * action). On a failure the core is asked what it has now. `known` false: it
   * did not say, so `status` may be out of date.
   */
  async setLookChanges(on: boolean): Promise<{ message: string; known: boolean } | null> {
    if (this.state.switching || this.state.connecting || this.state.disconnecting) return null;
    this.set({ switching: true });
    const done = this.change(this.api.setSwitch('look', on));
    this.switched = done.catch(() => undefined);
    try {
      await done;
      return null;
    } catch (err) {
      const known = await this.refresh();
      // Only the answer was lost.
      if (known && this.state.status?.switches?.look === on) return null;
      return { message: errorText(err), known };
    } finally {
      this.set({ switching: false });
    }
  }

  /** Refresh the visible persisted action line after its core event. */
  async refreshCurrent(): Promise<void> {
    if (this.state.chatId) await this.loadShown(this.state.chatId);
  }

  async undoAction(action: AgentAction): Promise<void> {
    if (!action.undoable) return;
    try {
      await drawAnswer(() => lookApi.undo(action.change));
      await this.refreshCurrent();
    } catch (err) { this.set({ error: errorText(err) }); }
  }

  /**
   * After an unclear send: the chat that has the message, looked for only where
   * it was sent to. The user may have opened another chat with the same words.
   */
  private async findSent(text: string, chatId: string | null, before: Chat | null, chats: ChatSummary[], startedAt: number): Promise<string | null> {
    if (chatId && !before) return null; // its older messages are not known
    const old = new Set(before?.messages.map((m) => m.id));
    try {
      const places = chatId
        ? [chatId]
        : (await this.api.chats()).filter((c) => c.createdAt >= startedAt && !chats.some((k) => k.id === c.id)).map((c) => c.id);
      for (const id of places) {
        const { messages } = await this.api.chat(id);
        if (messages.some((m) => m.role === 'user' && m.text === text && !old.has(m.id))) return id;
      }
    } catch {
      // Not known.
    }
    return null;
  }

  private unclear(chatId: string | null, chats: ChatSummary[]): string {
    if (this.state.chatId === chatId && this.state.status?.connected) return UNCLEAR;
    if (!chatId) return UNCLEAR_NEW;
    return `It is unclear whether your message to the chat "${chats.find((c) => c.id === chatId)?.title || 'Chat'}" was sent. Look at that chat before you send it again.`;
  }

  async stop(): Promise<void> {
    const { running, stopping } = this.state;
    if (!running || stopping) return;
    this.set({ stopping: true, error: null });
    try {
      await this.api.stop(running);
      await this.load(running);
    } catch (err) {
      this.failed(err);
    } finally {
      this.set({ stopping: false });
    }
  }

  async remove(id: string): Promise<void> {
    this.set({ error: null, note: null });
    try {
      const { note } = await this.api.remove(id);
      this.changes++;
      this.answered.set(id, Infinity);
      this.set({
        chats: this.state.chats.filter((c) => c.id !== id),
        note,
        ...(this.state.chatId === id ? { chatId: null, chat: null } : {}),
        ...(this.state.running === id ? { running: null } : {}),
      });
      this.schedule();
    } catch (err) {
      this.failed(err);
    }
  }

  /**
   * Replace a core that is too old for chat: it keeps running after the
   * window closes, so restarting the app does not do it. Never forced.
   * `busy`: the app itself is recording, transcribing or summarizing (the core
   * does not see a recording made by the web view, or a summary).
   */
  async restartCore(busy: boolean): Promise<void> {
    if (this.state.restart === 'working') return;
    if (busy) return this.set({ restart: 'busy' });
    this.refreshes++;
    this.set({ restart: 'working', checking: false, error: null });
    try {
      await this.api.restartCore();
    } catch (err) {
      const message = errorText(err);
      if (/busy/i.test(message)) return this.set({ restart: 'busy' });
      // It may close the connection before it answers, or the answer is lost.
      if (!isUnclear(err) && !/connection/i.test(message)) return this.set({ restart: null, error: message });
    }
    const until = Date.now() + RESTART_MS;
    for (;;) {
      await new Promise((r) => setTimeout(r, RESTART_STEP_MS));
      try {
        return await this.show(await this.api.status(RESTART_TRY_MS));
      } catch (err) {
        if (Date.now() < until) continue;
        return isOldCore(err)
          ? this.set({ restart: 'still-old' })
          : this.set({ restart: null, phase: 'error', error: errorText(err) });
      }
    }
  }
}

export const agentChat = new AgentChat();
