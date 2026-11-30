import { type JSX, useEffect, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { AgentProgress } from './AgentProgress';
import { type AgentStep, type ChatTurn, getJson, streamAnswer } from './api';
import { Markdown } from './Markdown';

// The code pane's Chat tab (#42): ask Claude about one diagram node. Shows the node's stored
// thread, then one question at a time: progress with Stop, then the Markdown answer, or the
// error with Retry. Stop, or the tab going away, aborts the request, which cancels the agent.

type Turn = Pick<ChatTurn, 'role' | 'text'>;

export function NodeChat({
  sessionId,
  nodeId,
  label,
}: {
  sessionId: number;
  nodeId: string;
  label: string;
}): JSX.Element {
  type Asking =
    | { kind: 'loading'; question: string; step: 'starting' | AgentStep; startedAt: number }
    | { kind: 'error'; question: string; message: string };
  const [turns, setTurns] = useState<Turn[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [text, setText] = useState('');
  const running = useRef<AbortController | null>(null);
  const busy = asking?.kind === 'loading'; // one question at a time (#43)

  useEffect(() => {
    let live = true;
    setTurns([]);
    setLoadError(null);
    getJson<{ turns: ChatTurn[] }>(
      `/api/sessions/${sessionId}/diagram/chat/${encodeURIComponent(nodeId)}`,
    ).then(
      (thread) => live && setTurns(thread.turns),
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
          { role: 'user', text: question },
          { role: 'assistant', text: answer },
        ]);
        setAsking(null);
      },
      (e: unknown) => {
        if (!abort.signal.aborted) setAsking({ kind: 'error', question, message: errorMessage(e) });
      },
    );
  };

  const stop = () => {
    running.current?.abort();
    if (asking) setText(asking.question);
    setAsking(null);
  };

  return (
    <div className="node-chat">
      <ol className="node-chat-turns" aria-label={`Chat about ${label}`}>
        {turns.map((t, i) => (
          <ChatBubble key={i} turn={t} />
        ))}
        {asking && <ChatBubble turn={{ role: 'user', text: asking.question }} />}
      </ol>
      {loadError !== null && (
        <p role="alert" className="node-chat-error">
          Could not load the chat: {loadError}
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
