import { Fragment, type JSX, useEffect, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { AgentProgress } from './AgentProgress';
import { type AgentStep, type ChatTurn, del, getJson, streamAnswer } from './api';
import { Markdown } from './Markdown';

// The code pane's Chat tab (#42): ask Claude about one diagram node. Shows the node's stored
// thread, then one question at a time: progress with Stop, then the Markdown answer, or the
// error with Retry. Stop, or the tab going away, aborts the request, which cancels the agent.
// Clear deletes the thread; a divider marks where the PR head moved between two turns (#44).

type Turn = Pick<ChatTurn, 'role' | 'text' | 'headSha'>;

export function NodeChat({
  sessionId,
  nodeId,
  label,
  onThreadChange,
}: {
  sessionId: number;
  nodeId: string;
  label: string;
  onThreadChange: (has: boolean) => void; // an answer was stored (true) or the thread cleared
}): JSX.Element {
  type Asking =
    | { kind: 'loading'; question: string; step: 'starting' | AgentStep; startedAt: number }
    | { kind: 'error'; question: string; message: string };
  const [turns, setTurns] = useState<Turn[]>([]);
  const [head, setHead] = useState(''); // the session head new turns run against
  const [loadError, setLoadError] = useState<string | null>(null);
  const [clearError, setClearError] = useState<string | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [text, setText] = useState('');
  const running = useRef<AbortController | null>(null);
  const busy = asking?.kind === 'loading'; // one question at a time (#43)

  useEffect(() => {
    let live = true;
    setTurns([]);
    setLoadError(null);
    getJson<{ turns: ChatTurn[]; headSha: string }>(threadUrl(sessionId, nodeId)).then(
      (thread) => {
        if (!live) return;
        setTurns(thread.turns);
        setHead(thread.headSha);
      },
      (e: unknown) => live && setLoadError(errorMessage(e)),
    );
    return () => {
      live = false;
      running.current?.abort();
    };
  }, [sessionId, nodeId]);

  const send = (question: string) => {
    const abort = new AbortController();
    running.current = abort;
    setAsking({ kind: 'loading', question, step: 'starting', startedAt: Date.now() });
    streamAnswer(
      `/api/sessions/${sessionId}/diagram/chat`,
      { nodeId, message: question },
      'answer',
      {
        signal: abort.signal,
        onStep: (step) => setAsking((a) => (a?.kind === 'loading' ? { ...a, step } : a)),
      },
    ).then(
      (answer) => {
        setTurns((t) => [
          ...t,
          { role: 'user', text: question, headSha: head },
          { role: 'assistant', text: answer, headSha: head },
        ]);
        setAsking(null);
        onThreadChange(true);
      },
      (e: unknown) => {
        if (!abort.signal.aborted) setAsking({ kind: 'error', question, message: errorMessage(e) });
      },
    );
  };

  const clear = () => {
    setClearError(null);
    del(threadUrl(sessionId, nodeId)).then(
      () => {
        setTurns([]);
        setAsking(null); // a failed question goes too: Clear starts over
        onThreadChange(false);
      },
      (e: unknown) => setClearError(errorMessage(e)),
    );
  };

  const stop = () => {
    running.current?.abort();
    if (asking) setText(asking.question);
    setAsking(null);
  };

  // The question being asked shows as the thread's next turn, on the current head.
  const shown = asking
    ? [...turns, { role: 'user', text: asking.question, headSha: head } as const]
    : turns;

  return (
    <div className="node-chat">
      <ol className="node-chat-turns" aria-label={`Chat about ${label}`}>
        {shown.map((t, i) => (
          <Fragment key={i}>
            {i > 0 && t.headSha !== shown[i - 1]?.headSha && (
              <li role="separator" aria-label={NEW_COMMITS} className="node-chat-divider">
                {NEW_COMMITS}
              </li>
            )}
            <ChatBubble turn={t} />
          </Fragment>
        ))}
      </ol>
      {loadError !== null && (
        <p role="alert" className="node-chat-error">
          Could not load the chat: {loadError}
        </p>
      )}
      {clearError !== null && (
        <p role="alert" className="node-chat-error">
          Could not clear the chat: {clearError}
        </p>
      )}
      {asking?.kind === 'loading' && (
        <div className="node-chat-progress">
          <AgentProgress step={asking.step} startedAt={asking.startedAt} />
          <button type="button" onClick={stop}>
            Stop
          </button>
        </div>
      )}
      {asking?.kind === 'error' && (
        <div role="alert" className="node-chat-error">
          <p>Could not answer: {asking.message}</p>
          <button type="button" onClick={() => send(asking.question)}>
            Retry
          </button>
        </div>
      )}
      <form
        className="node-chat-form"
        onSubmit={(e) => {
          e.preventDefault();
          const question = text.trim();
          if (question === '' || busy) return;
          setText('');
          send(question);
        }}
      >
        <textarea
          aria-label={`Ask about ${label}`}
          placeholder="What it does, how it talks to its neighbours, what could break…"
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" disabled={busy || text.trim() === ''}>
          Send
        </button>
        <button type="button" onClick={clear} disabled={busy}>
          Clear
        </button>
      </form>
    </div>
  );
}

function ChatBubble({ turn }: { turn: Turn }) {
  return (
    <li className={`node-chat-turn ${turn.role}`}>
      {turn.role === 'assistant' ? <Markdown>{turn.text}</Markdown> : <p>{turn.text}</p>}
    </li>
  );
}

const threadUrl = (sessionId: number, nodeId: string) =>
  `/api/sessions/${sessionId}/diagram/chat/${encodeURIComponent(nodeId)}`;

const NEW_COMMITS = 'New commits since this message';
