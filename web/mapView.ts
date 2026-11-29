import type { DiagramEdge, DiagramLayout } from './api';
import { type Arranged, type Box, dropTarget } from './diagramLayout';
import {
  anchorShift,
  collapsedGroups,
  compactMap,
  lodLevel,
  type VisibleMap,
  ZOOM_LEVELS,
} from './diagramLod';

// The map view: the decisions DiagramCanvas makes about the map as drawn, kept apart from React
// Flow so they can be tested together. The map is drawn at a level of detail (Detail), moved by
// `shift` so a reflow keeps what the user looked at in place (reanchor); a drop is saved as a
// layout change (dropLayout); and the view is framed on a fit target (fitTarget).

type Point = { x: number; y: number };

// Fit-to-view shows every node and the lane labels, with padding, but never smaller than this:
// a wide map (5+ lanes) would otherwise shrink to unreadable text, so it stays legible and the
// user pans (or zooms out with the controls).
export const MIN_FIT_ZOOM = 0.7;
// With groups the whole map may start further out: its top-level groups are then drawn collapsed
// (#35, diagramLod.ts), with labels sized for that zoom.
export const MIN_FIT_ZOOM_GROUPED = 0.45;
const FIT_PADDING_PX = 32;
export const FIT_PADDING = `${FIT_PADDING_PX}px`;

// Level of detail (#35): how many levels of groups the zoom opens, and the groups the user
// expanded (true) or collapsed (false) by hand. Those hold until the user zooms across a level;
// a zoom of our own (a fit) keeps them.
export interface Detail {
  level: number;
  overrides: Record<string, boolean>;
}
export type DetailAction =
  | { type: 'zoom'; zoom: number; byUser: boolean }
  | { type: 'set'; ids: string[]; expanded: boolean };
export const initialDetail = (): Detail => ({ level: lodLevel(1), overrides: {} });
export function detail(d: Detail, a: DetailAction): Detail {
  if (a.type === 'set')
    return {
      ...d,
      overrides: { ...d.overrides, ...Object.fromEntries(a.ids.map((id) => [id, a.expanded])) },
    };
  const level = lodLevel(a.zoom);
  if (level === d.level) return d;
  return { level, overrides: a.byUser ? {} : d.overrides };
}

// The shift added to every drawn position after the map reflowed from `prev` to `next`: what was
// at `at` (a flow position, shift included: under the pointer, or the middle of the view) stays on
// the same part of the same thing. `at` null (no reflow, or our own fit frames it) keeps the shift.
export function reanchor(
  prev: Arranged | null,
  next: Arranged | null,
  shift: Point,
  at: Point | null,
): Point {
  if (!prev || !next || !at) return shift;
  const d = anchorShift(prev, next, { x: at.x - shift.x, y: at.y - shift.y });
  return { x: shift.x + d.x, y: shift.y + d.y };
}

// The layout to save when card `id` is dropped at `position` (as drawn, shift included). The drop
// is judged against the map as drawn at this level of detail (`compact`), and only boxes on screen
// take it: an open group, or a collapsed one (not what's hidden in it). It is saved where it would
// be with every group open (`settled`): less the room collapsed groups gave back.
export function dropLayout(
  m: { settled: Arranged; compact: Arranged; visible: VisibleMap; shift: Point },
  layout: DiagramLayout,
  id: string,
  position: Point,
): DiagramLayout {
  const shown = new Set([...m.visible.groups, ...m.visible.summaries].map((g) => g.id));
  const at = { x: position.x - m.shift.x, y: position.y - m.shift.y };
  const drop = dropTarget(
    { ...m.compact, groups: m.compact.groups.filter((g) => shown.has(g.id)) },
    id,
    at,
  );
  const was = m.settled.nodes.find((n) => n.id === id);
  const is = m.compact.nodes.find((n) => n.id === id);
  if (!was || !is) throw new Error(`dropped card ${id} is not on the map`);
  return {
    positions: {
      ...layout.positions,
      [id]: { x: drop.position.x + was.x - is.x, y: drop.position.y + was.y - is.y },
    },
    layers: { ...layout.layers, [id]: drop.layer },
    groups: { ...layout.groups, [id]: drop.group },
  };
}

// What a fit frames: the open node with its direct neighbours (as drawn: a collapsed group stands
// for those in it), or the whole map at a viewport for a canvas of `view` size. The whole map: the
// zoom that fits it with every group open (at most 1, at least `floor`), or closer while its level
// of detail stays the same, if the map as drawn at that level (#42) still fits; centred, or, too
// big to fit, from its top-left (first lane) rather than its middle. Null: nothing to frame.
export type FitTarget =
  { nodeIds: string[] } | { viewport: { x: number; y: number; zoom: number } };
export function fitTarget(
  m: {
    settled: Arranged | null;
    overrides: Record<string, boolean>;
    openNodeId: string | null;
    shift: Point;
    edges: DiagramEdge[];
    rep?: Map<string, string> | undefined;
  },
  view: { width: number; height: number },
  floor: number,
): FitTarget | null {
  const open = m.openNodeId;
  if (open !== null && open !== '') {
    const ids = [
      open,
      ...m.edges
        .filter((e) => e.from === open || e.to === open)
        .map((e) => (e.from === open ? e.to : e.from)),
    ];
    return { nodeIds: [...new Set(ids.map((id) => m.rep?.get(id) ?? id))] };
  }
  const full = m.settled;
  if (!full || full.lanes.length === 0) return null;
  const pad = FIT_PADDING_PX;
  const fitsIn = (b: Box) =>
    Math.min((view.width - 2 * pad) / b.width, (view.height - 2 * pad) / b.height, 1);
  const first = Math.max(fitsIn(lanesBox(full)), floor);
  const level = lodLevel(first);
  const c = lanesBox(compactMap(full, collapsedGroups(full.groups, level, m.overrides)));
  const b = { ...c, x: c.x + m.shift.x, y: c.y + m.shift.y };
  const fits = fitsIn(b);
  const zoom = Math.max(first, Math.min(fits, (ZOOM_LEVELS[level] ?? Infinity) - 0.01));
  const centred = {
    x: (view.width - b.width * zoom) / 2 - b.x * zoom,
    y: (view.height - b.height * zoom) / 2 - b.y * zoom,
  };
  const at = fits < zoom ? { x: pad - b.x * zoom, y: pad - b.y * zoom } : centred;
  return { viewport: { ...at, zoom } };
}

// The box the lanes span (they run the map's full height and take in everything on it).
function lanesBox(m: Arranged): Box {
  const x = Math.min(...m.lanes.map((l) => l.x));
  const y = Math.min(...m.lanes.map((l) => l.y));
  return {
    x,
    y,
    width: Math.max(...m.lanes.map((l) => l.x + l.width)) - x,
    height: Math.max(...m.lanes.map((l) => l.y + l.height)) - y,
  };
}
