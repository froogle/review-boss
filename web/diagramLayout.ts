import type { ELK, ElkNode } from 'elkjs/lib/elk-api';

import type { Diagram, DiagramGroup, DiagramLayer, DiagramLayout, DiagramNode } from './api';
import { type BlockItem, layoutBlock } from './diagramBlock';
import { resolveLanes } from './diagramLanes';

// Fixed card size for every diagram node; labels longer than this truncate.
export const NODE_WIDTH = 208;
export const NODE_HEIGHT = 56;

// Lane and group framing (flow coordinates, so they scale with zoom).
const LANE_PAD = 24; // between a lane's separator and its cards
const LANE_HEADER = 64; // room above the top card for the lane label
const LANE_FOOT = 32;
export const GROUP_PAD = 14;
const GROUP_HEADER = 30; // room for the group label
const GROUP_GAP = 16; // between a user-placed card and one pushed below it
const DROP_INSET = 8; // a dropped card stays this far inside an inner separator

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Lane extends Box {
  id: string;
  label: string;
}
export interface GroupBox extends Box {
  id: string;
  label: string;
  layer: string;
  parent?: string; // the group whose box this one sits in (#35)
}

// A node with its resolved lane (always set) and group (if any), and its card's top-left.
export interface PlacedNode extends DiagramNode {
  layer: string;
  x: number;
  y: number;
}

// The automatic layout: what ELK made of the map, before the user's layout is applied.
export interface AutoLayout {
  layers: DiagramLayer[];
  groups: DiagramGroup[];
  nodes: PlacedNode[];
}

// What is drawn: cards, the lanes behind them and the group boxes around them.
export interface Arranged {
  nodes: PlacedNode[];
  lanes: Lane[];
  groups: GroupBox[];
}

let elk: Promise<ELK> | undefined;

// ELK runs in a Web Worker in the browser, so a big layout never blocks the UI. jsdom
// (tests) has no Worker, so there it runs in-thread from the bundled build.
function getElk(): Promise<ELK> {
  // eslint-disable-next-line unicorn/no-top-level-assignment-in-function -- one ELK instance (and worker) per page, created on first use
  elk ??=
    typeof Worker === 'undefined'
      ? import('elkjs/lib/elk.bundled.js').then(({ default: Elk }) => new Elk())
      : Promise.all([
          import('elkjs/lib/elk-api.js'),
          import('elkjs/lib/elk-worker.min.js?url'),
        ]).then(([{ default: Elk }, { default: workerUrl }]) => new Elk({ workerUrl }));
  return elk;
}

const groupKey = (id: string) => `\0group:${id}`;

type Block = ReturnType<typeof layoutBlock>;
type Laned = DiagramNode & { layer: string };

// Left to right, one lane per layer (ELK partitioning keeps every node in its layer's column,
// even against a back edge), with each top-level group laid out as one block: its cards and
// sub-groups (#35, each a block of its own) as a small graph under the group label (layoutBlock,
// #34). Edges into a group are attached to the group block for ordering, and edges inside a lane
// are left out so each lane stays one column of blocks (the map has to fit beside the code pane);
// React Flow draws the real edges between cards.
export async function layoutDiagram(diagram: Diagram): Promise<AutoLayout> {
  const { layers, groups, nodes } = resolveLanes(diagram);
  const parentOf = new Map<string, string>();
  for (const g of groups) if (g.parent !== undefined) parentOf.set(g.id, g.parent);
  const itemIn = nesting(nodes, parentOf);
  const blocks = layOutBlocks(groups, nodes, diagram.edges, itemIn);
  const result = await (
    await getElk()
  ).layout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.partitioning.activate': 'true',
      'elk.spacing.nodeNode': '32',
      // Room between columns for two lane paddings around a separator.
      'elk.layered.spacing.nodeNodeBetweenLayers': String(2 * LANE_PAD + 24),
      'elk.spacing.componentComponent': '48',
      'elk.separateConnectedComponents': 'false',
    },
    children: topLevelBlocks(layers, groups, nodes, blocks),
    edges: blockEdges(nodes, diagram.edges, itemIn),
  });
  const pos = new Map((result.children ?? []).map((c) => [c.id, { x: c.x ?? 0, y: c.y ?? 0 }]));
  // Top-left of a node or group key: inside its group's block, below the group label.
  const at = (key: string, group: string | undefined): { x: number; y: number } => {
    const p = group === undefined ? pos.get(key) : blocks.get(group)?.positions.get(key);
    if (!p) throw new Error(`no position for ${key} from the layout`);
    if (group === undefined) return p;
    const g = at(groupKey(group), parentOf.get(group));
    return { x: g.x + GROUP_PAD + p.x, y: g.y + GROUP_HEADER + p.y };
  };
  return {
    layers,
    groups,
    nodes: nodes.map((n) => ({ ...n, ...at(n.id, n.group) })),
  };
}

