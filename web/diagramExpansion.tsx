import { type JSX, useCallback, useEffect, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { type Diagram, type DiagramNode, postJson, type SessionDiagram } from './api';
import { Spinner } from './Spinner';
import { minSec, useElapsed } from './useElapsed';

export interface Expansion {
  pending: { node: DiagramNode; startedAt: string; abort: AbortController } | null;
  failed: { node: DiagramNode; error: string } | null;
  start: (node: DiagramNode) => void;
  cancel: () => void;
  dismiss: () => void;
}

// One node expansion at a time: a long request to a small agent run (server cancels it if
// the request is aborted).
export function useExpansion(sessionId: number, onGraph: (graph: Diagram) => void): Expansion {
  const [pending, setPending] = useState<Expansion['pending']>(null);
  const [failed, setFailed] = useState<Expansion['failed']>(null);
  const onGraphRef = useRef(onGraph);
  onGraphRef.current = onGraph;
  const live = useRef(pending);
  live.current = pending;
  useEffect(() => () => live.current?.abort.abort(), []);

  const expand = useCallback(
    async (node: DiagramNode) => {
      if (live.current) return;
      const abort = new AbortController();
      setFailed(null);
      setPending({ node, startedAt: new Date().toISOString(), abort });
      try {
        const data = await postJson<SessionDiagram>(
          `/api/sessions/${sessionId}/diagram/expand`,
          { nodeId: node.id },
          { signal: abort.signal },
        );
        onGraphRef.current(data.graph);
      } catch (e) {
        if (!abort.signal.aborted) setFailed({ node, error: errorMessage(e) });
      } finally {
        setPending((p) => (p?.abort === abort ? null : p));
      }
    },
    [sessionId],
  );
  // Stable (it reads only refs), so the canvas keeps its nodes across renders. `expand` handles
  // its own failures.
  const start = useCallback(
    (node: DiagramNode) => {
      void expand(node);
    },
    [expand],
  );

  return {
    pending,
    failed,
    start,
    cancel: () => pending?.abort.abort(),
    dismiss: () => setFailed(null),
  };
}

// The toast while a node expands (with Cancel), or when it could not.
export function ExpansionStatus({ expansion }: { expansion: Expansion }): JSX.Element | null {
  const secs = useElapsed(expansion.pending?.startedAt);
  const elapsed = secs === null ? null : minSec(secs);
  if (expansion.pending) {
    return (
      <div role="status" className="diagram-toast">
        <Spinner /> Finding neighbours of {expansion.pending.node.label}
        <span className="faint">{elapsed}</span>
        <button className="btn-subtle" onClick={expansion.cancel}>
          Cancel
        </button>
      </div>
    );
  }
  if (expansion.failed) {
    return (
      <div role="alert" className="diagram-toast">
        Could not expand {expansion.failed.node.label}: {expansion.failed.error}
        <button className="btn-subtle" onClick={expansion.dismiss}>
          Dismiss
        </button>
      </div>
    );
  }
  return null;
}
