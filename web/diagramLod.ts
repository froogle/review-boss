import { type NodeFindings, SEVERITIES } from '../shared/nodeFindings';
import type { DiagramEdge, Finding } from './api';
import {
  type Arranged,
  type Box,
  frame,
  GROUP_PAD,
  type GroupBox,
  NODE_HEIGHT,
  NODE_WIDTH,
  type PlacedNode,
} from './diagramLayout';

// Level of detail by zoom (#35, semantic zoom). Zoomed far out, the top-level groups are drawn
// collapsed: one compact box each (compactMap, #42), with its label, member count, changed marker
// and findings; zooming in opens the top level, then each level of sub-groups below it. The map
// reflows around a collapsed group; DiagramCanvas keeps what is under the pointer in place.
// ZOOM_LEVELS[d] = the zoom from which groups at depth d are open (cards are legible from ~0.7).
export const ZOOM_LEVELS = [0.55, 0.7, 0.85];

// How many levels of groups are open at this zoom.
export const lodLevel = (zoom: number): number =>
  ZOOM_LEVELS.filter((z) => zoom >= z - 1e-6).length;

type Nested = { id: string; parent?: string };

function chain(groups: Nested[], id: string | undefined): string[] {
  const parent = new Map(groups.map((g) => [g.id, g.parent]));
  const out: string[] = [];
  for (let g = id; g !== undefined && !out.includes(g); g = parent.get(g)) out.push(g);
  return out; // innermost first
}

// The groups drawn collapsed: those at depth >= `level`, except where the user expanded (true) or
// collapsed (false) a group by hand, and never the groups around `openGroup` (the group of the
// node open in the code pane, which must stay visible).
export function collapsedGroups(
  groups: Nested[],
  level: number,
  overrides: Record<string, boolean>,
  openGroup?: string,
): Set<string> {
  const keep = new Set(chain(groups, openGroup));
  const out = new Set<string>();
  for (const g of groups) {
    if (keep.has(g.id)) continue;
    const depth = chain(groups, g.id).length - 1;
    const byHand = overrides[g.id];
    if (byHand === undefined ? depth >= level : !byHand) out.add(g.id);
  }
  return out;
}

// A collapsed group as drawn: its box, how many cards it holds (at any depth), how many of them
// the PR changed, and their findings together.
export interface Summary extends GroupBox {
  count: number;
  changed: number;
  findings?: NodeFindings<Finding> | undefined;
}

// A drawn link between two visible things (cards, or collapsed groups as `group:<id>`): the map's
// links between them, joined.
export interface VisibleEdge {
  from: string;
  to: string;
  label?: string;
  why?: string;
  links: DiagramEdge[];
}

export interface VisibleMap {
  nodes: PlacedNode[]; // cards not inside a collapsed group
  groups: GroupBox[]; // open group boxes not inside a collapsed group
  summaries: Summary[]; // the outermost collapsed groups
  edges: VisibleEdge[];
  // What stands for each card on the map: its own id, or `group:<id>` of the collapsed group it is in.
  rep: Map<string, string>;
}

export const summaryId = (groupId: string): string => `group:${groupId}`;

export function visibleMap(
  a: Arranged,
  collapsed: Set<string>,
  edges: DiagramEdge[],
  findings?: Map<string, NodeFindings<Finding>>,
): VisibleMap {
  // The outermost collapsed group around (or at) a group, if any.
  const hiddenIn = (group: string | undefined) =>
    chain(a.groups, group).findLast((g) => collapsed.has(g));
  const rep = new Map<string, string>();
  const nodes: PlacedNode[] = [];
  const members = new Map<string, PlacedNode[]>();
  for (const n of a.nodes) {
    const outer = hiddenIn(n.group);
    rep.set(n.id, outer === undefined ? n.id : summaryId(outer));
    if (outer === undefined) nodes.push(n);
    for (const g of chain(a.groups, n.group)) members.set(g, [...(members.get(g) ?? []), n]);
  }
  const groups: GroupBox[] = [];
  const summaries: Summary[] = [];
  for (const g of a.groups) {
    const outer = hiddenIn(g.id);
    if (outer === undefined) groups.push(g);
    else if (outer === g.id) {
      const m = members.get(g.id) ?? [];
      summaries.push({
        ...g,
        count: m.length,
        changed: m.filter((n) => n.changed).length,
        findings: mergeFindings(m.map((n) => findings?.get(n.id))),
      });
    }
  }
  const joined = new Map<string, VisibleEdge>();
  for (const e of edges) {
    const [from, to] = [rep.get(e.from), rep.get(e.to)];
    if (from === undefined || to === undefined || from === to) continue;
    const key = `${from}\0${to}`;
    const j = joined.get(key);
    if (j) j.links.push(e);
    else joined.set(key, { from, to, links: [e] });
  }
  const visibleEdges = Array.from(joined.values(), (j) => {
    const [first, ...more] = j.links;
    if (!first) throw new Error(`no links between ${j.from} and ${j.to}`);
    return more.length > 0
      ? { ...j, label: `${j.links.length} links` }
      : {
          ...j,
          ...(first.label !== undefined && { label: first.label }),
          ...(first.why !== undefined && { why: first.why }),
        };
  });
  return { nodes, groups, summaries, edges: visibleEdges, rep };
}