// The item a node is in at the level of group `g` (undefined = top level): the node itself,
// or the sub-group of `g` it is (somewhere) inside.
function nesting(
  nodes: Laned[],
  parentOf: Map<string, string>,
): (id: string, g: string | undefined) => string | null {
  const groupOf = new Map(nodes.map((n) => [n.id, n.group]));
  return (id, g) => {
    let item = id;
    for (let at = groupOf.get(id); ; at = parentOf.get(at)) {
      if (at === g) return item;
      if (at === undefined) return null;
      item = groupKey(at);
    }
  };
}

const blockSize = (b: Block) => ({
  width: b.width + 2 * GROUP_PAD,
  height: GROUP_HEADER + b.height + GROUP_PAD,
});

// The block of every group with something in it, by group id: its cards and the blocks of its
// sub-groups, laid out along the edges between them.
function layOutBlocks(
  groups: DiagramGroup[],
  nodes: Laned[],
  edges: { from: string; to: string }[],
  itemIn: (id: string, g: string | undefined) => string | null,
): Map<string, Block> {
  const blocks = new Map<string, Block>();
  // Lays out group `g`'s block, or nothing for a group with nothing in it.
  const layOut = (g: string): Block | undefined => {
    const items: BlockItem[] = [];
    for (const c of groups) {
      if (c.parent !== g) continue;
      const sub = layOut(c.id);
      if (sub) items.push({ id: groupKey(c.id), ...blockSize(sub) });
    }
    for (const n of nodes)
      if (n.group === g) items.push({ id: n.id, width: NODE_WIDTH, height: NODE_HEIGHT });
    if (items.length === 0) return undefined;
    const inner: { from: string; to: string }[] = [];
    for (const e of edges) {
      const from = itemIn(e.from, g);
      const to = itemIn(e.to, g);
      if (from !== null && to !== null) inner.push({ from, to });
    }
    const b = layoutBlock(items, inner);
    blocks.set(g, b);
    return b;
  };
  for (const g of groups) if (g.parent === undefined) layOut(g.id);
  return blocks;
}

// What ELK places: the top-level group blocks and the cards in no group, each in its lane.
function topLevelBlocks(
  layers: DiagramLayer[],
  groups: DiagramGroup[],
  nodes: Laned[],
  blocks: Map<string, Block>,
): ElkNode[] {
  const partition = new Map(layers.map((l, i) => [l.id, i]));
  const children: ElkNode[] = [];
  for (const g of groups) {
    const b = blocks.get(g.id);
    if (!b || g.parent !== undefined) continue;
    children.push({
      id: groupKey(g.id),
      ...blockSize(b),
      layoutOptions: { 'elk.partitioning.partition': String(partition.get(g.layer)) },
    });
  }
  for (const n of nodes) {
    if (n.group !== undefined) continue;
    children.push({
      id: n.id,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      layoutOptions: { 'elk.partitioning.partition': String(partition.get(n.layer)) },
    });
  }
  return children;
}

