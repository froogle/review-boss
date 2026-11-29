import { type Edge, type EdgeMarker, MarkerType } from '@xyflow/react';

import type { Diagram } from './api';
import { NODE_HEIGHT, type PlacedNode } from './diagramLayout';

const MAX_LABEL = 22;
// How far left of the cards a lane's connectors run: one trunk per caller, staggered (12, 20,
// 28px, then again) so neighbouring callers' trunks don't merge.
const trunkOffset = (i: number): number => 12 + 8 * (i % 3);

const arrow = (color: string): EdgeMarker => ({
  type: MarkerType.ArrowClosed,
  width: 14,
  height: 14,
  color,
});
// Theme tokens: the marker's colour is set as an inline style, so var() resolves.
const MARKER = arrow('var(--connector)');
const MARKER_OUT = arrow('var(--accent)');
const MARKER_IN = arrow('var(--off-diff)');

// The focused node and its direct neighbours (null = nothing focused).
export function focusOf(graph: Diagram, id: string | null): Set<string> | null {
  if (id === null || id === '') return null;
  return new Set([
    id,
    ...graph.edges
      .filter((e) => e.from === id || e.to === id)
      .map((e) => (e.from === id ? e.to : e.from)),
  ]);
}

// React Flow edges for the map (#28). Every edge has an arrowhead. Edges across lanes run from
// the card's right side to the next card's left side; a backward one (into a lane further left)
// runs from its source's left side to its target's right side, orthogonally, instead of looping
// around both cards. Edges inside a lane run as short orthogonal connectors down the lane's left
// gutter, the edges of one caller bundled on one trunk, never labelled (labels would pile up in
// the gutter; the link tooltip has them). Inside a group (#34, cards in rows) a link to a card in
// a lower row runs straight down from the bottom of the card to the top of the other, and one to
// a card in the same row runs side to side. Focusing a node (hover or the open node) marks its
// outgoing and incoming edges, shows their full labels and dims every other edge.
export type MapEdge = Edge & { pathOptions?: { offset?: number; borderRadius?: number } };

export function diagramEdges(graph: Diagram, nodes: PlacedNode[], focus: string | null): MapEdge[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const changed = new Set(nodes.filter((n) => n.changed).map((n) => n.id));
  const sameLane = (from: string, to: string) => byId.get(from)?.layer === byId.get(to)?.layer;
  // Callers with edges inside their lane, top to bottom per lane: their trunk offsets.
  const trunk = new Map<string, number>();
  const callers = [...new Set(graph.edges.filter((e) => sameLane(e.from, e.to)).map((e) => e.from))]
    .map((id) => byId.get(id))
    .filter((n) => n !== undefined)
    .toSorted((a, b) => a.y - b.y);
  const perLane = new Map<string, number>();
  for (const n of callers) {
    const i = perLane.get(n.layer) ?? 0;
    perLane.set(n.layer, i + 1);
    trunk.set(n.id, trunkOffset(i));
  }

  return graph.edges.map((e, i) => {
    const inLane = sameLane(e.from, e.to);
    const out = focus !== null && e.from === focus;
    const into = focus !== null && e.to === focus;
    let focusClass = '';
    let markerEnd = MARKER;
    if (out) [focusClass, markerEnd] = ['focus-out', MARKER_OUT];
    else if (into) [focusClass, markerEnd] = ['focus-in', MARKER_IN];
    else if (focus !== null) focusClass = 'dimmed';
    const classes = [
      changed.has(e.from) || changed.has(e.to) ? '' : 'secondary',
      focusClass,
    ].filter((c) => c !== '');
    const text = e.label ?? '';
    let label: string | undefined;
    if (inLane) label = undefined;
    else if (out || into) label = e.label;
    else if (focus === null && text !== '')
      label = text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1)}…` : text;
    return {
      id: `e${i}`,
      source: e.from,
      target: e.to,
      label,
      ariaLabel: text === '' ? `${e.from} → ${e.to}` : `${e.from} → ${e.to}: ${text}`,
      ...(classes.length > 0 && { className: classes.join(' ') }),
      markerEnd,
      zIndex: out || into ? 1 : 0,
      interactionWidth: 14,
      ...route(byId.get(e.from), byId.get(e.to), inLane, trunk.get(e.from)),
    };
  });
}

const FORWARD = { sourceHandle: 'out', targetHandle: 'in' };
const BACKWARD = {
  type: 'smoothstep',
  sourceHandle: 'back-out',
  targetHandle: 'back-in',
  pathOptions: { borderRadius: 8 },
};

// Which sides of the two cards a link joins, and how it is drawn (see diagramEdges).
function route(
  s: PlacedNode | undefined,
  t: PlacedNode | undefined,
  inLane: boolean,
  trunk: number | undefined,
) {
  if (!s || !t) return FORWARD;
  if (!inLane) return t.x < s.x ? BACKWARD : FORWARD;
  if (s.group !== undefined && s.group === t.group) {
    if (t.y >= s.y + NODE_HEIGHT)
      return {
        type: 'smoothstep',
        sourceHandle: 'down-out',
        targetHandle: 'down-in',
        pathOptions: { borderRadius: 8 },
      };
    if (Math.abs(t.y - s.y) < NODE_HEIGHT) return t.x > s.x ? FORWARD : BACKWARD;
  }
  return {
    type: 'smoothstep',
    sourceHandle: 'lane-out',
    targetHandle: 'lane-in',
    pathOptions: { ...(trunk !== undefined && { offset: trunk }), borderRadius: 6 },
  };
}
