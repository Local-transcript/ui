/**
 * A simulated local-transcript-core for the chat (`agent.*`, with the texts of the real one),
 * with just enough storage and recording for the app to run on it. No agent,
 * no account, no network. Used by `e2e/agent-chat.spec.ts` through the shell
 * bridge and by `src/app/agent-chat.test.ts` directly. The app only sees
 * `call(method, params)`, so a client of the real core fits in its place.
 */
/** Word for word the notice of the real core. */
export const NOTICE = 'Messages go to Anthropic through your own Claude account. Claude Code adds basic details such as the folder path, system version, date, a device id and a note identifying your account. If a company manages Claude Code, its rules still apply and it can see messages. Your meetings are not shared.';

/** Word for word the refusals of the real core, with a long path as people have them. */
export const blockedSettings = (file: string): string => `Chat is off because a Claude Code settings file on this computer could change where your messages go or what Claude can do. ${file} has an \`env\` block (a list of settings). Empty or remove \`env\` in that file, then try again.`;
export const unreadableSettings = (file: string): string => `Chat is off because a Claude Code settings file on this computer cannot be checked. ${file} could not be read or understood, so it may hold an \`env\` block (a list of settings). Repair that file, then try again.`;
export const blockedCompany = (file: string): string => `Chat is off because your company's rules for Claude Code could change where your messages go or what Claude can do. The rules in ${file} have an \`env\` block (a list of settings). Ask whoever manages those rules.`;
export const unreadableCompany = (file: string): string => `Chat is off because your company's rules for Claude Code cannot be checked. ${file} could not be read or understood, so it may hold an \`env\` block (a list of settings). Ask whoever manages those rules.`;
export const blockedHelper = (file: string): string => `Chat is off because your company's rules let another program decide how Claude Code behaves. The rules in ${file} name a helper program (\`policyHelpers\`). Ask whoever manages those rules.`;
/** Omarchy's account switcher gave no answer. */
export const NO_ACCOUNT = "Chat is off because it cannot tell which Claude account is in use. Omarchy's account switcher (`omarchy-agent-account-home claude`) gave no usable answer, so an `env` block (a list of settings) could be missed. Check your accounts in Omarchy, then try again.";
/** An ordinary error of `agent.send`: the agent stays usable. */
export const OTHER_ACCOUNT = 'This chat was started with another Claude account, so nothing was sent. Switch back to that account to continue it, or start a new chat.';
export const REFUSAL_URL = 'https://github.com/Local-transcript/landing/wiki/Agent-Chat#when-chat-is-refused';

const PROFILE = '/home/alexandra.montgomery-kowalska/Documents/work-profiles/claude-code-settings';
/** Each way Chat is refused: what the core calls it, and what it says. */
export const REFUSALS = {
  'blocked-settings': { problem: 'blocked-settings', help: blockedSettings(`${PROFILE}/.claude.json`) },
  'blocked-company': { problem: 'blocked-company', help: blockedCompany(`${PROFILE}/remote-settings.json`) },
  'blocked-helper': { problem: 'blocked-company', help: blockedHelper(`${PROFILE}/remote-settings.json`) },
  'no-account': { problem: 'blocked-settings', help: NO_ACCOUNT },
} as const;
export type Refusal = keyof typeof REFUSALS;

type Row = Record<string, unknown>;
interface Message { id: string; role: 'user' | 'agent'; text: string; at: number; state: 'streaming' | 'done' | 'stopped' | 'failed'; error: string | null; actions?: Row[] }
interface Chat { id: string; title: string; createdAt: number; updatedAt: number; running: boolean; messages: Message[] }

