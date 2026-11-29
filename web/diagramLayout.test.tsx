import { describe, expect, it } from 'vitest';

import type { Diagram, DiagramNode, NodeKind } from './api';
import {
  arrange,
  type Arranged,
  type Box,
  dropTarget,
  layoutDiagram,
  NODE_HEIGHT,
  NODE_WIDTH,
} from './diagramLayout';
import { fdnLayered, fdnLegacy, fdnNested, withId } from './testing/diagramFixtures';

const node = (
  id: string,
  layer?: string,
  group?: string,
  kind: NodeKind = 'service',
): DiagramNode => ({
  id,
  label: id,
  kind,
  files: [],
  changed: false,
  ...(layer !== undefined && { layer }),
  ...(group !== undefined && { group }),
});

// A Rails-ish map: views -> controllers -> services -> models, two feature groups.
const rails: Diagram = {
  layers: [
    { id: 'views', label: 'Views' },
    { id: 'controllers', label: 'Controllers' },
    { id: 'services', label: 'Services' },
    { id: 'models', label: 'Models' },
    { id: 'jobs', label: 'Jobs' }, // no node is in it
  ],
  groups: [
    { id: 'fdn-page', label: 'FDN page', layer: 'views' },
    { id: 'fdn-svc', label: 'FDN service', layer: 'services' },
  ],
  nodes: [
    node('fdn-show', 'views', 'fdn-page', 'ui'),
    node('fdn-chart', 'views', 'fdn-page', 'ui'),
    node('nav', 'views', undefined, 'ui'),
    node('fdn-ctrl', 'controllers', undefined, 'controller'),
    node('fdn-calc', 'services', 'fdn-svc'),
    node('fdn-export', 'services', 'fdn-svc'),
    node('mailer', 'services'),
    node('report', 'models', undefined, 'model'),
  ],
  edges: [
    { from: 'fdn-show', to: 'fdn-chart' },
    { from: 'fdn-show', to: 'fdn-ctrl' },
    { from: 'nav', to: 'fdn-ctrl' },
    { from: 'fdn-ctrl', to: 'fdn-calc' },
    { from: 'fdn-ctrl', to: 'fdn-export' },
    { from: 'fdn-calc', to: 'report' },
    { from: 'fdn-export', to: 'mailer' },
    // A back edge (model calling up into a service) must not pull the model left of it.
    { from: 'report', to: 'fdn-calc' },
  ],
};

const empty = { positions: {}, layers: {}, groups: {} };
const GROUP_INSET = 14; // a group's padding around its cards (diagramLayout.ts GROUP_PAD)
const inside = (b: Box, x: number, y: number, w = NODE_WIDTH, h = NODE_HEIGHT) =>
  x >= b.x && y >= b.y && x + w <= b.x + b.width && y + h <= b.y + b.height;
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

// Every card's box, for the overlap checks.
const cardBox = (n: { x: number; y: number }) => ({
  x: n.x,
  y: n.y,
  width: NODE_WIDTH,
  height: NODE_HEIGHT,
});
const firstLane = (a: Arranged) => {
  const [lane] = a.lanes;
  if (!lane) throw new Error('no lanes');
  return lane;
};
// The order Array#sort gives strings by default (UTF-16 code units).
const byCodeUnit = (x: string, y: string) => Number(x > y) - Number(x < y);

async function arranged(d: Diagram): Promise<Arranged> {
  return arrange(await layoutDiagram(d), empty);
}

