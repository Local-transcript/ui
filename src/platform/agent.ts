/**
 * The user's own agent (Claude Code) through local-transcript-core: the only
 * place that calls `agent.*`. The core finds the agent, runs it, keeps the
 * chats and writes the network log; the app shows what it answers.
 *
 * Only `send` puts anything online. Nothing here runs before the Chat panel
 * is opened (`src/app/agent-chat.ts`).
 */
import { coreCall, NoAnswer, within } from './core';

export interface AgentInfo {
  id: string;
  name: string;
  found: boolean;
  version: string | null;
  /** Found, and it can be limited to chatting. */
  usable: boolean;
  problem: 'not-found' | 'too-old' | 'error' | null;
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
  chats: () => within(QUICK_MS, coreCall<ChatSummary[]>('agent.chats')),
  chat: (chatId: string) => within(QUICK_MS, coreCall<Chat>('agent.chat', { chatId })),
  /** Answers at once; the reply grows in `chat`. No `chatId` = a new chat. */
  send: (text: string, chatId: string | null) =>
    within(CHECK_MS, coreCall<{ chatId: string; messageId: string; replyId: string }>('agent.send', chatId ? { text, chatId } : { text })),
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

/** A core from before `agent.*`. */
export function isOldCore(err: unknown): boolean {
  return /^unknown method/i.test(errorText(err));
}

/** The core may have done the call, or not: it never answered, or stopped in the middle. */
export function isUnclear(err: unknown): boolean {
  return err instanceof NoAnswer || errorText(err) === 'The core closed the connection.';
}
