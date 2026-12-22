/**
 * The user's own agent (Claude Code) through local-transcript-core: the only
 * place that calls `agent.*`. The core finds the agent, runs it, keeps the
 * chats and writes the network log; the app shows what it answers.
 *
 * Only `send` puts anything online. Nothing here runs before the Chat panel
 * is opened (`src/app/agent-chat.ts`).
 */
import { coreCall } from './core';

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

export const agentApi = {
  status: () => coreCall<AgentStatus>('agent.status'),
  connect: (agent: string) => coreCall<AgentStatus>('agent.connect', { agent }),
  chats: () => coreCall<ChatSummary[]>('agent.chats'),
  chat: (chatId: string) => coreCall<Chat>('agent.chat', { chatId }),
  /** Answers at once; the reply grows in `chat`. No `chatId` = a new chat. */
  send: (text: string, chatId: string | null) =>
    coreCall<{ chatId: string; messageId: string; replyId: string }>('agent.send', chatId ? { text, chatId } : { text }),
  stop: (chatId: string) => coreCall<{ stopped: boolean }>('agent.stop', { chatId }),
  remove: (chatId: string) =>
    coreCall<{ deleted: boolean; agentCopyDeleted: boolean; note: string | null }>('agent.delete', { chatId }),
  /** Refused while the core records or transcribes. The shell starts the bundled core on the next call. */
  restartCore: () => coreCall<null>('core.shutdown', { whenIdle: true }),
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