export class FakeCore {
  /** What the agent on this computer is like. */
  agent: 'ok' | 'not-found' | 'too-old' | 'error' | Refusal = 'ok';
  connected = false;
  /** A core from before chat; `core.shutdown` replaces it unless `newerCore` is off. */
  old = false;
  newerCore = true;
  /** Not reachable: every `agent.*` call fails. */
  gone = false;
  goneText = 'The connection to the core is closed.';
  /** Ids of chats started with another Claude account than the one in use. */
  otherAccount = new Set<string>();
  /** Transcribing, recording or downloading. */
  busy = false;
  /** Transcribe while recording; the text is ready, and saved, the moment the recording stops. */
  live = false;
  /** A core with the 0.3.1 refusal: the meeting it records is never deleted (`RECORDING_ACTIVE`). */
  refuseWhileRecording = false;
  /** The version `core.hello` says; notes need 0.4.0. */
  version = '0.4.0';
  /** A core without `notes.*` (0.3.1): they are unknown methods. */
  noNotes = false;
  /** Folders `obsidian.setVault` finds: writable, opened by Obsidian (`.obsidian`), a link. Others are missing. */
  obsidianFolders = new Map<string, { writable?: boolean; isVault?: boolean; link?: boolean }>();
  /** Every `notes.save`: the text and the version it was based on, and what came of it. */
  noteSaves: Array<{ meetingId: string; text: string; baseVersion: number; result: 'saved' | 'conflict' | 'deleted' }> = [];
  /** What the AI of `notes.enhance` answers: points after owner line N (0-based, -1 = before the first), or nothing to add. */
  fillReply: Array<{ after: number; text: string }> | 'nothing' = [{ after: 0, text: 'The budget was moved to March.' }];
  /** Milliseconds the AI of `notes.enhance` works (after reading the notes, before saving). */
  fillWait = 0;
  /** Every `notes.enhance` and `notes.setBlock` with what it was sent. */
  fillCalls: Array<{ method: string; params: Row }> = [];
  /** Refuse the next call of a method with this message. */
  failNext = new Map<string, string>();
  /** Never answer the next call of a method: it was lost with the core that stopped. */
  loseNext = new Set<string>();
  /** Milliseconds before a method answers. */
  delay = new Map<string, number>();
  deleteNote: string | null = null;
  /** Write replies by itself, a word at a time (for trying it by hand). */
  autoReply: string | null = null;
  chats: Chat[] = [];
  /** Every `agent.*` and `core.shutdown` call. */
  calls: { method: string; params: Row; at: number }[] = [];
  /** Every method, also the ones that are not about chat. */
  all: string[] = [];
  /** Fixed answers for methods not simulated below, or in place of them. */
  answers = new Map<string, unknown>();
  lookState: (Row & { look: Row; rev: number }) | null = null;
  lookEntries: Array<{ id: string; name: string; readyMade: boolean; look: Row }> = [];
  lookRev = 1;
  lookSwitch: boolean | null = true;
  lookHistory: Row[] = [];
  private pendingEvents: Row[] = [];
  private tables = new Map<string, Map<string, Row>>();
  settings: Row = { 'migrate.filesImportedAt': 1, 'migrate.webviewImportedAt': 1 };
  private recording: { id: string; startedAt: number } | null = null;
  private recorded = new Set<string>();
  private ids = 0;
  private clock = Date.now();

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  /** The chat a reply is being written in. */
  running(): Chat | undefined {
    return this.chats.find((c) => c.running);
  }

  addChat(title: string, ...texts: string[]): Chat {
    const at = this.now();
    const chat: Chat = {
      id: `chat-${++this.ids}`, title, createdAt: at, updatedAt: at, running: false,
      messages: texts.map((text, i) => ({ id: `m-${++this.ids}`, role: i % 2 ? 'agent' : 'user', text, at, state: 'done', error: null })),
    };
    this.chats.unshift(chat);
    return chat;
  }

  /** A row in the storage; a meeting also gets a recorded file. */
  put(store: string, row: Row): void {
    this.table({ store }).set(String(row.id ?? row.key), row);
    if (store === 'meetings') this.recorded.add(String(row.id));
  }

  /** The agent writes some more. */
  write(text: string): void {
    this.reply().text += text;
  }

  /** The reply ends. */
  end(state: Message['state'] = 'done', error: string | null = null): void {
    Object.assign(this.reply(), { state, error });
    Object.assign(this.running()!, { running: false, updatedAt: this.now() });
  }

