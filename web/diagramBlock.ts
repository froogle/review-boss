// How the cards inside a group are laid out (#34): as a small layered graph along the group's own
// edges, callers in a row above what they use and siblings side by side, rows of more than
// MAX_COLS cards wrapped into balanced rows; a group without internal edges is a compact grid
// (2-3 columns; a pair stays one above the other, which keeps its lane narrow).
// Cards with no edge inside the group come last, as a grid. Positions are relative to the
// block's top-left; layered rows are centred on the widest row.
const MAX_COLS = 3;
const ROW_GAP = 16;
const COL_GAP = 24;

type Edge = { from: string; to: string };

export interface BlockItem {
  id: string;
  width: number;
  height: number;
}

export function layoutBlock(
  items: BlockItem[],
  edges: Edge[],
): { positions: Map<string, { x: number; y: number }>; width: number; height: number } {
  const ids = new Set(items.map((i) => i.id));
  const inner = edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
  const linked = new Set(inner.flatMap((e) => [e.from, e.to]));
  const order = orderMembers(items, inner);
  const rows = inner.length > 0 ? layeredRows(order, inner, linked) : [];
  const layered = rows.length;
  const loose = order.filter((m) => !linked.has(m.id));
  let cols = MAX_COLS;
  if (loose.length <= 2)
    cols = 1; // two unrelated cards: one above the other
  else if (loose.length <= 4) cols = 2;
  for (let i = 0; i < loose.length; i += cols) rows.push(loose.slice(i, i + cols));

  const rowWidth = (row: BlockItem[]) =>
    row.reduce((w, m) => w + m.width, 0) + (row.length - 1) * COL_GAP;
  const width = Math.max(0, ...rows.map(rowWidth));
  const positions = new Map<string, { x: number; y: number }>();
  let y = 0;
  for (const [r, row] of rows.entries()) {
    let x = r < layered ? (width - rowWidth(row)) / 2 : 0; // the grid is left-aligned, in columns
    for (const m of row) {
      positions.set(m.id, { x, y });
      x += m.width + COL_GAP;
    }
    y += Math.max(...row.map((m) => m.height)) + ROW_GAP;
  }
  return { positions, width, height: Math.max(0, y - ROW_GAP) };
}

// Topological order of the linked cards (a cycle is broken at the card that comes first along the
// edges), then each card one row below the lowest card that uses it.
function depths(linked: BlockItem[], predsOf: (id: string) => string[]): Map<string, number> {
  const depth = new Map<string, number>();
  const left = [...linked];
  while (left.length > 0) {
    const i = Math.max(
      0,
      left.findIndex((m) => predsOf(m.id).every((p) => depth.has(p))),
    );
    const [m] = left.splice(i, 1);
    if (!m) throw new Error(`no card at ${i} of ${left.length + 1} left to rank`);
    const above = predsOf(m.id)
      .map((p) => depth.get(p))
      .filter((d) => d !== undefined);
    depth.set(m.id, Math.max(-1, ...above) + 1);
  }
  return depth;
}

// A row of more than MAX_COLS cards, wrapped into balanced rows.
function wrapRow(layer: BlockItem[]): BlockItem[][] {
  const split = Math.ceil(layer.length / MAX_COLS);
  const per = Math.ceil(layer.length / split);
  const rows: BlockItem[][] = [];
  for (let i = 0; i < layer.length; i += per) rows.push(layer.slice(i, i + per));
  return rows;
}

// The linked cards as a layered graph along the group's own edges, row by row.
function layeredRows(order: BlockItem[], inner: Edge[], linked: Set<string>): BlockItem[][] {
  const preds = new Map(
    order.map((m) => [m.id, inner.filter((e) => e.to === m.id).map((e) => e.from)]),
  );
  const predsOf = (id: string) => preds.get(id) ?? []; // every card in `order` has an entry
  const depth = depths(
    order.filter((m) => linked.has(m.id)),
    predsOf,
  );
  // Rows by depth, each in `order`. Depths are contiguous (a card is one below its deepest
  // caller), so the array has no holes.
  const layers: BlockItem[][] = [];
  for (const m of order) {
    const d = depth.get(m.id);
    if (d === undefined) continue;
    const layer = layers[d] ?? [];
    layer.push(m);
    layers[d] = layer;
  }
  // Within a row, under the cards that use them (mean column of their callers above).
  const col = new Map<string, number>();
  const bary = (m: BlockItem) => {
    const cs = predsOf(m.id)
      .map((p) => col.get(p))
      .filter((c) => c !== undefined);
    return cs.length > 0 ? cs.reduce((a, b) => a + b, 0) / cs.length : Infinity;
  };
  const rows: BlockItem[][] = [];
  for (const layer of layers) {
    // Ties (and two without callers placed: Infinity - Infinity) keep `order`: the sort is stable.
    layer.sort((a, b) => {
      const d = bary(a) - bary(b);
      return Number.isNaN(d) ? 0 : d;
    });
    for (const row of wrapRow(layer)) {
      for (const [j, m] of row.entries()) col.set(m.id, j - (row.length - 1) / 2);
      rows.push(row);
    }
  }
  return rows;
}

// Top to bottom along the edges inside a group: each node right under what uses it (depth-first),
// so connectors inside the group stay short and don't cross.
function orderMembers<T extends { id: string }>(members: T[], edges: Edge[]): T[] {
  const ids = new Set(members.map((m) => m.id));
  const inner = edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
  const byId = new Map(members.map((m) => [m.id, m]));
  const seen = new Set<string>();
  const out: T[] = [];
  const visit = (m: T) => {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    out.push(m);
    for (const e of inner) {
      const next = e.from === m.id ? byId.get(e.to) : undefined;
      if (next) visit(next);
    }
  };
  for (const m of members) if (inner.every((e) => e.to !== m.id)) visit(m);
  for (const m of members) visit(m); // cycles
  return out;
}