// The edges between top-level blocks across lanes, once per pair.
function blockEdges(
  nodes: Laned[],
  edges: { from: string; to: string }[],
  itemIn: (id: string, g: string | undefined) => string | null,
): { id: string; sources: string[]; targets: string[] }[] {
  const layerOf = new Map(nodes.map((n) => [n.id, n.layer]));
  const block = (id: string) => {
    const item = itemIn(id, undefined); // at the top level every node is in some item
    if (item === null) throw new Error(`node ${id} is in no top-level block`);
    return item;
  };
  const pairs = new Set<string>();
  const out: { id: string; sources: string[]; targets: string[] }[] = [];
  for (const e of edges) {
    if (layerOf.get(e.from) === layerOf.get(e.to)) continue;
    const [from, to] = [block(e.from), block(e.to)];
    const key = `${from}\0${to}`;
    if (pairs.has(key)) continue;
    pairs.add(key);
    out.push({ id: `e${out.length}`, sources: [from], targets: [to] });
  }
  return out;
}

// Applies the user's layout to the automatic one (entries for nodes, lanes or groups no longer on
// the map are ignored; a group must be in the node's lane), then frames lanes and groups around
// wherever the cards now are. A card the user never moved (one an expansion just added, say)
// is pushed down until it is clear of every card the user placed.
export function arrange(auto: AutoLayout, layout: DiagramLayout): Arranged {
  const layerIds = new Set(auto.layers.map((l) => l.id));
  const groupLayer = new Map(auto.groups.map((g) => [g.id, g.layer]));
  const nodes = auto.nodes.map((n) => {
    const saved = layout.layers[n.id];
    const layer = saved !== undefined && layerIds.has(saved) ? saved : n.layer;
    const savedGroup = layout.groups[n.id];
    const wanted = savedGroup === undefined ? n.group : savedGroup; // null: ungrouped by the user
    const { group: _group, ...rest } = n;
    return {
      ...rest,
      layer,
      ...(wanted !== undefined &&
        wanted !== null &&
        groupLayer.get(wanted) === layer && { group: wanted }),
      ...layout.positions[n.id],
    };
  });
  const placedByUser = nodes.filter((n) => layout.positions[n.id] !== undefined);
  const hit = (n: PlacedNode) =>
    placedByUser.find((m) => m.id !== n.id && boxesOverlap(card(n), card(m)));
  for (const n of nodes) {
    if (layout.positions[n.id] !== undefined) continue;
    for (let m = hit(n); m; m = hit(n)) n.y = m.y + NODE_HEIGHT + GROUP_GAP;
  }
  return { nodes, ...frame(nodes, auto.layers, auto.groups) };
}

const card = (n: PlacedNode): Box => ({ x: n.x, y: n.y, width: NODE_WIDTH, height: NODE_HEIGHT });

const boxesOverlap = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const span = (boxes: Box[]) => ({
  minX: Math.min(...boxes.map((b) => b.x)),
  maxX: Math.max(...boxes.map((b) => b.x + b.width)),
  minY: Math.min(...boxes.map((b) => b.y)),
  maxY: Math.max(...boxes.map((b) => b.y + b.height)),
});

// Lanes and group boxes around the cards. `fixed`: groups drawn at a box of their own (collapsed,
// diagramLod.ts compactMap) rather than around their cards.
export function frame(
  nodes: PlacedNode[],
  layers: DiagramLayer[],
  groupDefs: DiagramGroup[],
  fixed = new Map<string, Box>(),
): { lanes: Lane[]; groups: GroupBox[] } {
  const groups = groupBoxes(nodes, groupDefs, fixed);
  return { lanes: laneBoxes(nodes, layers, groups), groups };
}

