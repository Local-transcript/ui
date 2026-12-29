import { useEffect, useState, useSyncExternalStore } from 'react';
import { agentChat, lookNotice } from '../agent-chat';
import { LOOK_SENT } from './ChatPanel.tsx';

/** Settings, Chat: may the agent change the look? The state is the core's, shared with the Chat panel. */
export function ChatSettings(): React.JSX.Element {
  const s = useSyncExternalStore(agentChat.subscribe, agentChat.get);
  const [failure, setFailure] = useState<{ message: string; known: boolean } | null>(null);

  const check = async (): Promise<void> => {
    setFailure(null);
    if (!(await agentChat.check())) setFailure({ message: agentChat.get().error ?? '', known: false });
  };
  useEffect(() => void check(), []);
  const change = async (on: boolean): Promise<void> => {
    setFailure(null);
    setFailure(await agentChat.setLookChanges(on));
  };

  const known = s.phase === 'ready' && failure?.known !== false;
  const on = s.status?.switches?.look === true;
  const waiting = s.phase === 'idle' || s.phase === 'loading';
  const connected = s.status?.agents.find((a) => a.id === s.status?.connected);
  const agentName = connected?.name ?? 'your agent';
  return (
    <section className="card" aria-label="Look changes">
      <div className="model-title"><strong>Look changes</strong></div>
      {known && lookNotice(s.status) !== 'none' && (
        <>
          <label className="set-row">
            <span className="grow"><b>Let {connected ? connected.name : 'your agent'} change the look</b></span>
            <input
              type="checkbox"
              aria-label={`Let ${connected ? connected.name : 'your agent'} change the look`}
              aria-describedby="look-changes-text"
              checked={on}
              aria-disabled={s.switching || undefined}
              onChange={(e) => void change(e.target.checked)}
            />
          </label>
          <p id="look-changes-text" className="muted">
            Switched on, {agentName} can change how this app looks: colours, corners, fonts and similar. You can undo each
            change. {LOOK_SENT} It still cannot start recordings, read your meetings or calendar, run commands, open files
            or use the web. Switched off, your saved looks and the look you have now stay as they are.
          </p>
        </>
      )}
      <p className="muted small mb-0" role="status">
        {s.switching ? 'Saving…' : waiting ? 'Asking the background part of the app…' : ''}
      </p>
      {failure && <p className="error" role="alert">{failure.known ? `Not changed: ${failure.message}` : failure.message}</p>}
      {!known && !waiting && (
        <div className="btn-row">
          <button type="button" className="btn" onClick={() => !s.checking && void check()}>{s.checking ? 'Checking…' : 'Check again'}</button>
        </div>
      )}
    </section>
  );
}