describe('layoutDiagram + arrange: lanes and groups (#23)', () => {
  it("puts every node in its layer's lane, lanes left to right in the declared order, empty layers left out", async () => {
    const a = await arranged(rails);
    expect(a.lanes.map((l) => l.label)).toEqual(['Views', 'Controllers', 'Services', 'Models']);
    let prev = firstLane(a);
    for (const lane of a.lanes.slice(1)) {
      expect(lane.x).toBeGreaterThanOrEqual(prev.x + prev.width);
      prev = lane;
    }
    for (const n of a.nodes) {
      const lane = withId(a.lanes, n.layer);
      expect(inside(lane, n.x, n.y), `${n.id} in ${lane.id}`).toBe(true);
    }
    // Lanes share one top (labels in a row) and reach below the lowest node.
    expect(new Set(a.lanes.map((l) => l.y)).size).toBe(1);
    expect(Math.min(...a.nodes.map((n) => n.y))).toBeGreaterThan(firstLane(a).y);
  });

  it('draws each group as a box around its nodes, inside its lane, clear of other nodes', async () => {
    const a = await arranged(rails);
    expect(a.groups.map((g) => g.label)).toEqual(['FDN page', 'FDN service']);
    for (const g of a.groups) {
      expect(inside(withId(a.lanes, g.layer), g.x, g.y, g.width, g.height)).toBe(true);
      const members = a.nodes.filter((m) => m.group === g.id);
      const others = a.nodes.filter((m) => m.group !== g.id);
      for (const n of members) expect(inside(g, n.x, n.y), `${n.id} in ${g.id}`).toBe(true);
      for (const n of others)
        expect(overlaps(g, cardBox(n)), `${n.id} clear of ${g.id}`).toBe(false);
    }
    // No two cards overlap.
    const cards = a.nodes.map(cardBox);
    for (const [i, c] of cards.entries()) {
      const later = cards.slice(i + 1);
      for (const d of later) expect(overlaps(c, d)).toBe(false);
    }
  });

  it('lays out a map stored before layers existed in lanes by kind, in a fixed order', async () => {
    const a = await arranged({
      nodes: [
        node('db', undefined, undefined, 'db'),
        node('page', undefined, undefined, 'ui'),
        node('svc'),
        node('api', undefined, undefined, 'external'),
      ],
      edges: [
        { from: 'page', to: 'svc' },
        { from: 'svc', to: 'db' },
      ],
    });
    expect(a.lanes.map((l) => l.label)).toEqual(['UI', 'Services', 'Data', 'External']);
    expect(a.groups).toEqual([]);
    const x = (id: string) => withId(a.nodes, id).x;
    expect(x('page')).toBeLessThan(x('svc'));
    expect(x('svc')).toBeLessThan(x('db'));
    expect(x('db')).toBeLessThan(x('api'));
  });
});

