import { type JSX, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { AgentProgress } from './AgentProgress';
import { type AgentStep, type LineRange, streamAnswer } from './api';
import { languageOf, Markdown } from './Markdown';

// "Explain this code" (#25): asks the server to explain the selected head lines and shows the
// progress, then the Markdown answer. Unmounting (the user dismissed it) aborts the request,
// which cancels the agent on the server.

const where = (path: string, r: LineRange) => {
  const lines = r.line === r.endLine ? String(r.line) : `${r.line}-${r.endLine}`;
  return `${path}:${lines}`;
};

export function ExplainPanel({
  sessionId,
  path,
  range,
  onClose,
}: {
  sessionId: number;
  path: string;
  range: LineRange;
  onClose: () => void;
}): JSX.Element {
  type State =
    | { kind: 'loading'; step: 'starting' | AgentStep; startedAt: number }
    | { kind: 'done'; explanation: string }
    | { kind: 'error'; message: string };
  const [state, setState] = useState<State>({
    kind: 'loading',
    step: 'starting',
    startedAt: Date.now(),
  });
  const [attempt, setAttempt] = useState(0);
  const { line, endLine } = range;

  useEffect(() => {
    const abort = new AbortController();
    setState({ kind: 'loading', step: 'starting', startedAt: Date.now() });
    streamAnswer(`/api/sessions/${sessionId}/explain`, { path, line, endLine }, 'explanation', {
      signal: abort.signal,
      onStep: (step) => setState((prev) => (prev.kind === 'loading' ? { ...prev, step } : prev)),
    }).then(
      (explanation) => setState({ kind: 'done', explanation }),
      (e: unknown) => {
        if (!abort.signal.aborted) setState({ kind: 'error', message: errorMessage(e) });
      },
    );
    return () => abort.abort();
  }, [sessionId, path, line, endLine, attempt]);

  const label = where(path, range);
  return (
    <div
      role="dialog"
      aria-label={`Explanation of ${label}`}
      className="explain-panel"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault(); // so the code pane doesn't close too
        e.stopPropagation();
        onClose();
      }}
    >
      <div className="explain-head">
        <span className="explain-title">
          <span>
            Explain <code>{where(path.slice(path.lastIndexOf('/') + 1), range)}</code>
          </span>
          <span className="explain-path faint truncate" title={path}>
            {path}
          </span>
        </span>
        <button
          type="button"
          className="btn-subtle explain-close"
          aria-label="Close explanation"
          title="Close (Esc)"
          onClick={onClose}
        >
          ✕
        </button>
      </div>
      <div className="explain-body">
        {state.kind === 'loading' && (
          <AgentProgress step={state.step} startedAt={state.startedAt} />
        )}
        {state.kind === 'error' && (
          <div role="alert" className="explain-error">
            <p>
              Could not explain {label}: {state.message}
            </p>
            <button type="button" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </button>
          </div>
        )}
        {state.kind === 'done' && (
          <Markdown language={languageOf(path)}>{state.explanation}</Markdown>
        )}
      </div>
    </div>
  );
}
