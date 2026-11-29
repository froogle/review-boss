import { describe, expect, it } from 'vitest';

import type { Diagram } from './api';
import { diagramEdges, focusOf } from './diagramEdges';
import type { PlacedNode } from './diagramLayout';

// Two lanes: a page that renders a table (same lane, which renders a badge and a row), and a
// controller in the next lane that the page calls.
const graph: Diagram = {
  nodes: [],
  edges: [
    { from: 'page', to: 'table', label: 'renders', why: 'The page renders the line items table.' },
    { from: 'table', to: 'badge', label: 'status column' },
    { from: 'table', to: 'row', label: 'expand row' },
    { from: 'page', to: 'ctrl', label: 'POST /orders/refresh-everything-now' },
    { from: 'other', to: 'ctrl' },
    { from: 'ctrl', to: 'badge', label: 'broadcasts' }, // backward: from the right lane to the left one
  ],
};
const at = (id: string, layer: string, y: number, changed = false): PlacedNode => ({
  id,
  label: id,
  kind: 'ui',
  layer,
  files: [],
  changed,
  x: layer === 'ui' ? 0 : 400,
  y,
});
const placed = [
  at('page', 'ui', 0, true),
  at('table', 'ui', 80),
  at('badge', 'ui', 160),
  at('row', 'ui', 240),
  at('other', 'ui', 320),
  at('ctrl', 'api', 0),
];
const edge = (edges: ReturnType<typeof diagramEdges>, from: string, to: string) => {
  const e = edges.find((d) => d.source === from && d.target === to);
  if (!e) throw new Error(`no edge ${from} -> ${to}`);
  return e;
};
// The order Array#sort gives strings by default (UTF-16 code units).
const byCodeUnit = (x: string, y: string) => Number(x > y) - Number(x < y);

describe('diagram edges (#28)', () => {
  it('routes edges inside a lane as short orthogonal connectors beside the cards, one trunk per caller', () => {
    const edges = diagramEdges(graph, placed, null);
    const inLane = edge(edges, 'page', 'table');
    expect(inLane).toMatchObject({
      type: 'smoothstep',
      sourceHandle: 'lane-out',
      targetHandle: 'lane-in',
    });
    // The table's two edges share one trunk (bundled); the page's trunk is a separate one.
    const [badge, row] = [edge(edges, 'table', 'badge'), edge(edges, 'table', 'row')];
    expect(badge.pathOptions).toEqual(row.pathOptions);
    expect(badge.pathOptions).not.toEqual(inLane.pathOptions);
    // Across lanes: right side to left side, as before.
    expect(edge(edges, 'page', 'ctrl')).toMatchObject({ sourceHandle: 'out', targetHandle: 'in' });
    expect(edge(edges, 'page', 'ctrl').type).not.toBe('smoothstep');
  });

  it('gives every edge an arrowhead; labels show across lanes (cut short), not inside a lane', () => {
    const edges = diagramEdges(graph, placed, null);
    for (const e of edges) expect(e.markerEnd).toBeTruthy();
    expect(edge(edges, 'page', 'ctrl').label).toBe('POST /orders/refresh-…');
    expect(edge(edges, 'page', 'table').label).toBeUndefined();
    // Edges that don't touch a changed node stay dashed.
    expect(edge(edges, 'other', 'ctrl').className).toMatch(/secondary/);
  });

  it('routes a backward edge (to a lane on the left) from the left side of its source to the right side of its target', () => {
    const back = edge(diagramEdges(graph, placed, null), 'ctrl', 'badge');
    expect(back).toMatchObject({
      type: 'smoothstep',
      sourceHandle: 'back-out',
      targetHandle: 'back-in',
    });
  });

  it('focusing a node marks its outgoing and incoming edges, shows their full labels and dims the rest', () => {
    const edges = diagramEdges(graph, placed, 'table');
    // Inside a lane the label stays off even when focused: many children would pile labels up in the gutter.
    expect(edge(edges, 'table', 'badge')).toMatchObject({
      label: undefined,
      className: expect.stringMatching(/focus-out/) as unknown,
    });
    expect(edge(edges, 'page', 'table')).toMatchObject({
      label: undefined,
      className: expect.stringMatching(/focus-in/) as unknown,
    });
    expect(edge(diagramEdges(graph, placed, 'page'), 'page', 'ctrl').label).toBe(
      'POST /orders/refresh-everything-now',
    );
    expect(edge(edges, 'page', 'table').markerEnd).not.toEqual(
      edge(edges, 'table', 'badge').markerEnd,
    );
    expect(edge(edges, 'page', 'ctrl')).toMatchObject({
      label: undefined,
      className: expect.stringMatching(/dimmed/) as unknown,
    });
    // Focused edges draw above the rest.
    expect(edge(edges, 'table', 'badge').zIndex).toBeGreaterThan(
      edge(edges, 'page', 'ctrl').zIndex ?? 0,
    );
  });

  it('runs a link inside a group to a card in a lower row straight down, bottom to top (#34)', () => {
    const grouped = [
      { ...at('table', 'ui', 0), group: 'g' },
      { ...at('badge', 'ui', 80), group: 'g' },
      { ...at('row', 'ui', 80), x: 230, group: 'g' },
      { ...at('page', 'ui', 300) }, // same lane, not in the group
    ];
    const g: Diagram = {
      nodes: [],
      edges: [
        { from: 'table', to: 'badge' },
        { from: 'table', to: 'row' },
        { from: 'badge', to: 'row' },
        { from: 'table', to: 'page' },
      ],
    };
    const edges = diagramEdges(g, grouped, null);
    for (const to of ['badge', 'row'])
      expect(edge(edges, 'table', to)).toMatchObject({
        type: 'smoothstep',
        sourceHandle: 'down-out',
        targetHandle: 'down-in',
      });
    // Side by side in one row: side to side. Out of the group: the lane connectors as before.
    expect(edge(edges, 'badge', 'row')).toMatchObject({ sourceHandle: 'out', targetHandle: 'in' });
    expect(edge(edges, 'table', 'page')).toMatchObject({
      sourceHandle: 'lane-out',
      targetHandle: 'lane-in',
    });
  });

  it("knows a focused node's neighbours", () => {
    expect([...(focusOf(graph, 'badge') ?? [])].toSorted(byCodeUnit)).toEqual([
      'badge',
      'ctrl',
      'table',
    ]);
    expect([...(focusOf(graph, 'table') ?? [])].toSorted(byCodeUnit)).toEqual([
      'badge',
      'page',
      'row',
      'table',
    ]);
    expect(focusOf(graph, null)).toBeNull();
  });
});