describe("the user's layout (dragging nodes)", () => {
  it('moves a dragged node, and the lanes and its group follow it', async () => {
    const auto = await layoutDiagram(rails);
    const before = arrange(auto, empty);
    const chart = withId(before.nodes, 'fdn-chart');
    const page = withId(before.groups, 'fdn-page');
    const after = arrange(auto, {
      ...empty,
      positions: { 'fdn-chart': { x: chart.x, y: chart.y + 400 } },
    });
    expect(after.nodes.find((n) => n.id === 'fdn-chart')).toMatchObject({
      x: chart.x,
      y: chart.y + 400,
    });
    const grown = withId(after.groups, 'fdn-page');
    expect(grown.height).toBeGreaterThan(page.height + 300);
    const lane = firstLane(after);
    expect(lane.height).toBeGreaterThanOrEqual(grown.y + grown.height - lane.y);
  });

  it('drops into the lane and group under the card; another lane takes it out of its group', async () => {
    const auto = await layoutDiagram(rails);
    const a = arrange(auto, empty);
    const svcGroup = withId(a.groups, 'fdn-svc');
    const models = withId(a.lanes, 'models');

    // "nav" (a view) dropped onto the FDN service box: Services lane, FDN service group.
    expect(dropTarget(a, 'nav', { x: svcGroup.x + 8, y: svcGroup.y + 30 })).toMatchObject({
      layer: 'services',
      group: 'fdn-svc',
    });
    // "fdn-calc" dropped in the Models lane: its group is in Services, so it leaves it.
    const drop = dropTarget(a, 'fdn-calc', { x: models.x + 20, y: models.y + models.height + 200 });
    expect(drop).toMatchObject({ layer: 'models', group: null });

    const moved = arrange(auto, {
      positions: { 'fdn-calc': drop.position },
      layers: { 'fdn-calc': drop.layer },
      groups: { 'fdn-calc': drop.group },
    });
    const calc = withId(moved.nodes, 'fdn-calc');
    expect([calc.layer, calc.group]).toEqual(['models', undefined]);
    // The group shrinks to what is left in it.
    expect(withId(moved.groups, 'fdn-svc').height).toBeLessThan(svcGroup.height);
  });

  it('keeps a card dropped outside its group box (same lane, no other group there) in its group, which grows around it', async () => {
    const auto = await layoutDiagram(rails);
    const a = arrange(auto, empty);
    const svc = withId(a.groups, 'fdn-svc');
    const at = { x: svc.x + GROUP_INSET, y: svc.y + svc.height + 300 };
    const drop = dropTarget(a, 'fdn-calc', at);
    expect(drop).toMatchObject({ layer: 'services', group: 'fdn-svc' });

    const moved = arrange(auto, {
      positions: { 'fdn-calc': drop.position },
      layers: { 'fdn-calc': drop.layer },
      groups: { 'fdn-calc': drop.group },
    });
    const grown = withId(moved.groups, 'fdn-svc');
    expect(inside(grown, drop.position.x, drop.position.y)).toBe(true);
    // Tight around its members: no gap left where the card was.
    const others = moved.nodes.filter((n) => n.group === 'fdn-svc');
    expect(grown.y + grown.height).toBe(Math.max(...others.map((n) => n.y + NODE_HEIGHT)) + 14);
    // The lane re-fits around the grown group.
    const lane = withId(moved.lanes, 'services');
    expect(lane.y + lane.height).toBeGreaterThanOrEqual(grown.y + grown.height);
  });

  it('keeps a dropped card inside the lane it was dropped in rather than across a separator', async () => {
    const a = arrange(await layoutDiagram(rails), empty);
    const ctrl = withId(a.lanes, 'controllers');
    // Centre just inside Controllers, right edge well into Services.
    const drop = dropTarget(a, 'fdn-ctrl', {
      x: ctrl.x + ctrl.width - NODE_WIDTH / 2 - 4,
      y: ctrl.y + 200,
    });
    expect(drop.layer).toBe('controllers');
    expect(drop.position.x + NODE_WIDTH).toBeLessThanOrEqual(ctrl.x + ctrl.width);
  });

  it('moves an automatically placed card (e.g. new after an expansion) off a card the user put there', async () => {
    const auto = await layoutDiagram(rails);
    const nav = withId(arrange(auto, empty).nodes, 'nav');
    // The user dragged fdn-ctrl onto the spot where nav is laid out.
    const a = arrange(auto, {
      ...empty,
      positions: { 'fdn-ctrl': { x: nav.x + 10, y: nav.y + 10 } },
    });
    const card = (id: string) => cardBox(withId(a.nodes, id));
    expect(card('fdn-ctrl')).toMatchObject({ x: nav.x + 10, y: nav.y + 10 }); // the user's card stays put
    const others = a.nodes.filter((m) => m.id !== 'fdn-ctrl');
    for (const n of others)
      expect(overlaps(card(n.id), card('fdn-ctrl')), `${n.id} clear of fdn-ctrl`).toBe(false);
  });

  it('ignores layout entries for nodes, lanes and groups that are no longer on the map', async () => {
    const auto = await layoutDiagram(rails);
    const a = arrange(auto, {
      positions: { ghost: { x: 1, y: 1 } },
      layers: { nav: 'gone' },
      groups: { nav: 'fdn-svc', mailer: 'gone' }, // fdn-svc is in another lane than nav
    });
    expect(a.nodes.map((n) => n.id)).toEqual(rails.nodes.map((n) => n.id));
    const at = (id: string) => withId(a.nodes, id);
    expect([at('nav').layer, at('nav').group]).toEqual(['views', undefined]);
    expect([at('mailer').layer, at('mailer').group]).toEqual(['services', undefined]);
  });
});

