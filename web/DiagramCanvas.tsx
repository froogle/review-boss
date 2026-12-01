import '@xyflow/react/dist/base.css';

import {
  Background,
  BackgroundVariant,
  type Edge,
  Panel,
  ReactFlow,
  type ReactFlowInstance,
} from '@xyflow/react';
import {
  type JSX,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';

import { errorMessage } from '../shared/errors';
import type { NodeFindings } from '../shared/nodeFindings';
import type { Diagram, DiagramLayout, DiagramNode, Finding } from './api';
import { DetailControls, ZoomWatch } from './DetailControls';
import { diagramEdges, focusOf } from './diagramEdges';
import { useFit } from './diagramFit';
import {
  arrange,
  type AutoLayout,
  layoutDiagram,
  NODE_HEIGHT,
  NODE_WIDTH,
  type PlacedNode,
} from './diagramLayout';
import { collapsedGroups, compactMap, summaryId, type VisibleMap, visibleMap } from './diagramLod';
import {
  boxHandles,
  type ComponentNodeType,
  type FlowNode,
  type GroupNodeType,
  HANDLES,
  type LaneNodeType,
  nodeTypes,
  type SummaryNodeType,
} from './diagramNodes';
import { usePopovers } from './diagramPopovers';
import { EdgeTip } from './EdgeTip';
import { DiagramLegend } from './FindingBadges';
import {
  detail,
  dropLayout,
  FIT_PADDING,
  initialDetail,
  MIN_FIT_ZOOM,
  MIN_FIT_ZOOM_GROUPED,
  reanchor,
} from './mapView';
import { useTween } from './useTween';

const EMPTY_LAYOUT: DiagramLayout = { positions: {}, layers: {}, groups: {} };
// A press that moves less than this is a click (opens the node), not a drag.
const DRAG_THRESHOLD = 4;

// The laid-out diagram (lazy chunk: React Flow + ELK). `loading` shows while ELK runs the
// first time; later layouts (after an expansion) keep the old picture until the new one is ready.
// `findings`: review findings per node id (shared/nodeFindings.ts).
// Nodes sit in their layer's lane (#23), inside their group's box. Cards can be dragged: the
// drop is reported through `onLayoutChange` (position, and the lane/group it landed in), and
// `layout` (the user's saved layout) wins over the automatic one. `refitKey` changes re-frame
// the view (Reset layout); a drop doesn't.
export function DiagramCanvas({
  graph,
  layout = EMPTY_LAYOUT,
  onLayoutChange,
  refitKey = 0,
  findings,
  loading,
  openNodeId = null,
  onOpen,
  onExpand,
  onChat,
  chatNodeIds,
  expandingId = null,
}: {
  graph: Diagram;
  layout?: DiagramLayout;
  onLayoutChange?: (layout: DiagramLayout) => void;
  refitKey?: number;
  findings?: Map<string, NodeFindings<Finding>>;
  loading: ReactNode;
  openNodeId?: string | null;
  onOpen?: ((node: DiagramNode) => void) | undefined;
  onExpand?: (node: DiagramNode) => void;
  onChat?: ((node: DiagramNode) => void) | undefined;
  chatNodeIds?: ReadonlySet<string> | undefined; // nodes with a chat thread (#45)
  expandingId?: string | null;
}): JSX.Element {
  const flow = useRef<ReactFlowInstance<FlowNode> | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  // The card being dragged and where it is now (lanes and groups follow it live).
  const [drag, setDrag] = useState<{ id: string; x: number; y: number } | null>(null);
  // Set by a drag, so the click that ends it doesn't open the node.
  const dragged = useRef(false);
  const {
    findingsOpen,
    edgeTip,
    toggleFindings,
    closeFindings,
    closePopovers,
    showTip,
    leaveEdge,
  } = usePopovers(openNodeId, box);
  // Hovering a card (or a collapsed group) focuses it (#28); otherwise the open node is the focus.
  const [hovered, setHovered] = useState<string | null>(null);
  // Level of detail (#35, mapView.ts).
  const [{ level, overrides }, setDetail] = useReducer(detail, undefined, initialDetail);
  const userMoving = useRef(false);
  const onZoom = useCallback((zoom: number) => {
    box.current?.style.setProperty('--zoom', String(zoom));
    setDetail({ type: 'zoom', zoom, byUser: userMoving.current });
  }, []);
  const { placed, error } = useAutoLayout(graph);

  // As laid out with the saved layout, with the groups collapsed at this level of detail drawn as
  // compact boxes (#42; what a drop is judged against), and as drawn (plus the card being dragged).
  const settled = useMemo(() => placed && arrange(placed, layout), [placed, layout]);
  const openGroup = settled?.nodes.find((n) => n.id === openNodeId)?.group;
  const collapsed = useMemo(
    () => collapsedGroups(settled?.groups ?? [], level, overrides, openGroup),
    [settled, level, overrides, openGroup],
  );
  const compact = useMemo(() => settled && compactMap(settled, collapsed), [settled, collapsed]);
  const drawn = useMemo(
    () => settled && (drag ? compactMap(settled, collapsed, drag) : compact),
    [settled, collapsed, drag, compact],
  );
  // When the level of detail changes the map reflows; it is moved so that what is under the
  // pointer (or the middle of the view) stays where it was on screen. `shift` is added to every
  // position drawn. Not while our own fit runs: that frames the reflowed map (see fit below).
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const fitting = useRef<{ until: number; reflowed: boolean } | null>(null);
  // Identifies the set (any fixed order will do).
  const collapsedKey = [...collapsed].toSorted((a, b) => a.localeCompare(b)).join('\0');
  const [anchor, setAnchor] = useState<{
    key: string;
    map: typeof compact;
    shift: { x: number; y: number };
  }>({ key: collapsedKey, map: compact, shift: { x: 0, y: 0 } });
  if (anchor.map !== compact) {
    const f = flow.current;
    const el = box.current;
    const reflowed = anchor.key !== collapsedKey;
    const ours = fitting.current;
    const ownFit = ours !== null && performance.now() < ours.until;
    if (ownFit && reflowed) ours.reflowed = true;
    let at = null;
    if (!ownFit && reflowed && f && el) {
      const r = el.getBoundingClientRect();
      at = f.screenToFlowPosition(
        pointer.current ?? { x: r.left + r.width / 2, y: r.top + r.height / 2 },
      );
    }
    setAnchor({
      key: collapsedKey,
      map: compact,
      shift: reanchor(anchor.map, compact, anchor.shift, at),
    });
  }
  const shift = anchor.shift;
  const open = useCallback(
    (node: DiagramNode) => {
      if (!dragged.current) onOpen?.(node);
    },
    [onOpen],
  );

  // What is drawn at this level of detail: open groups, collapsed ones, the cards outside them,
  // and the links between those (joined where they run between the same two things).
  const visible = useMemo(
    () => drawn && visibleMap(drawn, collapsed, graph.edges, findings),
    [drawn, collapsed, graph, findings],
  );
  const shownGraph = useMemo<Diagram>(
    () => ({ nodes: [], edges: visible?.edges ?? [] }),
    [visible],
  );
  const focusId =
    hovered ?? (openNodeId === null ? null : (visible?.rep.get(openNodeId) ?? openNodeId));
  const focus = useMemo(() => focusOf(shownGraph, focusId), [shownGraph, focusId]);
  // For the fit (an effect): the map as the fit will see it.
  const live = useRef({
    settled,
    overrides,
    openNodeId,
    shift,
    edges: graph.edges,
    rep: visible?.rep,
  });
  live.current = { settled, overrides, openNodeId, shift, edges: graph.edges, rep: visible?.rep };
  const collapseGroup = useCallback(
    (id: string) => setDetail({ type: 'set', ids: [id], expanded: false }),
    [],
  );
  // Opening a collapsed group by hand also frames it.
  const expandGroup = useCallback((id: string) => {
    setDetail({ type: 'set', ids: [id], expanded: true });
    requestAnimationFrame(() => {
      void flow.current?.fitView({
        nodes: [{ id: summaryId(id) }],
        padding: FIT_PADDING,
        maxZoom: 1,
        duration: 250,
      });
    });
  }, []);
  // Expand all / Collapse all also re-frame the map, on every press (#64).
  const [refits, setRefits] = useState(0);
  // The map reflows as the boxes glide: the fit frames it, and a fit on nodes frames it once more
  // when they have settled (see useFit).
  const setAll = (expanded: boolean) => {
    fitting.current = { until: performance.now() + 400, reflowed: true };
    setDetail({ type: 'set', ids: (drawn?.groups ?? []).map((g) => g.id), expanded });
    setRefits((n) => n + 1);
  };

  const nodes = useMemo<FlowNode[]>(() => {
    const focusClass = (id: string): { className?: string } => {
      if (!focus) return {};
      if (id === focusId) return { className: 'focused' };
      return { className: focus.has(id) ? 'neighbour' : 'dimmed' };
    };
    return [
      ...(drawn?.lanes ?? []).map((l, i): LaneNodeType => ({
        id: `lane:${l.id}`,
        type: 'lane',
        position: { x: l.x + shift.x, y: l.y + shift.y },
        width: l.width,
        height: l.height,
        draggable: false,
        zIndex: -2,
        data: { ...l, first: i === 0 },
      })),
      ...(visible?.groups ?? []).map((g): GroupNodeType => ({
        id: summaryId(g.id),
        type: 'featureGroup',
        position: { x: g.x + shift.x, y: g.y + shift.y },
        width: g.width,
        height: g.height,
        draggable: false,
        zIndex: -1,
        data: { ...g, onCollapse: collapseGroup },
      })),
      ...(visible?.summaries ?? []).map((g): SummaryNodeType => ({
        id: summaryId(g.id),
        type: 'summary',
        position: { x: g.x + shift.x, y: g.y + shift.y },
        width: g.width,
        height: g.height,
        draggable: false,
        handles: boxHandles(g.width, g.height),
        ...focusClass(summaryId(g.id)),
        style: { pointerEvents: 'all' },
        data: {
          ...g,
          findingsOpen:
            findingsOpen?.id === summaryId(g.id) && (findingsOpen.above ? 'above' : 'below'),
          onToggleFindings: toggleFindings,
          onCloseFindings: closeFindings,
          onExpandGroup: expandGroup,
        },
      })),
      ...(visible?.nodes ?? []).map(({ x, y, ...n }): ComponentNodeType => ({
        id: n.id,
        type: 'component',
        position: { x: x + shift.x, y: y + shift.y },
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        draggable: !!onLayoutChange,
        handles: HANDLES,
        ...focusClass(n.id),
        // React Flow turns pointer events off on nodes that aren't selectable; ours have buttons.
        style: { pointerEvents: 'all' },
        data: {
          ...n,
          open: n.id === openNodeId,
          expanding: n.id === expandingId,
          busy: expandingId !== null,
          findingsOpen: findingsOpen?.id === n.id && (findingsOpen.above ? 'above' : 'below'),
          onToggleFindings: toggleFindings,
          onCloseFindings: closeFindings,
          findings: findings?.get(n.id),
          onOpen: open,
          onExpand,
          onChat,
          hasChat: chatNodeIds?.has(n.id) ?? false,
        },
      })),
    ];
  }, [
    drawn,
    visible,
    shift,
    openNodeId,
    expandingId,
    open,
    onExpand,
    onChat,
    chatNodeIds,
    onLayoutChange,
    findings,
    findingsOpen,
    toggleFindings,
    closeFindings,
    focus,
    focusId,
    collapseGroup,
    expandGroup,
  ]);
  // Moving between levels of detail, everything glides to its new place (not while dragging).
  const tweened = useTween(nodes, collapsedKey);
  // Each node's size is set, and given as measured too: React Flow holds a fit on nodes until
  // every node is measured, and a node object it hasn't seen counts as unmeasured until its size
  // changes on screen. So a re-frame on nodes runs at once, even when nothing changed size (#64).
  const shown = useMemo<FlowNode[]>(
    () =>
      (drag ? nodes : tweened).map((n) => ({
        ...n,
        measured: { width: n.width ?? 0, height: n.height ?? 0 },
      })),
    [drag, nodes, tweened],
  );

  // Dragging moves the card live; the drop is saved as the card's position plus the lane and
  // group under it.
  const onNodeDrag = useCallback(
    (_: unknown, node: FlowNode) => {
      dragged.current = true;
      setDrag({ id: node.id, x: node.position.x - shift.x, y: node.position.y - shift.y });
    },
    [shift],
  );
  const onNodeDragStop = useCallback(
    (_: unknown, node: FlowNode) => {
      setDrag(null);
      // The click that ends the drag comes next; let it pass first.
      setTimeout(() => (dragged.current = false), 0);
      if (!settled || !compact || !visible || !onLayoutChange || node.type !== 'component') return;
      onLayoutChange(
        dropLayout({ settled, compact, visible, shift }, layout, node.id, node.position),
      );
    },
    [settled, compact, visible, shift, layout, onLayoutChange],
  );
  const tipped = edgeTip ? `e${edgeTip.index}` : null;
  const ends = useMemo(() => linkEnds(visible), [visible]);
  const edges = useMemo<Edge[]>(
    () =>
      diagramEdges(shownGraph, ends, focusId).map((e) =>
        e.id === tipped ? { ...e, className: `${e.className ?? ''} tipped`.trim(), zIndex: 2 } : e,
      ),
    [shownGraph, ends, focusId, tipped],
  );

  // Re-frame after a new layout, when a node is opened or closed, after Expand all / Collapse
  // all, and whenever the canvas resizes (the split, the drafts panel, the window): the open node
  // with its direct neighbours, or the whole map. Both keys only grow, so their sum changes
  // whenever either does.
  const fitFloor =
    placed !== null && placed.groups.length > 0 ? MIN_FIT_ZOOM_GROUPED : MIN_FIT_ZOOM;
  useFit({ box, flow, fitting, live, placed, openNodeId, refitKey: refitKey + refits, fitFloor });

  if (error !== null && error !== '')
    return <p role="alert">Could not lay out the diagram: {error}</p>;
  if (!placed) return <>{loading}</>;
  const tipEdge = edgeTip ? visible?.edges[edgeTip.index] : undefined;
  return (
    <div
      ref={box}
      className="diagram-flow"
      onPointerMove={(e) => (pointer.current = { x: e.clientX, y: e.clientY })}
      onPointerLeave={() => (pointer.current = null)}
    >
      <ReactFlow
        nodes={shown}
        edges={edges}
        nodeTypes={nodeTypes}
        onInit={(f) => (flow.current = f)}
        onNodeDrag={onNodeDrag}
        onNodeDragStop={onNodeDragStop}
        nodeDragThreshold={DRAG_THRESHOLD}
        onNodeMouseEnter={(_, n) =>
          (n.type === 'component' || n.type === 'summary') && setHovered(n.id)
        }
        onNodeMouseLeave={() => setHovered(null)}
        onEdgeMouseEnter={(e, edge) => showTip(e, edge, false)}
        onEdgeMouseLeave={leaveEdge}
        onEdgeClick={(e, edge) => showTip(e, edge, true)}
        // Only user pans/zooms carry an event; our own refits don't close the popovers.
        onMoveStart={(e) => {
          if (!e) return;
          userMoving.current = true;
          closePopovers();
        }}
        onMoveEnd={() => (userMoving.current = false)}
        fitView
        fitViewOptions={{ padding: FIT_PADDING, maxZoom: 1, minZoom: fitFloor }}
        minZoom={0.2}
        nodesConnectable={false}
        elementsSelectable={false}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.5} />
        <DetailControls grouped={placed.groups.length > 0} onSetAll={setAll} />
        <Panel position="bottom-left">
          <DiagramLegend />
        </Panel>
        <ZoomWatch onZoom={onZoom} />
      </ReactFlow>
      {edgeTip && visible && tipEdge && (
        <EdgeTip
          graph={graph}
          summaries={visible.summaries}
          edge={tipEdge}
          x={edgeTip.x}
          y={edgeTip.y}
        />
      )}
    </div>
  );
}

// ELK's layout of `graph`, run again when it changes (lazily: diagramLayout.ts).
function useAutoLayout(graph: Diagram): { placed: AutoLayout | null; error: string | null } {
  const [placed, setPlaced] = useState<AutoLayout | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    layoutDiagram(graph).then(
      (p) => current && setPlaced(p),
      (e: unknown) => {
        if (current) setError(errorMessage(e));
      },
    );
    return () => {
      current = false;
    };
  }, [graph]);
  return { placed, error };
}

// What the links run between: the cards, and the collapsed groups as boxes of their own.
const linkEnds = (visible: VisibleMap | null): PlacedNode[] => [
  ...(visible?.nodes ?? []),
  ...(visible?.summaries ?? []).map((g) => ({
    id: summaryId(g.id),
    label: g.label,
    kind: 'service' as const,
    files: [],
    layer: g.layer,
    x: g.x,
    y: g.y,
    changed: g.changed > 0,
    ...(g.parent !== undefined && { group: g.parent }),
  })),
];
