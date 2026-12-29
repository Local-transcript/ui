import { memo, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { isBlocked, type AgentAction, type AgentInfo, type ChatMessage } from '../../platform/agent';
import { isDesktopApp, openExternalUrl } from '../../platform/desktop';
import { agentChat, lookNotice, type ChatState } from '../agent-chat';
import { useApp } from '../store.tsx';
import { ConfirmButton } from './ConfirmButton.tsx';

export const LOOK_SENT = 'The current look and names of saved looks are sent along.';
function lookNoticeText(name: string): string {
  return `What ${name} can do here: answer you, and change how this app looks: colours, corners, fonts and similar. You can undo each change. It cannot start recordings, read your meetings or calendar, run commands, open files or use the web.`;
}
function lookText(name: string, mode: 'none' | 'can' | 'off'): string {
  if (mode === 'can') return ` ${lookNoticeText(name)} ${LOOK_SENT}`;
  if (mode === 'off') return ' Look changes are switched off. You can switch them on in Settings, Chat.';
  return '';
}

/** Chat with the user's own agent. All work is in `agent-chat.ts`; this only draws it. */
export function ChatPanel({ onClose }: { onClose: () => void }): React.JSX.Element {
  const s = useSyncExternalStore(agentChat.subscribe, agentChat.get);
  const [listOpen, setListOpen] = useState(false);
  const panel = useRef<HTMLElement>(null);

  const connected = (s.phase === 'ready' && s.status?.agents.find((a) => a.id === s.status?.connected)) || null;
  // Not connected and blocked: there may be chats to read and to delete.
  const agent = connected ?? ((s.phase === 'ready' && s.chats.length > 0 && s.status?.agents.find(isBlocked)) || null);
  if (!agent && listOpen) setListOpen(false); // connecting again starts with the chat
  const list = agent !== null && listOpen;
  const canLook = s.status?.actions?.includes('look') ?? false;
  const usable = s.status?.agents.map((a) => a.usable).join();
  const view = [s.phase, s.restart, usable, list ? `list-${s.chats.length}` : (agent && (s.chatId ?? 'new'))].join(' ');

  // Into the panel when it opens, and on when the focused control is gone.
  // Never taken from another part of the app.
  useEffect(() => {
    const at = document.activeElement;
    if (at === document.body || at === panel.current) {
      (panel.current?.querySelector<HTMLElement>('[data-autofocus]') ?? panel.current)?.focus();
    }
  }, [view]);
  useEffect(() => {
    panel.current?.focus();
    panel.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  }, []);

  return (
    <section
      ref={panel}
      id="agent-chat"
      className="card chat"
      aria-label="Chat"
      tabIndex={-1}
      onKeyDown={(e) => {
        // The recording and player keys (P, M, Space) are not for the chat.
        if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
        if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) onClose();
      }}
    >
      <div className="card-title">
        <strong className="grow">chat{agent ? ` · ${agent.name}` : ''}</strong>
        {connected && (
          <button
            type="button"
            className="btn btn-sm"
            title="Stops a running reply. Your chats stay."
            onClick={() => {
              setListOpen(false);
              void agentChat.disconnect();
            }}
          >
            {s.disconnecting ? 'Disconnecting…' : 'Disconnect'}
          </button>
        )}
        <button type="button" className="btn btn-sm" aria-label="Close chat" title="Close (Esc)" onClick={onClose}>
          ×
        </button>
      </div>
      {agent ? (
        <>
          <div className="chat-tools">
            <strong className="chat-name" title={titleOf(s)}>{list ? 'Your chats' : titleOf(s)}</strong>
            <button type="button" className="btn btn-sm" aria-expanded={list} onClick={() => setListOpen(!list)}>
              Chats ({s.chats.length})
            </button>
            {agent.usable && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setListOpen(false);
                  agentChat.newChat();
                  panel.current?.querySelector('textarea')?.focus();
                }}
              >
                New chat
              </button>
            )}
          </div>
          {list ? <ChatList s={s} onOpen={() => setListOpen(false)} /> : <Conversation s={s} agent={agent} askLook={connected !== null && canLook && s.status?.switches?.look === null} />}
        </>
      ) : (
        <div className="chat-body">
          <Setup s={s} />
        </div>
      )}
    </section>
  );
}

function titleOf(s: ChatState): string {
  return s.chats.find((c) => c.id === s.chatId)?.title || (s.chatId ? 'Chat' : 'New chat');
}