describe('maps without groups get groups from their files (#28)', () => {
  const members = (a: Arranged) =>
    a.groups.map((g) => ({
      label: g.label,
      layer: g.layer,
      ids: a.nodes
        .filter((n) => n.group === g.id)
        .map((n) => n.id)
        .toSorted(byCodeUnit),
    }));
  const groupOf = (a: Arranged, id: string) => members(a).find((g) => g.ids.includes(id));

  it('puts locales, config and assets in a Config & i18n lane, not UI', async () => {
    const a = await arranged(fdnLegacy);
    expect(a.lanes.map((l) => l.label)).toEqual([
      'UI',
      'Controllers',
      'Services',
      'Models',
      'External',
      'Config & i18n',
    ]);
    expect(withId(a.nodes, 'locales').layer).toBe(a.lanes.at(-1)?.id);
  });

  it('groups UI nodes by the page they belong to, and the rest by shared folder or name', async () => {
    const a = await arranged(fdnLegacy);
    // The FDN show page: its views, the panel and everything the parcels table renders.
    expect(groupOf(a, 'fdn-show-views')).toMatchObject({
      label: 'FDN show page',
      ids: [
        'fdn-parcel-breakdown',
        'fdn-parcels-table',
        'fdn-show-panel',
        'fdn-show-views',
        'inspection-codes',
        'parcel-status-badge',
        'parcel-status-colors',
        'stimulus-table',
      ],
    });
    // Index view and the list context (used by both pages) share the feature folder.
    expect(groupOf(a, 'fdn-index-views')).toMatchObject({
      label: 'FDN UI',
      ids: ['fdn-index-views', 'fdn-list-context'],
    });
    expect(groupOf(a, 'fdn-controller')?.ids).toEqual([
      'customer-fdn-controller',
      'fdn-controller',
    ]);
    expect(groupOf(a, 'fdn-show-details')?.ids).toEqual(['fdn-show-details', 'fdn-show-navigator']);
    expect(groupOf(a, 'fdn-model')?.ids).toEqual(['fdn-model', 'fdn-parcel-model']);
    // Nodes with nothing related in their lane stay ungrouped.
    for (const id of ['customer', 'carrier-parcel', 'wui', 'locales'])
      expect(groupOf(a, id), `${id} ungrouped`).toBeUndefined();
    // Every group is in its lane, and no group box overlaps another.
    for (const g of a.groups)
      expect(a.nodes.filter((n) => n.group === g.id).every((n) => n.layer === g.layer)).toBe(true);
    for (const [i, g] of a.groups.entries()) {
      const later = a.groups.slice(i + 1);
      for (const h of later) expect(overlaps(g, h), `${g.label} / ${h.label}`).toBe(false);
    }
  });

  it('also groups a layered map whose Cartographer returned no groups', async () => {
    const a = await arranged({
      layers: [
        { id: 'web', label: 'Web' },
        { id: 'core', label: 'Core' },
      ],
      groups: [],
      nodes: [
        { ...node('a', 'web', undefined, 'ui'), files: ['src/shipping/invoice_list.tsx'] },
        { ...node('b', 'web', undefined, 'ui'), files: ['src/shipping/invoice_row.tsx'] },
        { ...node('c', 'core'), files: ['src/core/db.ts'] },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
      ],
    });
    expect(members(a)).toEqual([{ label: 'Shipping UI', layer: 'web', ids: ['a', 'b'] }]);
  });

  it('names each group by its feature and what its cards are, so groups of one feature read apart (#42)', async () => {
    const a = await arranged(fdnLegacy);
    expect(a.groups.map((g) => g.label).toSorted(byCodeUnit)).toEqual(
      ['FDN UI', 'FDN controllers', 'FDN models', 'FDN services', 'FDN show page'].toSorted(
        byCodeUnit,
      ),
    );
  });

  it('tells apart groups in one lane whose names would be the same (#42)', async () => {
    const svc = (id: string, file: string) => ({ ...node(id, 'core'), files: [file] });
    const a = await arranged({
      layers: [{ id: 'core', label: 'Core' }],
      groups: [],
      nodes: [
        // Both abbreviate to "FDN": spelt out instead.
        svc('a', 'src/freight_delivery_note/parse.ts'),
        svc('b', 'src/freight_delivery_note/store.ts'),
        svc('c', 'src/fixed_duty_notice/run.ts'),
        svc('d', 'src/fixed_duty_notice/plan.ts'),
        // Same words, different folders: numbered.
        svc('e', 'src/shipping-report/a.ts'),
        svc('f', 'src/shipping-report/b.ts'),
        svc('g', 'lib/shipping_report/c.ts'),
        svc('h', 'lib/shipping_report/d.ts'),
      ],
      edges: [],
    });
    expect(
      members(a)
        .map((g) => g.label)
        .toSorted(byCodeUnit),
    ).toEqual(
      [
        'Shipping report services',
        'Shipping report services 2',
        'Freight delivery note services',
        'Fixed duty notice services',
      ].toSorted(byCodeUnit),
    );
  });

  it('never overlaps two cards (fdn-legacy: ParcelStatusBadge and the row-expand Stimulus controller)', async () => {
    const a = await arranged(fdnLegacy);
    for (const [i, n] of a.nodes.entries()) {
      const later = a.nodes.slice(i + 1);
      for (const m of later)
        expect(overlaps(cardBox(n), cardBox(m)), `${n.id} / ${m.id}`).toBe(false);
    }
  });

  it('orders a group top to bottom along its edges, callers above what they use', async () => {
    const a = await arranged(fdnLegacy);
    const y = (id: string) => withId(a.nodes, id).y;
    expect(y('fdn-show-views')).toBeLessThan(y('fdn-show-panel'));
    expect(y('fdn-show-panel')).toBeLessThan(y('fdn-parcels-table'));
    for (const child of [
      'inspection-codes',
      'parcel-status-badge',
      'fdn-parcel-breakdown',
      'stimulus-table',
    ]) {
      expect(y('fdn-parcels-table')).toBeLessThan(y(child));
    }
    expect(y('parcel-status-badge')).toBeLessThan(y('parcel-status-colors'));
  });
});