  async call(method: string, params: Row = {}): Promise<unknown> {
    this.all.push(method);
    if (method.startsWith('agent.') || method === 'core.shutdown') this.calls.push({ method, params, at: Date.now() });
    const wait = this.delay.get(method);
    if (wait) await new Promise((r) => setTimeout(r, wait));
    if (this.loseNext.delete(method)) return new Promise(() => undefined);
    const refusal = this.failNext.get(method);
    if (refusal !== undefined) {
      this.failNext.delete(method);
      throw refusal; // the shell passes on the message, as a string
    }
    if (this.gone && method.startsWith('agent.')) throw this.goneText;
    if (this.old && method.startsWith('agent.')) throw `Unknown method: ${method}`;
    if (method.startsWith('look.') && this.lookState) return structuredClone(this.look(method, params));
    if (method.startsWith('look.') && !this.answers.has(method)) throw `Unknown method: ${method}`;
    if (this.answers.has(method)) return structuredClone(this.answers.get(method));
    // A copy, as over a socket: nothing the app holds changes by itself.
    return structuredClone((await this.answer(method, params)) ?? null);
  }

  emit(type: string, fields: Row = {}): void {
    this.pendingEvents.push({ type, ...fields });
    for (const queue of this.subscribers) queue.push({ type, ...fields });
  }
  takeEvents(): Row[] { return this.pendingEvents.splice(0); }
  private subscribers: Row[][] = [];
  /** Events for one window of several: each gets every event (as each window's shell subscribes). */
  subscribe(): () => Row[] {
    const queue: Row[] = [];
    this.subscribers.push(queue);
    return () => queue.splice(0);
  }
  /** The meeting being recorded, if any. */
  recordingId(): string | null { return this.recording?.id ?? null; }

  private refuseRecording(id: unknown): void {
    if (this.refuseWhileRecording && this.recording && this.recording.id === String(id)) {
      throw 'This meeting is still recording. Stop it first.';
    }
  }

  private now(): number {
    return (this.clock = Math.max(this.clock + 1, Date.now()));
  }

  private reply(): Message {
    const chat = this.running();
    if (!chat) throw new Error('No reply is running');
    return chat.messages[chat.messages.length - 1]!;
  }

  /** Why the agent cannot be used, for people; also the error of a refused connect and send. */
  help(): string | null {
    if (this.agent in REFUSALS) return REFUSALS[this.agent as Refusal].help;
    return {
      ok: null,
      'not-found': 'Claude Code was not found on this computer. Install it, sign in, then try again.',
      'too-old': 'This version of Claude Code cannot be restricted to chat only. Update Claude Code, then try again.',
      error: 'Claude Code was found but did not answer a version check. Reinstall or update it.',
    }[this.agent as Exclude<typeof this.agent, Refusal>];
  }

  private status(): unknown {
    const found = this.agent !== 'not-found';
    const refusal = this.agent in REFUSALS ? REFUSALS[this.agent as Refusal] : null;
    const versions: Partial<Record<typeof this.agent, string | null>> = { 'not-found': null, 'too-old': '1.0.3', 'no-account': null };
    return {
      connected: this.connected ? 'claude-code' : null,
      ...(this.lookState ? { actions: ['look'], switches: { look: this.lookSwitch } } : {}),
      agents: [{
        id: 'claude-code', name: 'Claude Code', found, version: this.agent in versions ? versions[this.agent] : '2.1.0',
        usable: this.agent === 'ok', problem: refusal?.problem ?? (this.agent === 'ok' ? null : this.agent), help: this.help(),
        helpUrl: refusal ? REFUSAL_URL : 'https://code.claude.com/docs/en/setup', destination: 'api.anthropic.com (via Claude Code)',
        notice: NOTICE,
      }],
    };
  }

  private find(id: unknown): Chat {
    const chat = this.chats.find((c) => c.id === id);
    if (!chat) throw `No chat with id ${String(id)}`;
    return chat;
  }