/** Before there is a connected agent: what is missing, and what to do. */
function Setup({ s }: { s: ChatState }): React.JSX.Element {
  const { recordingState, txStage, summarizing } = useApp();
  if (s.phase === 'no-core') {
    return isDesktopApp() ? (
      <p className="warn">Chat needs the app's background part, and it did not start. Close the app and open it again.</p>
    ) : (
      <p className="warn">Chat needs the desktop app. It talks to an agent installed on your computer, and a browser cannot reach it.</p>
    );
  }
  if (s.phase === 'old-core') {
    if (s.restart === 'still-old') {
      return <p className="warn">The background part is still too old for chat. Update the app, then open Chat again.</p>;
    }
    const busy = !['IDLE', 'COMPLETED'].includes(recordingState) || Object.keys({ ...txStage, ...summarizing }).length > 0;
    const working = s.restart === 'working';
    return (
      <>
        <h3>Restart needed</h3>
        <p>
          The part of the app that works in the background is from an older version and does not know chat yet. A restart
          takes a few seconds. Your recordings and transcripts stay as they are.
        </p>
        {s.restart === 'busy' && (
          <p className="warn" role="status">
            It is busy now. Wait until the recording, transcription, summary or download is finished, then try again.
          </p>
        )}
        {s.error && <p className="error" role="alert">{s.error}</p>}
        <div className="btn-row">
          <button type="button" className="btn btn-primary" data-autofocus onClick={() => void agentChat.restartCore(busy)}>
            {working ? 'Restarting…' : 'Restart background part'}
          </button>
        </div>
      </>
    );
  }
  if (s.phase === 'error') {
    return (
      <>
        <p className="error" role="alert">{s.error}</p>
        <div className="btn-row"><CheckAgain s={s} /></div>
      </>
    );
  }
  if (s.phase !== 'ready') {
    return (
      <p className="chat-status" role="status">
        <span className="spinner" aria-hidden="true" /> Looking for your agent…
      </p>
    );
  }
  return (
    <>
      <h3>Chat with your own agent</h3>
      {s.note && <p className="warn" role="status">{s.note}</p>}
      <p className="muted">Uses the agent you already have on this computer, with your own account.</p>
      {s.status?.agents.map((a) => (
        <div key={a.id} className="chat-agent">
          <strong>
            {a.usable ? '[x]' : '[!]'} {a.name}
          </strong>
          {a.version && <span className="muted small"> {a.version}</span>}
          <div role="status">
            {a.usable ? <p>{a.notice}{lookText(a.name, lookNotice(s.status))}</p> : <p>{a.help ?? 'It cannot be used for chat.'}</p>}
          </div>
          <div className="btn-row">
            {a.usable ? (
              <button type="button" className="btn btn-primary" data-autofocus onClick={() => void agentChat.connect(a.id)}>
                {s.connecting ? 'Connecting…' : `Connect ${a.name}`}
              </button>
            ) : (
              <AgentHelp s={s} agent={a} />
            )}
          </div>
        </div>
      ))}
      {s.error && <p className="error" role="alert">{s.error}</p>}
    </>
  );
}

function AgentHelp({ s, agent }: { s: ChatState; agent: AgentInfo }): React.JSX.Element {
  const { helpUrl } = agent;
  return (
    <>
      <CheckAgain s={s} />
      {helpUrl && (
        <button type="button" className="btn" onClick={() => void openExternalUrl(helpUrl)}>
          {isBlocked(agent) ? 'More about this ↗' : 'How to install ↗'}
        </button>
      )}
    </>
  );
}

function CheckAgain({ s }: { s: ChatState }): React.JSX.Element {
  return (
    <button type="button" className="btn btn-primary" data-autofocus onClick={() => !s.checking && void agentChat.refresh()}>
      {s.checking ? 'Checking…' : 'Check again'}
    </button>
  );
}

