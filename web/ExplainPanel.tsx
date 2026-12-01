import { type JSX, useEffect, useMemo, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { AgentProgress } from './AgentProgress';
import {
  type AgentStep,
  type ExplainAnswer,
  type ExplainSymbol,
  type LineRange,
  streamReply,
} from './api';
import { languageOf, Markdown, type MarkdownJump } from './Markdown';

// "Explain this code" (#25): asks the server to explain the selected head lines and shows the
// progress, then the Markdown answer. Unmounting (the user dismissed it) aborts the request,
// which cancels the agent on the server. With `jump`, the answer's `path:line` references follow
// to the code (#67) and close the popover; there is no "click again to close the code" here.
// So do inline code spans naming one of the answer's explain symbols (#69).

export const where = (path: string, r: LineRange): string => {
  const lines = r.line === r.endLine ? String(r.line) : `${r.line}-${r.endLine}`;
  return `${path}:${lines}`;
};

// D5: a span and a symbol name match ignoring one trailing `()` on either; the first listed wins.
const bare = (name: string) => (name.endsWith('()') ? name.slice(0, -2) : name);
function symbolResolver(symbols: ExplainSymbol[]) {
  const byName = new Map<string, ExplainSymbol>();
  for (const s of symbols) if (!byName.has(bare(s.name))) byName.set(bare(s.name), s);
  return (text: string) => {
    const s = byName.get(bare(text));
    return s && { file: s.path, line: s.line };
  };
}

export function ExplainPanel({
  sessionId,
  path,
  range,
  onClose,
  jump,
}: {
  sessionId: number;
  path: string;
  range: LineRange;
  onClose: () => void;
  jump?: Pick<MarkdownJump, 'canJump' | 'jumpTo'> | undefined;
}): JSX.Element {
  type State =
    | { kind: 'loading'; step: 'starting' | AgentStep; startedAt: number }
    | ({ kind: 'done' } & ExplainAnswer)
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
    streamReply<ExplainAnswer>(
      `/api/sessions/${sessionId}/explain`,
      { path, line, endLine },
      'explanation',
      {
        signal: abort.signal,
        onStep: (step) => setState((prev) => (prev.kind === 'loading' ? { ...prev, step } : prev)),
      },
    ).then(
      ({ explanation, symbols }) => setState({ kind: 'done', explanation, symbols }),
      (e: unknown) => {
        if (!abort.signal.aborted) setState({ kind: 'error', message: errorMessage(e) });
      },
    );
    return () => abort.abort();
  }, [sessionId, path, line, endLine, attempt]);

  const symbols = state.kind === 'done' ? state.symbols : undefined;
  const follow = useMemo(
    () =>
      jump && {
        canJump: jump.canJump,
        jumpTo: (file: string, to: number) => {
          jump.jumpTo(file, to);
          onClose();
        },
        ...(symbols && { resolve: symbolResolver(symbols) }),
      },
    [jump, onClose, symbols],
  );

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
          <Markdown language={languageOf(path)} jump={follow}>
            {state.explanation}
          </Markdown>
        )}
      </div>
    </div>
  );
}
