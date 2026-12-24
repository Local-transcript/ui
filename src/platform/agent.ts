/**
 * The user's own agent (Claude Code) through local-transcript-core: the only
 * place that calls `agent.*`. The core finds the agent, runs it, keeps the
 * chats and writes the network log; the app shows what it answers.
 *
 * Only `send` puts anything online. Nothing here runs before the Chat panel or
 * Settings, Chat is opened (`src/app/agent-chat.ts`).
 */
import { coreCall, NoAnswer, within } from './core';

export { isOldCore } from './core';

/** Event name stays here with the only agent protocol calls. */
export const AGENT_ACTION_EVENT = 'agent.action';
/** After connect, disconnect and a change of a switch, also from another window. */
export const AGENT_STATE_EVENT = 'agent.state';

export interface AgentInfo {
  id: string;
  name: string;
  found: boolean;
  version: string | null;
  /** Found, and it can be limited to chatting. */
  usable: boolean;
  /** `blocked-*`: settings on this computer could give it more than chat, or another receiver. */
  problem: 'not-found' | 'too-old' | 'error' | 'blocked-settings' | 'blocked-company' | null;
  /** What to do about `problem`, for people. */
  help: string | null;
  helpUrl: string | null;
  /** Who receives the messages ("Anthropic"). */
  destination: string | null;
  /** Where messages go, for people. Shown as it is. */
  notice: string;
}

export interface AgentStatus {
  /** Id of the connected agent. */
  connected: string | null;
  agents: AgentInfo[];
  actions?: string[];
  switches?: { look?: boolean | null };
}

export interface AgentAction {
  id: string; at: number; group: 'look'; name: string;
  status: 'done' | 'refused' | 'off' | 'failed' | 'undone';
  text: string; undoable: boolean; change?: number;
}

export interface ChatSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  running: boolean;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'agent';
  text: string;
  at: number;
  state: 'streaming' | 'done' | 'stopped' | 'failed';
  error: string | null;
  actions?: AgentAction[];
}

export interface Chat extends ChatSummary {
  messages: ChatMessage[];
}

/** Reading what the core has. */
const QUICK_MS = 5_000;
/** The core first starts the agent twice to look at it, and gives it 10 s each time. */
const CHECK_MS = 25_000;
/** Deleting: that, and the agent deletes its own copy (up to 30 s). */
const DELETE_MS = 60_000;

/** Every call ends: with an answer, or with `NoAnswer`. */
export const agentApi = {
  status: (limit = CHECK_MS) => within(limit, coreCall<AgentStatus>('agent.status')),
  connect: (agent: string) => within(CHECK_MS, coreCall<AgentStatus>('agent.connect', { agent })),
  /** Stops a running reply; the chats stay. */
  disconnect: () => within(CHECK_MS, coreCall<AgentStatus>('agent.disconnect')),
  chats: () => within(QUICK_MS, coreCall<ChatSummary[]>('agent.chats')),
  chat: (chatId: string) => within(QUICK_MS, coreCall<Chat>('agent.chat', { chatId })),
  /** Answers at once; the reply grows in `chat`. No `chatId` = a new chat. */
  send: (text: string, chatId: string | null, canLook: boolean) =>
    within(CHECK_MS, coreCall<{ chatId: string; messageId: string; replyId: string }>('agent.send', { ...(chatId ? { text, chatId } : { text }), ...(canLook ? { can: ['look'] } : {}) })),
  setSwitch: (group: string, on: boolean) => within(CHECK_MS, coreCall<AgentStatus>('agent.setSwitch', { group, on })),
  stop: (chatId: string) => within(2 * QUICK_MS, coreCall<{ stopped: boolean }>('agent.stop', { chatId })),
  remove: (chatId: string) =>
    within(DELETE_MS, coreCall<{ deleted: boolean; agentCopyDeleted: boolean; note: string | null }>('agent.delete', { chatId })),
  /** Refused while the core records or transcribes. The shell starts the bundled core on the next call. */
  restartCore: () => within(QUICK_MS, coreCall<null>('core.shutdown', { whenIdle: true })),
};

export type AgentApi = typeof agentApi;

/** The shell rejects with a plain string: the core's message, without its code. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Settings keep this agent from running. Its chats can still be read and deleted. */
export function isBlocked(agent: AgentInfo): boolean {
  return agent.problem === 'blocked-settings' || agent.problem === 'blocked-company';
}

/** The core may have done the call, or not: it never answered, or stopped in the middle. */
export function isUnclear(err: unknown): boolean {
  return err instanceof NoAnswer || errorText(err) === 'The core closed the connection.';
}

/** The core could not be reached, so nothing is known about a reply it was writing. */
export function isUnreachable(err: unknown): boolean {
  // The last two: the shell found no core and could not start one (src-tauri/src/core.rs).
  return isUnclear(err) || /^(The connection to the core is closed|local-transcript-core did not start|Could not start local-transcript-core)/.test(errorText(err));
}