function mergeFindings(
  all: (NodeFindings<Finding> | undefined)[],
): NodeFindings<Finding> | undefined {
  const byId = new Map(all.flatMap((f) => f?.findings ?? []).map((f) => [f.id, f]));
  const findings = [...byId.values()].toSorted(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity),
  );
  const [first] = findings;
  if (!first) return undefined;
  const counts = { blocker: 0, major: 0, minor: 0, nit: 0 };
  for (const f of findings) counts[f.severity]++;
  return { worst: first.severity, counts, findings };
}

// Compact level of detail (#42): a collapsed group is drawn as a small summary box, at most this
// size, and what was below and right of it in its group and lane moves up and left into the
// room it gave back (lanes to its right move left with it), keeping the gaps there were.
// Nothing collapsed gives the arranged map back as it is, so expanding restores every card,
// moved ones included. `drag`: the card being dragged, drawn at the pointer, with its group and
// lane framed around it.
export const SUMMARY_WIDTH = 260;
export const SUMMARY_HEIGHT = 136;

interface Shrunk {
  width: number;
  height: number;
  place: (x: number, y: number) => void;
}

export function compactMap(
  a: Arranged,
  collapsed: Set<string>,
  drag?: { id: string; x: number; y: number },
): Arranged {
  type Item = { id: string; box: Box; group: boolean };
  if (!drag && collapsed.size === 0) return a;
  const kids = new Map<string, Item[]>();
  const add = (key: string, item: Item) => kids.set(key, [...(kids.get(key) ?? []), item]);
  for (const g of a.groups) add(g.parent ?? `lane:${g.layer}`, { id: g.id, box: g, group: true });
  for (const n of a.nodes)
    add(n.group ?? `lane:${n.layer}`, { id: n.id, box: cardBox(n), group: false });

  const pos = new Map<string, { x: number; y: number }>();
  const fixed = new Map<string, Box>();
  const shrink = (it: Item): Shrunk => {
    if (!it.group)
      return { width: NODE_WIDTH, height: NODE_HEIGHT, place: (x, y) => pos.set(it.id, { x, y }) };
    if (collapsed.has(it.id)) {
      const width = Math.min(it.box.width, SUMMARY_WIDTH);
      const height = Math.min(it.box.height, SUMMARY_HEIGHT);
      return { width, height, place: (x, y) => fixed.set(it.id, { x, y, width, height }) };
    }
    const inner = reflow((kids.get(it.id) ?? []).map((k) => ({ box: k.box, s: shrink(k) })));
    const right = Math.max(...inner.map((c) => c.x + c.s.width));
    const bottom = Math.max(...inner.map((c) => c.y + c.s.height));
    return {
      width: right + GROUP_PAD - it.box.x,
      height: bottom + GROUP_PAD - it.box.y,
      place: (x, y) => {
        for (const c of inner) c.s.place(x + c.x - it.box.x, y + c.y - it.box.y);
      },
    };
  };
  // Lanes: each lane's blocks keep their order top to bottom, and the map's height scales down
  // with its tallest lane (ELK lined blocks up beside the big groups, which are small now), but
  // a block never comes closer than BLOCK_GAP to the one above it. A lane whose content got
  // narrower moves the lanes after it left.
  const lanes = a.lanes.map((lane) =>
    reflow((kids.get(`lane:${lane.id}`) ?? []).map((k) => ({ box: k.box, s: shrink(k) }))),
  );
  const all = lanes.flat();
  if (all.length > 0) {
    const top = Math.min(...all.map((c) => c.box.y));
    const span = Math.max(...all.map((c) => c.box.y + c.box.height)) - top;
    const tallest = Math.max(
      ...lanes.map((l) => Math.max(...[...pack(l, top, 0)].map(([c, y]) => y + c.s.height)) - top),
    );
    const k = Math.min(1, tallest / span);
    let dx = 0;
    for (const items of lanes) {
      if (items.length === 0) continue;
      for (const [c, y] of pack(items, top, k)) c.s.place(c.x - dx, y);
      dx +=
        Math.max(...items.map((c) => c.box.x + c.box.width)) -
        Math.max(...items.map((c) => c.x + c.s.width));
    }
  }
  if (drag && pos.has(drag.id)) pos.set(drag.id, { x: drag.x, y: drag.y });

  // The outermost collapsed group around a card or group, whose box stands for it.
  const outer = (g: string | undefined) => chain(a.groups, g).findLast((h) => collapsed.has(h));
  const nodes = a.nodes.map((n) => {
    const o = outer(n.group);
    if (o === undefined) return { ...n, ...pos.get(n.id) };
    const box = fixed.get(o);
    if (!box) throw new Error(`collapsed group ${o} was not placed`);
    return { ...n, x: box.x, y: box.y };
  });
  const shown = nodes.filter((n) => outer(n.group) === undefined);
  const framed = frame(shown, a.lanes, a.groups, fixed);
  const boxes = new Map(framed.groups.map((g) => [g.id, g]));
  // Groups hidden inside a collapsed one keep its box (they are not drawn).
  const groups = a.groups.map((g) => {
    const o = outer(g.id);
    return boxes.get(g.id) ?? { ...g, ...(o !== undefined && fixed.get(o)) };
  });
  return { nodes, lanes: framed.lanes, groups };
}

