import {
  type Dispatch,
  type JSX,
  lazy,
  type SetStateAction,
  Suspense,
  useEffect,
  useMemo,
  useState,
} from 'react';

import { errorMessage } from '../shared/errors';
import { type NodeFindings, nodeFindings } from '../shared/nodeFindings';
import {
  type AgentRun,
  type Diagram,
  type DiagramLayout,
  type DiagramNode,
  type Draft,
  type Finding,
  getJson,
  type SessionDiagram,
} from './api';
import { type Expansion, ExpansionStatus, useExpansion } from './diagramExpansion';
import { DiagramSteps } from './DiagramSteps';
import { RegenerateMapButton } from './RegenerateMapButton';
import { useSessionEvents } from './sessionEvents';
import { useSessionWords } from './sessionWords';
import { Spinner } from './Spinner';
import { type UserLayout, useUserLayout } from './userLayout';

// React Flow + ELK are big: load them only when there is a diagram to show.
const DiagramCanvas = lazy(() =>
  import('./DiagramCanvas').then((m) => ({ default: m.DiagramCanvas })),
);

// Main area (spec §4, §7): the Cartographer's map of this session. Follows the Cartographer's
// run over the session's SSE stream: progress while it maps, then the stored diagram.
// Clicking a node opens it (`onOpenNode`), its 💬 opens it on the Chat tab (`onChatNode`); each
// node can be expanded to pull in its neighbours.
// Nodes are marked with the reviewers' findings in their files (live from the same stream),
// minus `drafts` the user discarded or that were suppressed (#22); each finding opens its line
// (reviewFocus.tsx).
export function SystemDiagram({
  sessionId,
  openNodeId = null,
  onOpenNode,
  onChatNode,
  chatNodeIds,
  onChatNodeIds,
  drafts = [],
}: {
  sessionId: number;
  openNodeId?: string | null;
  onOpenNode?: (node: DiagramNode) => void;
  onChatNode?: (node: DiagramNode) => void;
  chatNodeIds?: ReadonlySet<string>; // nodes with a chat thread: their 💬 shows a dot (#45)
  onChatNodeIds?: (ids: ReadonlySet<string>) => void; // the list loaded with each map
  drafts?: Draft[];
}): JSX.Element {
  const { runs: latest } = useSessionEvents(sessionId);
  const words = useSessionWords();
  const runs = useMemo(() => latest ?? [], [latest]);
  // undefined = not connected yet; null = the Cartographer hasn't run in this session.
  const run =
    latest === null ? undefined : (runs.find((r) => r.agentKey === 'cartographer') ?? null);
  const userLayout = useUserLayout(sessionId);
  const [diagram, setDiagram] = useStoredDiagram(
    sessionId,
    run?.status === 'done' ? run.id : null,
    userLayout.setLayout,
  );

  const expansion = useExpansion(sessionId, (graph) =>
    setDiagram((d) => (d?.graph ? { ...d, graph } : d)),
  );

  const graph = diagram?.graph;
  const findings = useMemo(
    () => nodeFindings(graph?.nodes ?? [], runs, drafts),
    [graph, runs, drafts],
  );

  useChatNodeIds(sessionId, graph, onChatNodeIds);

  const progress = mapProgress(run, diagram, words.touch);
  return (
    <section aria-label="System diagram" className="canvas diagram">
      <DiagramBar sessionId={sessionId} run={run} diagram={diagram} userLayout={userLayout} />
      <div className="diagram-body">
        {/* No progress to show: there is a graph with nodes to draw. */}
        {progress ??
          (graph && (
            <DiagramView
              graph={graph}
              findings={findings}
              userLayout={userLayout}
              expansion={expansion}
              openNodeId={openNodeId}
              onOpenNode={onOpenNode}
              onChatNode={onChatNode}
              chatNodeIds={chatNodeIds}
            />
          ))}
      </div>
    </section>
  );
}