  private send(p: Row): unknown {
    const text = String(p.text ?? '').trim();
    if (!text) throw 'Write a message first.';
    if (!this.connected) throw 'No agent is connected. Connect one first (agent.connect).';
    if (this.agent !== 'ok') throw this.help();
    if (this.otherAccount.has(String(p.chatId))) throw OTHER_ACCOUNT;
    if (this.running()) throw 'The agent is busy with another reply. Wait for it to finish, or stop it.';
    const chat = p.chatId ? this.find(p.chatId) : this.addChat(text.slice(0, 60));
    const user: Message = { id: `m-${++this.ids}`, role: 'user', text, at: this.now(), state: 'done', error: null };
    const reply: Message = { id: `m-${++this.ids}`, role: 'agent', text: '', at: this.now(), state: 'streaming', error: null };
    chat.messages.push(user, reply);
    Object.assign(chat, { running: true, updatedAt: this.now() });
    this.chats = [chat, ...this.chats.filter((c) => c !== chat)];
    this.logNetwork({ at: Date.now(), host: 'api.anthropic.com (via Claude Code)', why: 'Agent chat (Claude Code)', sent: 'the message you wrote in the chat' });
    if (this.autoReply !== null) {
      const words = this.autoReply.split(/(?<= )/);
      const timer = setInterval(() => {
        if (reply.state !== 'streaming') return clearInterval(timer);
        const next = words.shift();
        if (next === undefined) this.end();
        else reply.text += next;
      }, 60);
    }
    return { chatId: chat.id, messageId: user.id, replyId: reply.id };
  }

  private logNetwork(entry: Row): void {
    const log = JSON.parse(String(this.settings['network-log'] ?? '[]')) as Row[];
    this.settings['network-log'] = JSON.stringify([entry, ...log]);
  }

  private table(p: Row): Map<string, Row> {
    const name = String(p.store);
    if (!this.tables.has(name)) this.tables.set(name, new Map());
    return this.tables.get(name)!;
  }

  private models(): Row[] {
    return [{
      name: 'base', engine: 'whisper', installed: true, downloadable: true, path: '/models/base.bin', sizeBytes: 1, accuracy: 2,
      recommended: true, detail: '',
    }];
  }

  private look(method: string, p: Row): unknown {
    if (method === 'look.get') return this.lookState;
    if (method === 'look.list') return this.lookEntries;
    if (method === 'look.use') {
      const entry = this.lookEntries.find((item) => item.id === p.id);
      if (!entry) throw 'Unknown look.';
      this.lookHistory.push(this.lookState!.look);
      this.lookState = { look: entry.look, id: entry.id, name: entry.name, rev: ++this.lookRev };
      return this.lookState;
    }
    if (method === 'look.set') {
      this.lookHistory.push(structuredClone(this.lookState!.look));
      const changes = p.changes as Row;
      const oldLook = this.lookState!.look;
      this.lookState = { ...this.lookState!, look: {
        ...oldLook, ...changes,
        colors: { ...(oldLook.colors as Row), ...((changes.colors as Row) ?? {}) },
        shadow: { ...(oldLook.shadow as Row), ...((changes.shadow as Row) ?? {}) },
        fonts: { ...(oldLook.fonts as Row), ...((changes.fonts as Row) ?? {}) },
      }, rev: ++this.lookRev };
      return this.lookState;
    }
    if (method === 'look.undo') {
      const previous = this.lookHistory.pop();
      if (!previous) throw 'There is no look change to undo.';
      this.lookState = { look: previous as Row, name: 'Your last look', id: 'last-own', rev: ++this.lookRev };
      return this.lookState;
    }
    if (method === 'look.save') {
      const name = String(p.name ?? '').trim().replace(/\s+/g, ' ');
      const match = this.lookEntries.find((item) => item.name.toLowerCase() === name.toLowerCase());
      // As in the core: also while the last own look is not in the list.
      if (match?.readyMade || name.toLowerCase() === 'your last look') throw `${name} is the name of a look the app has itself.`;
      if (match && p.replace !== true) throw `There is already a look called ${name}.`;
      const id = match?.id ?? `own-${this.lookEntries.length}`;
      if (match) Object.assign(match, { look: this.lookState!.look });
      else this.lookEntries.push({ id, name, readyMade: false, look: this.lookState!.look });
      return { id, name, rev: ++this.lookRev };
    }
    if (method === 'look.rename') {
      const entry = this.lookEntries.find((item) => item.id === p.id && !item.readyMade && item.id !== 'last-own');
      if (!entry) throw 'Unknown saved look.';
      entry.name = String(p.name ?? '').trim();
      if (this.lookState?.id === entry.id) this.lookState.name = entry.name;
      return { id: entry.id, name: entry.name, rev: ++this.lookRev };
    }
    if (method === 'look.delete') {
      const before = this.lookEntries.length;
      this.lookEntries = this.lookEntries.filter((item) => item.id !== p.id || item.readyMade || item.id === 'last-own');
      if (this.lookEntries.length === before) throw 'Unknown saved look.';
      return { rev: ++this.lookRev };
    }
    throw `Unknown method: ${method}`;
  }