// Moves each item left by the width given back by what is left of it (in the same rows), and up
// by the height given back above it (in the same columns), so the gaps between them stay.
type Moved = { box: Box; s: Shrunk; x: number; y: number };
function reflow(items: { box: Box; s: Shrunk }[]): Moved[] {
  const ys = (p: Box, q: Box) => p.y < q.y + q.height && q.y < p.y + p.height;
  const xs = (p: Box, q: Box) => p.x < q.x + q.width && q.x < p.x + p.width;
  // Left to right (top to bottom), so what is left of (above) an item already has its move.
  const dx = new Map<Box, number>();
  const leftToRight = items.toSorted((p, q) => p.box.x - q.box.x);
  for (const it of leftToRight) {
    const left = items.filter((j) => j.box.x + j.box.width <= it.box.x && ys(j.box, it.box));
    dx.set(it.box, Math.max(0, ...left.map((j) => (dx.get(j.box) ?? 0) + j.box.width - j.s.width)));
  }
  const dy = new Map<Box, number>();
  const topToBottom = items.toSorted((p, q) => p.box.y - q.box.y);
  for (const it of topToBottom) {
    const above = items.filter((j) => j.box.y + j.box.height <= it.box.y && xs(j.box, it.box));
    dy.set(
      it.box,
      Math.max(0, ...above.map((j) => (dy.get(j.box) ?? 0) + j.box.height - j.s.height)),
    );
  }
  return items.map((it) => ({
    box: it.box,
    x: it.box.x - (dx.get(it.box) ?? 0),
    y: it.box.y - (dy.get(it.box) ?? 0),
    s: it.s,
  }));
}

// A lane's blocks top to bottom: each at its place on the map's height scaled by `k` from `top`,
// or below the blocks above it (in its columns) with the gap there was, at most BLOCK_GAP.
const BLOCK_GAP = 32;
function pack(items: Moved[], top: number, k: number): Map<Moved, number> {
  const out = new Map<Moved, number>();
  const topToBottom = items.toSorted((p, q) => p.box.y - q.box.y);
  for (const it of topToBottom) {
    const above = [...out].filter(([j]) => j.x < it.x + it.s.width && it.x < j.x + j.s.width);
    const gap = (j: Moved) => Math.max(0, Math.min(BLOCK_GAP, it.box.y - j.box.y - j.box.height));
    out.set(
      it,
      Math.max(top + (it.box.y - top) * k, ...above.map(([j, y]) => y + j.s.height + gap(j))),
    );
  }
  return out;
}

const cardBox = (n: { x: number; y: number }): Box => ({
  x: n.x,
  y: n.y,
  width: NODE_WIDTH,
  height: NODE_HEIGHT,
});

// How far to move the new layout so the point under the pointer (or the view's centre) stays on
// the same part of the same thing: the innermost card or group box under it, or the nearest card.
export function anchorShift(
  prev: Arranged,
  next: Arranged,
  point: { x: number; y: number },
): { x: number; y: number } {
  const all = (m: Arranged) => [...m.nodes.map((n) => ({ id: n.id, ...cardBox(n) })), ...m.groups];
  const has = (b: Box) =>
    point.x >= b.x && point.x <= b.x + b.width && point.y >= b.y && point.y <= b.y + b.height;
  const dist = (b: Box) => Math.hypot(b.x + b.width / 2 - point.x, b.y + b.height / 2 - point.y);
  const before = all(prev);
  const under = before.filter(has).toSorted((p, q) => p.width * p.height - q.width * q.height)[0];
  const anchor = under ?? before.toSorted((p, q) => dist(p) - dist(q))[0];
  const after = anchor && all(next).find((b) => b.id === anchor.id);
  if (!anchor || !after) return { x: 0, y: 0 };
  // Where the point was across the box (0..1), kept across the new box.
  const fx = Math.min(1, Math.max(0, (point.x - anchor.x) / anchor.width));
  const fy = Math.min(1, Math.max(0, (point.y - anchor.y) / anchor.height));
  return { x: point.x - (after.x + fx * after.width), y: point.y - (after.y + fy * after.height) };
}