function ChatList({ s, onOpen }: { s: ChatState; onOpen: () => void }): React.JSX.Element {
  return (
    <div className="chat-body">
      {s.note && <p className="warn" role="status">{s.note}</p>}
      {s.error && <p className="error" role="alert">{s.error}</p>}
      {s.chats.length === 0 && <p className="muted">No chats yet.</p>}
      <ul className="chat-list">
        {s.chats.map((c, i) => (
          <li key={c.id}>
            <button
              type="button"
              className="chat-open"
              aria-current={c.id === s.chatId || undefined}
              data-autofocus={i === 0 || undefined}
              onClick={() => {
                onOpen();
                void agentChat.openChat(c.id);
              }}
            >
              <strong>{c.title || 'Chat'}</strong>
              <span className="muted small">
                {c.id === s.running && !s.lost ? '[~] writing…' : new Date(c.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
              </span>
            </button>
            <ConfirmButton
              className="btn btn-sm btn-danger"
              prompt="Delete this chat for good?"
              confirmLabel="Delete chat"
              onConfirm={() => void agentChat.remove(c.id)}
            >
              Delete<span className="sr-only"> {c.title}</span>
            </ConfirmButton>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Conversation({ s, agent, askLook }: { s: ChatState; agent: AgentInfo; askLook: boolean }): React.JSX.Element {
  const log = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const permission = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const size = useRef('');
  const place = useRef<Place | null>(null);
  const messages = s.chat?.messages ?? [];
  const last = messages[messages.length - 1];
  // Not while the core cannot be reached: the error says so.
  const running = s.lost ? null : s.running;
  const writing = running !== null && running === s.chatId;

  // Above the messages of a chat nobody would find the look question: there a
  // line that stays in sight asks, and this is the chat in which its text was opened.
  const [asking, setAsking] = useState<string | null>(null);
  const reading = askLook && messages.length > 0 && asking === s.chatId;

  // Follow the reply, unless the user scrolled up to read.
  // A new chat starts with the notice: read it from the top.
  const follow = (): void => {
    const el = log.current;
    if (!el) return;
    if (atEnd.current && content.current?.querySelector('.chat-msg')) el.scrollTop = el.scrollHeight;
    size.current = sizeOf(el);
  };
  useEffect(() => {
    atEnd.current = true;
  }, [s.chatId]);
  useEffect(follow, [s.chat, writing]);
  // Also when the text or its place gets another size: a look, a font that
  // loads late, the window, a line above the message field.
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      const el = log.current!;
      if (!atEnd.current && place.current) returnTo(el, place.current);
      follow();
      place.current = placeIn(el);
    });
    observer.observe(log.current!);
    observer.observe(content.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    atEnd.current = !reading;
    if (reading) {
      log.current!.scrollTop = 0;
      place.current = null;
      permission.current?.focus({ preventScroll: true });
    } else follow();
  }, [reading]);

  // A growing reply read aloud word by word is noise: say that it started,
  // then read it once when it is complete.
  const [said, setSaid] = useState('');
  const wasWriting = useRef<string | null>(null);
  useEffect(() => {
    if (writing) setSaid(`${agent.name} is writing.`);
    else if (wasWriting.current && wasWriting.current === s.chatId && last?.role === 'agent' && last.state !== 'streaming') {
      setSaid(last.state === 'done' ? `${agent.name}: ${last.text}` : `${stateText(last)} ${last.text}`);
    } else setSaid('');
    wasWriting.current = writing ? s.chatId : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [writing, s.chatId]);

  const send = (): void => {
    if (!agent.usable || !s.draft.trim() || s.running || s.sending || s.disconnecting) return;
    atEnd.current = true;
    setAsking(null);
    field.current?.focus();
    void agentChat.send();
  };

  return (
    <>
      {askLook && messages.length > 0 && (
        <div className="chat-ask" role="group" aria-label="Look changes">
          <span className="grow">Let {agent.name} change the look?</span>
          <button type="button" className="btn btn-sm" aria-expanded={reading} onClick={() => setAsking(reading ? null : s.chatId)}>
            {reading ? 'Later' : 'Read more'}
          </button>
        </div>
      )}
      <div
        ref={log}
        className="chat-body"
        role="log"
        aria-label="Messages"
        aria-live="off"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          // After a change of size this is not the user: the observer keeps the place.
          if (size.current !== sizeOf(el)) return;
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          place.current = placeIn(el);
        }}
      >
        <div ref={content} className="chat-content">
          {s.note && <p className="warn" role="status">{s.note}</p>}
          {s.chatId && !s.chat && !s.error && (
            <p className="chat-status"><span className="spinner" aria-hidden="true" /> Loading the chat…</p>
          )}
          {/* In the part that scrolls, or it would push "Send" out of a low window; first, so that it is seen in a new chat. */}
          {askLook && (messages.length === 0 || reading) && (
            <div ref={permission} tabIndex={-1} className="warn look-permission" role="group" aria-label="Allow look changes">
              <p>{lookNoticeText(agent.name)} {LOOK_SENT}</p>
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    field.current?.focus();
                    void agentChat.allowLookChanges();
                  }}
                >
                  Allow look changes
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  title="Stays off. You can switch it on in Settings, Chat."
                  onClick={() => {
                    field.current?.focus();
                    void agentChat.refuseLookChanges();
                  }}
                >
                  No
                </button>
              </div>
            </div>
          )}
          {messages.length === 0 && (!s.chatId || s.chat) && !agent.usable && <p className="muted">No messages yet.</p>}
          {messages.length === 0 && (!s.chatId || s.chat) && agent.usable && (
            <>
              <h3>Write to {agent.name}</h3>
              <p>{agent.notice}{askLook ? '' : lookText(agent.name, lookNotice(s.status))}</p>
            </>
          )}
          {messages.map((m) => (
            <Message key={m.id} role={m.role} text={m.text} state={m.state} error={m.error} actions={m.actions} name={agent.name} />
          ))}
        </div>
      </div>
      <p className="sr-only" role="status">{said}</p>
      <div className="chat-foot">
        {s.error && (
          <div className="chat-status" role="alert">
            <span className="error grow">{s.error}</span>
            {/* An agent that cannot be used brings its own, below. */}
            {agent.usable && (
              <button type="button" className="btn btn-sm" onClick={() => !s.checking && void agentChat.refresh()}>
                {s.checking ? 'Checking…' : 'Check again'}
              </button>
            )}
          </div>
        )}
        {writing && (
          <div className="chat-status">
            <span className="spinner" aria-hidden="true" />
            <span className="grow">{agent.name} is writing…</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                field.current?.focus();
                void agentChat.stop();
              }}
            >
              {s.stopping ? 'Stopping…' : '■ Stop'}
            </button>
          </div>
        )}
        {running && !writing && (
          <div className="chat-status">
            <span className="grow">{agent.name} is writing in another chat. One reply at a time.</span>
            <button type="button" className="btn btn-sm" onClick={() => void agentChat.openChat(running)}>
              Open it
            </button>
          </div>
        )}
        {!agent.usable && (
          <>
            <p className="warn" role="alert">{agent.help ?? `${agent.name} cannot be used for chat.`}</p>
            <div className="btn-row"><AgentHelp s={s} agent={agent} /></div>
          </>
        )}
        {/* What was written stays, also when it cannot be sent. */}
        {(agent.usable || s.draft) && (
          <textarea
            ref={field}
            data-autofocus={agent.usable || undefined}
            aria-label="Message"
            aria-describedby={agent.usable ? 'chat-hint' : undefined}
            readOnly={!agent.usable}
            placeholder="Write a message"
            dir="auto"
            rows={3}
            value={s.draft}
            onChange={(e) => agentChat.setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              send();
            }}
          />
        )}
        {agent.usable && (
          <div className="chat-send">
            <span id="chat-hint" className="muted small">
              {/* Without "(via <agent>)": the name is in the title. */}
              {agent.destination ? `Goes to ${agent.destination.replace(/ \(.*\)$/, '')}. ` : ''}Shift+Enter: new line
            </span>
            <button type="button" className="btn btn-primary" disabled={!s.draft.trim() || s.running !== null || s.sending || s.disconnecting} onClick={send}>
              {s.sending ? 'Sending…' : 'Send'}
            </button>
          </div>
        )}
      </div>
    </>
  );
}