describe('cards inside a group are laid out as a small graph, not one column (#34)', () => {
  const ROW = NODE_HEIGHT + 16; // a card plus the gap between rows in a group
  const at = (a: Arranged, id: string) => withId(a.nodes, id);

  it('lays out a group with internal edges in rows: callers above, the cards they use side by side below', async () => {
    const a = await arranged(fdnLegacy);
    const show = a.nodes.filter((n) => n.group === at(a, 'fdn-show-views').group);
    expect(show.length).toBeGreaterThanOrEqual(4);
    expect(new Set(show.map((n) => n.x)).size).toBeGreaterThan(1);
    // The parcels table's four children share rows right below it, 2-3 per row.
    const children = [
      'inspection-codes',
      'parcel-status-badge',
      'fdn-parcel-breakdown',
      'stimulus-table',
    ].map((id) => at(a, id));
    for (const c of children) expect(c.y).toBeGreaterThan(at(a, 'fdn-parcels-table').y);
    expect(new Set(children.map((c) => c.y)).size).toBeLessThanOrEqual(2);
    // Every link inside a group is short: at most two rows down (stacked, some were 5 rows).
    for (const e of fdnLegacy.edges) {
      const [f, t] = [at(a, e.from), at(a, e.to)];
      if ((f.group ?? '') === '' || f.group !== t.group) continue;
      expect(Math.abs(t.y - f.y), `${e.from} -> ${e.to}`).toBeLessThanOrEqual(2 * ROW);
    }
  });

  it('puts a group without internal edges in a compact grid of 2-3 columns', async () => {
    const a = await arranged({
      layers: [{ id: 'svc', label: 'Services' }],
      groups: [{ id: 'g', label: 'G', layer: 'svc' }],
      nodes: ['a', 'b', 'c', 'd', 'e'].map((id) => node(id, 'svc', 'g')),
      edges: [],
    });
    const xs = new Set(a.nodes.map((n) => n.x));
    expect(xs.size).toBeGreaterThanOrEqual(2);
    expect(xs.size).toBeLessThanOrEqual(3);
    expect(new Set(a.nodes.map((n) => n.y)).size).toBe(2);
  });

  it('keeps cards apart and inside their group box on a layered (new-style) map too', async () => {
    const a = await arranged(fdnLayered);
    for (const [i, n] of a.nodes.entries()) {
      const later = a.nodes.slice(i + 1);
      for (const m of later)
        expect(overlaps(cardBox(n), cardBox(m)), `${n.id} / ${m.id}`).toBe(false);
    }
    const membersOf = (g: { id: string }) => a.nodes.filter((n) => n.group === g.id);
    for (const g of a.groups) {
      const m = membersOf(g);
      for (const n of m) expect(inside(g, n.x, n.y), `${n.id} in ${g.id}`).toBe(true);
    }
    // A group of four or more cards uses more than one column.
    const big = a.groups.filter((g) => membersOf(g).length >= 4);
    for (const g of big)
      expect(new Set(membersOf(g).map((n) => n.x)).size, `${g.id} columns`).toBeGreaterThan(1);
    for (const [i, g] of a.groups.entries()) {
      const later = a.groups.slice(i + 1);
      for (const h of later) expect(overlaps(g, h), `${g.label} / ${h.label}`).toBe(false);
    }
  });
});