// The group boxes around their cards and sub-groups, or at their `fixed` box.
function groupBoxes(
  nodes: PlacedNode[],
  groupDefs: DiagramGroup[],
  fixed: Map<string, Box>,
): GroupBox[] {
  // Innermost first, so a group's box can take in the boxes of its sub-groups (#35).
  const depth = (g: DiagramGroup): number => {
    const p = groupDefs.find((h) => h.id === g.parent);
    return p ? depth(p) + 1 : 0;
  };
  const boxes = new Map<string, GroupBox>();
  const innermostFirst = groupDefs.toSorted((a, b) => depth(b) - depth(a));
  for (const g of innermostFirst) {
    const own = fixed.get(g.id);
    if (own) {
      boxes.set(g.id, { ...g, ...own });
      continue;
    }
    const inner = [
      ...nodes.filter((n) => n.group === g.id).map(card),
      ...groupDefs.filter((c) => c.parent === g.id).flatMap((c) => boxes.get(c.id) ?? []),
    ];
    if (inner.length === 0) continue;
    const s = span(inner);
    boxes.set(g.id, {
      ...g,
      x: s.minX - GROUP_PAD,
      y: s.minY - GROUP_HEADER,
      width: s.maxX - s.minX + 2 * GROUP_PAD,
      height: s.maxY - s.minY + GROUP_HEADER + GROUP_PAD,
    });
  }
  return groupDefs.flatMap((g) => boxes.get(g.id) ?? []);
}

// The lanes with something in them, side by side around their cards and group boxes.
function laneBoxes(nodes: PlacedNode[], layers: DiagramLayer[], groups: GroupBox[]): Lane[] {
  const used = layers
    .map((l) => ({
      ...l,
      s: span([
        ...nodes.filter((n) => n.layer === l.id).map(card),
        ...groups.filter((g) => g.layer === l.id),
      ]),
    }))
    .filter((l) => Number.isFinite(l.s.minX));
  if (used.length === 0) return [];
  const all = span(
    used.map((l) => ({
      x: l.s.minX,
      y: l.s.minY,
      width: l.s.maxX - l.s.minX,
      height: l.s.maxY - l.s.minY,
    })),
  );
  const top = all.minY - LANE_HEADER;
  const bottom = all.maxY + LANE_FOOT;
  // Separators sit midway between neighbouring lanes' contents.
  const cut = (a: (typeof used)[number], b: (typeof used)[number]) => (a.s.maxX + b.s.minX) / 2;
  return used.map((l, i) => {
    const prev = used[i - 1];
    const next = used[i + 1];
    const left = prev ? cut(prev, l) : l.s.minX - LANE_PAD;
    const right = next ? cut(l, next) : l.s.maxX + LANE_PAD;
    return { id: l.id, label: l.label, x: left, y: top, width: right - left, height: bottom - top };
  });
}

// Where card `id` dropped at `position` (its top-left) belongs, judged by its centre against the
// lanes and groups as drawn before the drag: the lane under it, and the innermost group box under
// it in that lane; over no group box, it stays in its own group when that is in this lane (the box
// then grows around it, since arrange frames a group around its cards), else it is ungrouped.
// The card is nudged back inside an inner separator so lanes don't overlap.
export function dropTarget(
  a: Arranged,
  id: string,
  position: { x: number; y: number },
): { layer: string; group: string | null; position: { x: number; y: number } } {
  const cx = position.x + NODE_WIDTH / 2;
  const cy = position.y + NODE_HEIGHT / 2;
  const i = Math.max(
    0,
    a.lanes.findLastIndex((l) => cx >= l.x),
  );
  const lane = a.lanes[i];
  if (!lane) throw new Error('a card was dropped on a map without lanes');
  let x = position.x;
  if (i > 0) x = Math.max(x, lane.x + DROP_INSET);
  if (i < a.lanes.length - 1) x = Math.min(x, lane.x + lane.width - DROP_INSET - NODE_WIDTH);
  // The innermost (smallest) box under it: a sub-group rather than the group around it (#35).
  const under = a.groups
    .filter(
      (g) =>
        g.layer === lane.id &&
        cx >= g.x &&
        cx <= g.x + g.width &&
        cy >= g.y &&
        cy <= g.y + g.height,
    )
    .toSorted((g, h) => g.width * g.height - h.width * h.height)[0];
  const own = a.nodes.find((n) => n.id === id)?.group;
  const kept =
    own !== undefined && a.groups.some((g) => g.id === own && g.layer === lane.id) ? own : null;
  return { layer: lane.id, group: under?.id ?? kept, position: { x, y: position.y } };
}