// The drawn map, with the toasts about expanding a node and saving the layout.
function DiagramView({
  graph,
  findings,
  userLayout,
  expansion,
  openNodeId,
  onOpenNode,
  onChatNode,
  chatNodeIds,
}: {
  graph: Diagram;
  findings: Map<string, NodeFindings<Finding>>;
  userLayout: UserLayout;
  expansion: Expansion;
  openNodeId: string | null;
  onOpenNode: ((node: DiagramNode) => void) | undefined;
  onChatNode: ((node: DiagramNode) => void) | undefined;
  chatNodeIds: ReadonlySet<string> | undefined;
}): JSX.Element {
  return (
    <>
      <Suspense fallback={<DiagramSteps active={3} />}>
        <DiagramCanvas
          graph={graph}
          layout={userLayout.layout}
          onLayoutChange={userLayout.save}
          refitKey={userLayout.resets}
          findings={findings}
          loading={<DiagramSteps active={3} />}
          openNodeId={openNodeId}
          onOpen={onOpenNode}
          onExpand={expansion.start}
          onChat={onChatNode}
          chatNodeIds={chatNodeIds}
          expandingId={expansion.pending?.node.id ?? null}
        />
      </Suspense>
      <ExpansionStatus expansion={expansion} />
      {userLayout.error !== null && (
        <div role="alert" className="diagram-toast">
          {userLayout.error}
          <button className="btn-subtle" onClick={userLayout.dismiss}>
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}

// undefined = not connected yet; null = the Cartographer hasn't run in this session.
type CartographerRun = AgentRun | null | undefined;
interface StoredDiagram {
  runId: number;
  graph?: Diagram;
  stale?: boolean;
  error?: string;
}

// The nodes with a chat thread (#45), loaded again whenever the map changes (the server only
// lists nodes on the current map).
function useChatNodeIds(
  sessionId: number,
  graph: Diagram | undefined,
  onChatNodeIds: ((ids: ReadonlySet<string>) => void) | undefined,
) {
  useEffect(() => {
    if (!graph || !onChatNodeIds) return;
    let live = true;
    getJson<{ nodeIds: string[] }>(`/api/sessions/${sessionId}/diagram/chat`).then(
      ({ nodeIds }) => live && onChatNodeIds(new Set(nodeIds)),
      () => {
        // Ignored: the dots are a hint, and the map works without them.
      },
    );
    return () => {
      live = false;
    };
  }, [sessionId, graph, onChatNodeIds]);
}

// The stored diagram of the Cartographer's finished run (`doneRunId`), loaded again for each new
// run; its saved layout goes to `setLayout`.
function useStoredDiagram(
  sessionId: number,
  doneRunId: number | null,
  setLayout: (layout: DiagramLayout) => void,
): [StoredDiagram | null, Dispatch<SetStateAction<StoredDiagram | null>>] {
  const [diagram, setDiagram] = useState<StoredDiagram | null>(null);
  useEffect(() => {
    if (doneRunId === null) return;
    let current = true;
    setDiagram({ runId: doneRunId });
    getJson<SessionDiagram>(`/api/sessions/${sessionId}/diagram`).then(
      (d) => {
        if (!current) return;
        setDiagram({ runId: doneRunId, graph: d.graph, stale: d.stale });
        setLayout(d.layout);
      },
      (e: unknown) => {
        if (current) setDiagram({ runId: doneRunId, error: errorMessage(e) });
      },
    );
    return () => {
      current = false;
    };
  }, [sessionId, doneRunId, setLayout]);
  return [diagram, setDiagram];
}

// What the main area shows until there is a map to draw (null once there is): the Cartographer's
// progress, its failure, or why there is no map.
function mapProgress(
  run: CartographerRun,
  diagram: StoredDiagram | null,
  touch: string,
): JSX.Element | null {
  if (run === undefined) {
    return (
      <p role="status" className="diagram-message">
        <Spinner /> Loading the system diagram…
      </p>
    );
  }
  if (run === null) {
    return (
      <div className="empty-state diagram-message">
        <strong>No system diagram yet</strong>
        Start review in the Agents sidebar and the Cartographer will map the components {touch}.
      </div>
    );
  }
  if (run.status === 'error') {
    return (
      <div role="alert" className="diagram-message">
        <DiagramSteps active={1} failed />
        Cartographer failed: {run.error}. Retry from its card in the Agents sidebar.
      </div>
    );
  }
  if (run.status !== 'done') {
    return (
      <DiagramSteps
        active={run.status === 'queued' ? 0 : 1}
        startedAt={run.startedAt}
        baseMap={run.step === 'base-map'}
      />
    );
  }
  return diagramProgress(diagram);
}

// After the Cartographer's run: loading its diagram, a failure to, or an empty map.
function diagramProgress(diagram: StoredDiagram | null): JSX.Element | null {
  if (diagram?.error !== undefined && diagram.error !== '') {
    return (
      <div role="alert" className="diagram-message">
        <DiagramSteps active={2} failed />
        Could not load the diagram ({diagram.error}).
      </div>
    );
  }
  if (!diagram?.graph) return <DiagramSteps active={2} />;
  if (diagram.graph.nodes.length > 0) return null;
  return (
    <div className="empty-state diagram-message">
      <strong>Nothing to map</strong>
      The Cartographer found no components in this change.
    </div>
  );
}

// The canvas buttons (and a stale-map notice) sit in a band of their own above the canvas, so the
// lane labels at the canvas's top edge never run under them (#42).
function DiagramBar({
  sessionId,
  run,
  diagram,
  userLayout,
}: {
  sessionId: number;
  run: CartographerRun;
  diagram: StoredDiagram | null;
  userLayout: UserLayout;
}): JSX.Element {
  const stale = staleMap(run, diagram);
  return (
    <div className="diagram-bar">
      {stale && (
        <div role="status" className="diagram-stale">
          <span>{staleNotice(stale)}</span>
          <RegenerateMapButton sessionId={sessionId} />
        </div>
      )}
      <div className="diagram-actions">
        {diagram?.graph && userLayout.moved && (
          <button
            type="button"
            className="btn-subtle"
            disabled={userLayout.resetting}
            onClick={() => void userLayout.reset()}
            title="Forget the boxes you moved and lay the map out again"
          >
            {userLayout.resetting && <Spinner />} Reset layout
          </button>
        )}
        {/* The stale-map notice carries its own Regenerate button, so don't show a second one. */}
        {run && !stale && (
          <RegenerateMapButton
            sessionId={sessionId}
            disabled={run.status === 'queued' || run.status === 'working'}
          />
        )}
      </div>
    </div>
  );
}

// The map drawn, if a current Cartographer would draw more than it has.
const staleMap = (run: CartographerRun, diagram: StoredDiagram | null): Diagram | null =>
  diagram?.graph && diagram.graph.nodes.length > 0 && diagram.stale && run?.status === 'done'
    ? diagram.graph
    : null;

function staleNotice(stale: Diagram): string {
  if (!stale.layers) return 'This map predates layers and groups.';
  return stale.version === 2
    ? 'This map was drawn by an older Cartographer: no high-level groups to see when zoomed out.'
    : 'This map was drawn by an older Cartographer: no page groups, config lane or link reasons.';
}