/** Changes when the messages or their place get another size. */
const sizeOf = (el: HTMLElement): string => `${el.scrollHeight} ${el.clientHeight}`;

/** What somebody who scrolled up reads: the message at the upper edge, and how much of it is above. */
type Place = { message: Element; above: number; text: string | null };
function placeIn(el: HTMLElement): Place | null {
  const top = el.getBoundingClientRect().top;
  const message = el.scrollTop > 0 && [...el.querySelectorAll('.chat-msg')].find((m) => m.getBoundingClientRect().bottom > top);
  if (!message) return null;
  const box = message.getBoundingClientRect();
  return { message, above: (top - box.top) / box.height, text: message.textContent };
}
function returnTo(el: HTMLElement, { message, above, text }: Place): void {
  // A reply that grows below what is read moves nothing.
  if (!message.isConnected || message.textContent !== text) return;
  const box = message.getBoundingClientRect();
  el.scrollTop += box.top + above * box.height - el.getBoundingClientRect().top;
}

function stateText(m: Pick<ChatMessage, 'state' | 'error'>): string {
  if (m.state === 'stopped') return 'Stopped.';
  return m.state === 'failed' ? `Failed. ${m.error ?? ''}`.trim() : '';
}

/** Plain text on purpose: a reply cannot bring links, pictures or HTML into the app. */
const Message = memo(function Message({
  role, text, state, error, actions, name,
}: Pick<ChatMessage, 'role' | 'text' | 'state' | 'error' | 'actions'> & { name: string }): React.JSX.Element {
  const end = stateText({ state, error });
  return (
    <div className={`chat-msg is-${role}`}>
      <strong className="small">{role === 'user' ? 'You' : name}</strong>
      <div className="pre-wrap" dir="auto">{text || (state === 'streaming' ? '…' : '')}</div>
      {actions?.map((action) => <ActionLine key={action.id} action={action} />)}
      {end && <p className={`small ${state === 'failed' ? 'error' : 'muted'}`}>[!] {end}</p>}
    </div>
  );
});

function ActionLine({ action }: { action: AgentAction }): React.JSX.Element {
  return (
    <div className={`chat-action is-${action.status}`} role="status">
      <span>{action.text}</span>
      {action.undoable && action.status === 'done' && <button type="button" className="btn btn-sm" onClick={() => void agentChat.undoAction(action)}>Undo</button>}
    </div>
  );
}