  private answer(method: string, p: Row): unknown {
    switch (method) {
      case 'core.hello':
        return { name: 'local-transcript-core', version: this.version, protocol: 1 };

      case 'notes.get': {
        if (this.noNotes) throw `Unknown method: ${method}`;
        const row = this.table({ store: 'meetings' }).get(String(p.meetingId));
        if (!row) throw `Meeting not found: ${String(p.meetingId)}`;
        const n = (row.notes ?? {}) as Row;
        const enhanced = n.enhanced as Enhanced | undefined;
        return {
          text: n.text ?? '', version: n.version ?? 0, updatedAt: n.updatedAt ?? 0,
          ...(enhanced ? { enhanced } : {}), view: enhanced ? notesView(String(n.text ?? ''), enhanced) : [],
        };
      }
      case 'notes.enhance': {
        if (this.noNotes) throw `Unknown method: ${method}`;
        this.fillCalls.push({ method, params: p });
        const meetingId = String(p.meetingId);
        const row = this.table({ store: 'meetings' }).get(meetingId);
        if (!row) throw `Meeting not found: ${meetingId}`;
        const n = (row.notes ?? { text: '', version: 0 }) as Row;
        const version = Number(n.version ?? 0);
        const owner = ownerLines(String(n.text ?? ''));
        const reply = this.fillReply;
        return (async () => {
          if (this.fillWait) await new Promise((r) => setTimeout(r, this.fillWait));
          const now = this.table({ store: 'meetings' }).get(meetingId);
          if (!now) throw 'The meeting was deleted';
          const cur = (now.notes ?? { text: '', version: 0 }) as Row;
          if (Number(cur.version ?? 0) !== version) throw 'Your notes changed while the AI was working; press Fill in notes again.';
          const blocks: Enhanced['blocks'] = [];
          const add = (i: number): void => {
            if (reply === 'nothing') return;
            for (const r of reply) if (r.after === i) blocks.push({ kind: 'ai', text: r.text });
          };
          add(-1);
          owner.forEach((text, i) => {
            blocks.push({ kind: 'owner', text });
            add(i);
          });
          const enhanced: Enhanced = { blocks, model: String((p.config as Row | undefined)?.model ?? 'fake-model'), createdAt: this.now(), basedOnVersion: version, destination: null };
          now.notes = { ...cur, enhanced };
          this.emit('meeting.notes', { meetingId, version });
          return enhanced;
        })();
      }
      case 'notes.setBlock': {
        if (this.noNotes) throw `Unknown method: ${method}`;
        this.fillCalls.push({ method, params: p });
        const meetingId = String(p.meetingId);
        const row = this.table({ store: 'meetings' }).get(meetingId);
        if (!row) throw 'The meeting was deleted';
        const n = (row.notes ?? {}) as Row;
        const e = n.enhanced as Enhanced | undefined;
        if (!e || e.createdAt !== Number(p.createdAt)) throw 'The notes changed since you read them.';
        const b = e.blocks[Number(p.index)];
        if (!b || b.kind !== 'ai') throw 'Invalid params: index';
        if (p.removed) b.removed = true;
        else delete b.removed;
        this.emit('meeting.notes', { meetingId, version: n.version ?? 0 });
        return e;
      }
      case 'notes.save': {
        if (this.noNotes) throw `Unknown method: ${method}`;
        const meetingId = String(p.meetingId);
        const text = String(p.text ?? '');
        const baseVersion = Number(p.baseVersion);
        const row = this.table({ store: 'meetings' }).get(meetingId);
        if (!row) {
          this.noteSaves.push({ meetingId, text, baseVersion, result: 'deleted' });
          return { version: 0, deleted: true };
        }
        const n = (row.notes ?? { text: '', version: 0 }) as { text: string; version: number };
        if (baseVersion !== n.version) {
          this.noteSaves.push({ meetingId, text, baseVersion, result: 'conflict' });
          // As the real core; the shell passes on only the message.
          throw 'The notes changed since you read them.';
        }
        const version = n.version + 1;
        row.notes = { ...(row.notes as Row | undefined), text, version, updatedAt: this.now() };
        this.noteSaves.push({ meetingId, text, baseVersion, result: 'saved' });
        this.emit('meeting.notes', { meetingId, version });
        this.emit('meeting.changed', { id: meetingId, change: 'notes' });
        return { version };
      }
      case 'obsidian.setVault': {
        if (this.noNotes) throw `Unknown method: ${method}`;
        const path = String(p.path ?? '');
        const folder = this.obsidianFolders.get(path);
        // Plausible texts; the real core's words are not pinned yet.
        if (!folder) throw `The vault folder does not exist: ${path}`;
        if (folder.link) throw `The vault folder is a symlink: ${path}`;
        if (folder.writable === false) throw `The vault folder is not writable: ${path}`;
        const config = (this.settings['obsidian-config'] ?? {}) as Row;
        this.settings['obsidian-config'] = { enabled: false, subfolder: 'Meetings', ...config, vaultDir: path };
        return { path, writable: true, isVault: folder.isVault !== false };
      }
      case 'obsidian.write': {
        if (this.noNotes) throw `Unknown method: ${method}`;
        return { path: '', status: 'off' };
      }
      case 'core.shutdown':
        if (this.busy || this.recording) throw 'The core is busy (transcribing or downloading); try again when it is idle.';
        if (this.newerCore) this.old = false;
        return null;

      case 'agent.status':
        return this.status();
      case 'agent.connect':
        if (this.agent !== 'ok') throw this.help();
        this.connected = true;
        return this.status();
      case 'agent.setSwitch':
        if (p.group !== 'look' || typeof p.on !== 'boolean') throw 'Unknown switch.';
        this.lookSwitch = p.on;
        return this.status();
      case 'agent.disconnect':
        if (this.running()) this.end('stopped');
        this.connected = false;
        return this.status();
      case 'agent.chats':
        return this.chats.map(({ messages: _, ...chat }) => chat);
      case 'agent.chat':
        return this.find(p.chatId);
      case 'agent.send':
        return this.send(p);
      case 'agent.stop': {
        const stopped = this.find(p.chatId).running;
        if (stopped) this.end('stopped');
        return { stopped };
      }
      case 'agent.delete':
        this.find(p.chatId);
        this.chats = this.chats.filter((c) => c.id !== p.chatId);
        return { deleted: true, agentCopyDeleted: this.deleteNote === null, note: this.deleteNote };

      case 'settings.get':
        if (p.withState) return { values: this.settings, readable: true, message: null };
        return p.key === undefined ? this.settings : this.settings[String(p.key)];
      case 'settings.set':
        this.settings[String(p.key)] = p.value;
        return null;
      case 'db.get':
        return this.table(p).get(String(p.key));
      case 'db.getAll':
        return [...this.table(p).values()];
      case 'db.getByIndex':
        return [...this.table(p).values()].filter((r) => r.meetingId === p.key);
      case 'db.put':
      case 'db.putIfUnchanged': {
        const row = (p.value ?? p.record) as Row;
        // As the real core: a client write keeps the notes the core holds.
        const held = p.store === 'meetings' ? this.table(p).get(String(row.id))?.notes : undefined;
        const { notes: _sent, ...rest } = row;
        this.table(p).set(String(row.id ?? row.key), held === undefined ? rest : { ...rest, notes: held });
        return true;
      }
      case 'db.patch': {
        const { notes: _sent, ...change } = (p.patch ?? p.value) as Row;
        const row = { ...this.table(p).get(String(p.key ?? p.id)), ...change };
        this.table(p).set(String(p.key ?? p.id), row);
        return row;
      }

      case 'models.status':
        return this.live ? {
          available: true, backend: 'whisper-cli', binaryPath: '/lt-whisper', version: null, engines: ['whisper'], acceleration: null,
          modelDir: '/models', installHint: null, bundled: true, recommendedModel: 'base',
          gpu: { available: false, active: false, backend: null, devices: [], hint: null }, models: this.models(),
        } : null;
      case 'models.list':
        return this.live ? this.models() : null;

      case 'recording.devices':
        return { host: 'Fake', inputs: [{ id: 'mic', name: 'USB Mic', isDefault: true }], outputs: [], systemAudio: true };
      case 'recording.start':
        // Word for word the real core's refusal of a second recording.
        if (this.recording) throw 'A recording is already running.';
        this.recording = { id: String(p.meetingId), startedAt: Date.now() };
        this.recorded.add(this.recording.id);
        this.emit('recording.state', { meetingId: this.recording.id, state: 'recording' });
        return { mimeType: 'audio/ogg;codecs=opus', inputs: ['USB Mic'] };
      case 'recording.status':
        if (!this.recording) return { state: 'idle', meetingId: null, elapsedMs: 0, chunks: 0, unsavedChunks: 0, levels: [], mirrorOk: true };
        return {
          state: 'recording', meetingId: this.recording.id, elapsedMs: Date.now() - this.recording.startedAt, chunks: 1, unsavedChunks: 0,
          levels: [-24], mirrorOk: true,
        };
      case 'recording.stop': {
        const durationMs = Date.now() - (this.recording?.startedAt ?? Date.now());
        // As the real core: it writes the end of the meeting itself (not the app's `unfinished` mark).
        const stoppedId = this.recording?.id;
        const row = stoppedId ? this.table({ store: 'meetings' }).get(stoppedId) : undefined;
        if (row) Object.assign(row, { endedAt: Date.now(), durationMs, chunkCount: 1 });
        if (stoppedId) queueMicrotask(() => this.emit('recording.state', { meetingId: stoppedId, state: 'stopped' }));
        if (this.live && this.recording) {
          const meeting = this.table({ store: 'meetings' }).get(this.recording.id);
          Object.assign(meeting ?? {}, { transcriptionStatus: 'completed', transcriptSource: { kind: 'live', model: 'base' } });
        }
        this.recording = null;
        return { mimeType: 'audio/ogg;codecs=opus', durationMs, chunkCount: 1, unsavedChunks: 0, mirrorOk: true, diagnostics: { inputs: [], events: [] } };
      }
      case 'recordings.delete':
        this.refuseRecording(p.meetingId);
        this.recorded.delete(String(p.meetingId));
        return null;
      case 'db.deleteMeeting':
      case 'meetings.delete': {
        this.refuseRecording(p.id);
        this.table({ store: 'meetings' }).delete(String(p.id));
        const segments = this.table({ store: 'segments' });
        for (const [k, r] of [...segments]) if (r.meetingId === p.id) segments.delete(k);
        return null;
      }
      case 'recordings.list':
        return this.recorded.has(String(p.meetingId)) ? [{ track: '', chunks: ['000000.ogg'] }] : [];
      case 'mirror.dir':
        return { path: '/tmp/Local Transcribe' };
      default:
        return null;
    }
  }
}