describe('nested groups (#35)', () => {
  const box = (a: Arranged, id: string) => withId(a.groups, id);
  const contains = (o: Box, i: Box) =>
    i.x >= o.x && i.y >= o.y && i.x + i.width <= o.x + o.width && i.y + i.height <= o.y + o.height;

  it('draws each sub-group inside its parent group, and each card inside every group around it', async () => {
    const a = await arranged(fdnNested);
    expect(contains(box(a, 'logistics-ui'), box(a, 'fdn-show-page'))).toBe(true);
    expect(contains(box(a, 'fdn-show-page'), box(a, 'fdn-parcels'))).toBe(true);
    expect(contains(box(a, 'logistics-ui'), box(a, 'fdn-index-page'))).toBe(true);
    expect(contains(box(a, 'shipping-services'), box(a, 'fdn-show'))).toBe(true);
    expect(box(a, 'fdn-parcels').parent).toBe('fdn-show-page');
    if (!fdnNested.groups) throw new Error('fdn-nested has no groups');
    const parentOf = new Map(fdnNested.groups.map((g) => [g.id, g.parent]));
    for (const n of a.nodes) {
      for (let g = n.group; g !== undefined && g !== ''; g = parentOf.get(g))
        expect(inside(box(a, g), n.x, n.y), `${n.id} in ${g}`).toBe(true);
    }
    // Siblings never overlap; cards never overlap.
    const siblings = a.groups.filter((g) => g.parent === 'logistics-ui');
    for (const [i, g] of siblings.entries()) {
      const later = siblings.slice(i + 1);
      for (const h of later) expect(overlaps(g, h)).toBe(false);
    }
    for (const [i, n] of a.nodes.entries()) {
      const later = a.nodes.slice(i + 1);
      for (const m of later)
        expect(overlaps(cardBox(n), cardBox(m)), `${n.id} / ${m.id}`).toBe(false);
    }
  });

  it('treats a parent that is unknown, in another lane or in a cycle as no parent', async () => {
    const a = await arranged({
      ...rails,
      groups: [
        { id: 'fdn-page', label: 'FDN page', layer: 'views', parent: 'fdn-svc' }, // another lane
        { id: 'fdn-svc', label: 'FDN service', layer: 'services', parent: 'gone' },
        { id: 'x', label: 'X', layer: 'services', parent: 'y' },
        { id: 'y', label: 'Y', layer: 'services', parent: 'x' },
      ],
      nodes: [...rails.nodes.filter((n) => n.id !== 'mailer'), node('mailer', 'services', 'y')],
    });
    for (const id of ['fdn-page', 'fdn-svc'])
      expect(box(a, id).parent, `${id} parent`).toBeUndefined();
    expect(box(a, 'y').parent).toBeUndefined();
  });

  it('drops a card into the innermost group under it', async () => {
    const a = await arranged(fdnNested);
    const parcels = box(a, 'fdn-parcels');
    expect(dropTarget(a, 'fdn-index-views', { x: parcels.x + 20, y: parcels.y + 40 }).group).toBe(
      'fdn-parcels',
    );
    const logistics = box(a, 'logistics-ui');
    // Centre on Logistics UI's label row, above its sub-groups.
    expect(
      dropTarget(a, 'fdn-parcels-table', {
        x: logistics.x + 20,
        y: logistics.y + 10 - NODE_HEIGHT / 2,
      }).group,
    ).toBe('logistics-ui');
  });
});
