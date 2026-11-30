import { Fragment, type JSX, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { AgentProgress } from './AgentProgress';
import type { ChatTurns, Turn } from './chatTurns';
import { Markdown } from './Markdown';

// The code pane's Chat tab (#42): ask Claude about one diagram node. Shows the node's stored
// thread, then one question at a time: progress with Stop, then the Markdown answer, or the
// error with Retry. The question belongs to the session (`chat`), so it keeps running when the
// tab goes away; Stop aborts it, which cancels the agent. Clear deletes the thread; a divider
// marks where the PR head moved between two turns (#44).

export function NodeChat({
  nodeId,
  label,
  chat,
}: {
  nodeId: string;
  label: string;
  chat: ChatTurns;
}): JSX.Element {
  const { turns, head, loading, loadError, asking } = chat.thread(nodeId);
  const [clearError, setClearError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const busy = asking?.kind === 'loading'; // one question at a time (#43)
  const { open } = chat;

  useEffect(() => open(nodeId), [open, nodeId]);

  const clear = () => {
    setClearError(null);
    chat.clear(nodeId).catch((e: unknown) => setClearError(errorMessage(e)));
  };

  const stop = () => {
    if (asking) setText(asking.question);
    chat.stop(nodeId);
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
          <button type="button" onClick={() => chat.send(nodeId, asking.question)}>
            Retry
          </button>
        </div>
      )}
      <form
        className="node-chat-form"
        onSubmit={(e) => {
          e.preventDefault();
          const question = text.trim();
          if (question === '' || busy || loading) return;
          setText('');
          chat.send(nodeId, question);
        }}
      >
        <textarea
          aria-label={`Ask about ${label}`}
          placeholder="What it does, how it talks to its neighbours, what could break…"
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" disabled={busy || loading || text.trim() === ''}>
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

const NEW_COMMITS = 'New commits since this message';