type Enhanced = { blocks: Array<{ kind: 'owner' | 'ai'; text: string; removed?: boolean }>; model: string; createdAt: number; basedOnVersion: number; destination: string | null };

function ownerLines(text: string): string[] {
  return text.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
}

/** The core's placement rule (plan M3.2): an AI point stays after its owner line while that exact line exists, else it goes to the end. */
function notesView(text: string, e: Enhanced): Row[] {
  const lines = ownerLines(text);
  const under = new Map<string, Row[]>();
  const top: Row[] = [];
  const orphans: Row[] = [];
  let owner: string | null = null;
  e.blocks.forEach((b, index) => {
    if (b.kind === 'owner') return void (owner = b.text);
    const line: Row = { kind: 'ai', text: b.text, index, ...(b.removed ? { removed: true } : {}) };
    if (owner === null) top.push(line);
    else if (lines.includes(owner)) under.set(owner, [...(under.get(owner) ?? []), line]);
    else orphans.push({ ...line, orphan: true });
  });
  const view: Row[] = [...top];
  const done = new Set<string>();
  for (const l of lines) {
    view.push({ kind: 'owner', text: l });
    if (!done.has(l)) view.push(...(under.get(l) ?? []));
    done.add(l);
  }
  return [...view, ...orphans];
}
