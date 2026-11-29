import { type JSX, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { type LineRange, parseApiJson, request } from './api';
import { languageOf, Markdown } from './Markdown';
import { Spinner } from './Spinner';
import { minSec, useElapsed } from './useElapsed';

// "Explain this code" (#25): asks the server to explain the selected head lines and shows the
// progress, then the Markdown answer. Unmounting (the user dismissed it) aborts the request,
// which cancels the agent on the server.

type State =
  | { kind: 'loading'; step: 'starting' | 'waiting' | 'queued' | 'working'; startedAt: number }
  | { kind: 'done'; explanation: string }
  | { kind: 'error'; message: string };

const STEPS = {
  starting: 'Sending',
  waiting: 'Starting the agent',
  queued: 'Waiting for a free agent slot (5 agents are running)',
  working: 'Claude is reading the code',
};

const where = (path: string, r: LineRange) => {
  const lines = r.line === r.endLine ? String(r.line) : `${r.line}-${r.endLine}`;
  return `${path}:${lines}`;
};

// One line of the server's NDJSON answer.
interface ExplainMessage {
  step?: 'waiting' | 'queued' | 'working';
  explanation?: string;
  error?: string;
}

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
    explain(sessionId, path, { line, endLine }, abort.signal, setState).catch((e: unknown) => {
      if (!abort.signal.aborted) setState({ kind: 'error', message: errorMessage(e) });
    });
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
        {state.kind === 'loading' && <Progress step={state.step} startedAt={state.startedAt} />}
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

function Progress({ step, startedAt }: { step: keyof typeof STEPS; startedAt: number }) {
  const s = useElapsed(startedAt) ?? 0; // never null: there is a start
  return (
    <p role="status" className="explain-progress">
      <Spinner /> {STEPS[step]}… <span className="faint">{minSec(s)}</span>
    </p>
  );
}

// POSTs the request and reads the NDJSON stream: `{step}` lines, then `{explanation}` or `{error}`.
async function explain(
  sessionId: number,
  path: string,
  range: LineRange,
  signal: AbortSignal,
  setState: (s: State | ((prev: State) => State)) => void,
) {
  const res = await request(`/api/sessions/${sessionId}/explain`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path, line: range.line, endLine: range.endLine }),
    signal,
  });
  if (!res.body) throw new Error('The server sent no response');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const msg = parseApiJson<ExplainMessage>(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      if (msg.error !== undefined) throw new Error(msg.error);
      if (msg.explanation !== undefined) {
        setState({ kind: 'done', explanation: msg.explanation });
        return;
      }
      const step = msg.step;
      if (step === undefined) continue;
      setState((prev) => (prev.kind === 'loading' ? { ...prev, step } : prev));
    }
    if (done) throw new Error('The server ended the response without an answer');
  }
}
