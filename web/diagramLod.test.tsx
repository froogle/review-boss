import { describe, expect, it } from 'vitest';

import type { NodeFindings } from '../shared/nodeFindings';
import type { Diagram, Finding } from './api';
import {
  arrange,
  type Arranged,
  type Box,
  layoutDiagram,
  NODE_HEIGHT,
  NODE_WIDTH,
} from './diagramLayout';
import {
  anchorShift,
  collapsedGroups,
  compactMap,
  lodLevel,
  SUMMARY_HEIGHT,
  SUMMARY_WIDTH,
  visibleMap,
} from './diagramLod';
import { fdnLayered, fdnNested, withId } from './testing/diagramFixtures';

// The order Array#sort gives strings by default (UTF-16 code units).
const byCodeUnit = (x: string, y: string) => Number(x > y) - Number(x < y);

const empty = { positions: {}, layers: {}, groups: {} };
const arranged = async (d: Diagram): Promise<Arranged> => arrange(await layoutDiagram(d), empty);
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const contains = (o: Box, i: Box) =>
  i.x >= o.x && i.y >= o.y && i.x + i.width <= o.x + o.width && i.y + i.height <= o.y + o.height;
const TOP = ['logistics-ui', 'fdn-ctrl', 'shipping-services', 'fdn-records', 'shipping-records'];

describe('level of detail by zoom (#35)', () => {
  it('collapses the top-level groups when zoomed far out, the sub-groups at mid zoom, nothing up close', async () => {
    const a = await arranged(fdnNested);
    const at = (zoom: number) =>
      visibleMap(a, collapsedGroups(a.groups, lodLevel(zoom), {}), fdnNested.edges);

    const far = at(0.4);
    expect(far.summaries.map((s) => s.id).toSorted(byCodeUnit)).toEqual(TOP.toSorted(byCodeUnit));
    expect(far.groups).toEqual([]);
    expect(far.nodes.map((n) => n.id).toSorted(byCodeUnit)).toEqual(['locales', 'wui']);

    const mid = at(0.6);
    expect(mid.groups.map((g) => g.id).toSorted(byCodeUnit)).toEqual(TOP.toSorted(byCodeUnit));
    expect(mid.summaries.map((s) => s.id).toSorted(byCodeUnit)).toEqual([
      'fdn-index-page',
      'fdn-show',
      'fdn-show-page',
      'shipco',
    ]);
    expect(mid.nodes.map((n) => n.id)).toContain('fdn-controller');
    expect(mid.nodes.map((n) => n.id)).not.toContain('fdn-show-views');

    const near = at(1);
    expect(near.summaries).toEqual([]);
    expect(near.nodes).toHaveLength(fdnNested.nodes.length);
    expect(near.edges).toHaveLength(fdnNested.edges.length);
  });

  it('sums up a collapsed group: member count, changed members and their findings', async () => {
    const a = await arranged(fdnNested);
    const nf = (worst: 'major' | 'minor', id: number): NodeFindings<Finding> => ({
      worst,
      counts: {
        blocker: 0,
        major: worst === 'major' ? 1 : 0,
        minor: worst === 'minor' ? 1 : 0,
        nit: 0,
      },
      findings: [
        {
          id,
          severity: worst,
          file: 'f.rb',
          line: 1,
          endLine: 1,
          title: 't',
          body: 'b',
          suggestedFix: null,
          agentName: 'Security',
        },
      ],
    });
    const findings = new Map([
      ['inspection-codes', nf('minor', 1)],
      ['fdn-show-panel', nf('major', 2)],
    ]);
    const v = visibleMap(a, collapsedGroups(a.groups, 0, {}), fdnNested.edges, findings);
    const logistics = withId(v.summaries, 'logistics-ui');
    expect(logistics).toMatchObject({ label: 'Logistics UI', count: 10, changed: 6 });
    expect(logistics.findings).toMatchObject({ worst: 'major', counts: { major: 1, minor: 1 } });
    expect(v.summaries.find((s) => s.id === 'fdn-ctrl')).toMatchObject({
      count: 2,
      changed: 2,
      findings: undefined,
    });
    // A summary sits where its group's box is.
    const box = withId(a.groups, 'logistics-ui');
    expect(logistics).toMatchObject({ x: box.x, y: box.y, width: box.width, height: box.height });
  });

  it('joins the links between collapsed groups into one edge with a count, keeping every link and its why', async () => {
    const a = await arranged(fdnNested);
    const v = visibleMap(a, collapsedGroups(a.groups, 0, {}), fdnNested.edges);
    const ctrlToServices = v.edges.find(
      (e) => e.from === 'group:fdn-ctrl' && e.to === 'group:shipping-services',
    );
    if (!ctrlToServices) throw new Error('no edge from FDN controllers to Shipping services');
    // Both controllers -> ShowDetails and -> ShowNavigator.
    expect(ctrlToServices.links).toHaveLength(4);
    expect(ctrlToServices.label).toBe('4 links');
    // Links inside one collapsed group are not drawn; each pair of ends is drawn once.
    expect(v.edges.some((e) => e.from === e.to)).toBe(false);
    expect(new Set(v.edges.map((e) => `${e.from}>${e.to}`)).size).toBe(v.edges.length);
    // A single link keeps its own label and why; ungrouped cards keep their ids.
    const toWui = v.edges.filter((e) => e.to === 'wui');
    expect(toWui.map((e) => e.from)).toEqual(['group:logistics-ui']);
    expect(v.edges.reduce((n, e) => n + e.links.length, 0)).toBeLessThan(fdnNested.edges.length);
  });

  it("lets the user expand or collapse a group by hand, and keeps the open node's groups expanded", async () => {
    const a = await arranged(fdnNested);
    const expanded = visibleMap(
      a,
      collapsedGroups(a.groups, 0, { 'logistics-ui': true }),
      fdnNested.edges,
    );
    expect(expanded.groups.map((g) => g.id)).toEqual(['logistics-ui']);
    expect(expanded.summaries.map((s) => s.id)).toContain('fdn-show-page');

    const collapsed = visibleMap(
      a,
      collapsedGroups(a.groups, 9, { 'fdn-parcels': false }),
      fdnNested.edges,
    );
    expect(collapsed.summaries.map((s) => s.id)).toEqual(['fdn-parcels']);

    // ParcelStatusBadge is open in the code pane: Logistics UI > FDN show page > Parcels table stay open.
    const open = visibleMap(a, collapsedGroups(a.groups, 0, {}, 'fdn-parcels'), fdnNested.edges);
    expect(open.nodes.map((n) => n.id)).toContain('parcel-status-badge');
    expect(open.summaries.map((s) => s.id)).not.toContain('logistics-ui');
  });

  it('treats a map without nesting as one level: its groups collapse far out and open from mid zoom', async () => {
    const a = await arranged(fdnLayered);
    expect(collapsedGroups(a.groups, lodLevel(0.4), {}).size).toBe(a.groups.length);
    expect(collapsedGroups(a.groups, lodLevel(0.6), {}).size).toBe(0);
  });
});

describe('collapsed groups take less room (#42)', () => {
  const card = (n: { x: number; y: number }): Box => ({
    x: n.x,
    y: n.y,
    width: NODE_WIDTH,
    height: NODE_HEIGHT,
  });
  const extent = (a: Arranged) => {
    const [first] = a.lanes;
    if (!first) throw new Error('no lanes');
    return {
      width: Math.max(...a.lanes.map((l) => l.x + l.width)) - Math.min(...a.lanes.map((l) => l.x)),
      height: first.height,
    };
  };

  it('draws a collapsed group as a compact box and reflows its lane, so far out the map is smaller', async () => {
    const a = await arranged(fdnNested);
    const collapsed = collapsedGroups(a.groups, lodLevel(0.4), {});
    const c = compactMap(a, collapsed);
    const v = visibleMap(c, collapsed, fdnNested.edges);
    for (const s of v.summaries) {
      expect(s.width, `${s.id} width`).toBeLessThanOrEqual(SUMMARY_WIDTH);
      expect(s.height, `${s.id} height`).toBeLessThanOrEqual(SUMMARY_HEIGHT);
    }
    // Logistics UI (10 cards in sub-groups) was hundreds of px tall and wide.
    const logistics = withId(a.groups, 'logistics-ui');
    expect(logistics.width).toBeGreaterThan(SUMMARY_WIDTH);
    expect(logistics.height).toBeGreaterThan(2 * SUMMARY_HEIGHT);
    // The UI lane narrows to the box (the lanes right of it move left), and every lane's blocks
    // close up: the map covers well under two thirds of the area it did.
    const [was, now] = [extent(a), extent(c)];
    expect(now.width).toBeLessThanOrEqual(was.width - (logistics.width - SUMMARY_WIDTH));
    expect(now.height).toBeLessThan(was.height * 0.65);
    expect(now.width * now.height).toBeLessThan(0.6 * was.width * was.height);
  });
  it('keeps everything apart and inside its lane at every level of detail', async () => {
    const a = await arranged(fdnNested);
    for (const zoom of [0.4, 0.6]) {
      const collapsed = collapsedGroups(a.groups, lodLevel(zoom), {});
      const c = compactMap(a, collapsed);
      const v = visibleMap(c, collapsed, fdnNested.edges);
      // Cards and summaries at the top of what's drawn never overlap each other.
      const things = [...v.nodes.map((n) => ({ id: n.id, ...card(n) })), ...v.summaries];
      for (const [i, p] of things.entries()) {
        const later = things.slice(i + 1);
        for (const q of later) expect(overlaps(p, q), `${zoom}: ${p.id} / ${q.id}`).toBe(false);
      }
      // Each drawn thing sits inside every open group around it, and in its lane.
      const drawn = [...v.nodes, ...v.summaries];
      for (const t of drawn) {
        const b = 'count' in t ? t : card(t);
        const around = 'count' in t ? t.parent : t.group;
        for (let g = around; g !== undefined && g !== ''; g = withId(c.groups, g).parent)
          expect(contains(withId(c.groups, g), b), `${zoom}: ${t.id} in ${g}`).toBe(true);
        expect(contains(withId(c.lanes, t.layer), b), `${zoom}: ${t.id} in lane`).toBe(true);
      }
    }
  });

  it("gives back the expanded layout, the user's moves included, when nothing is collapsed", async () => {
    const auto = await layoutDiagram(fdnNested);
    const moved = arrange(auto, {
      positions: { 'fdn-show-views': { x: 40, y: 900 } },
      layers: {},
      groups: {},
    });
    const far = compactMap(moved, collapsedGroups(moved.groups, 0, {}));
    expect(far.nodes.find((n) => n.id === 'wui')).not.toEqual(
      moved.nodes.find((n) => n.id === 'wui'),
    );
    expect(compactMap(moved, new Set())).toEqual(moved);
  });

  it('moves a dragged card with the pointer and frames its group around it', async () => {
    const a = await arranged(fdnNested);
    const collapsed = new Set(['shipping-services']);
    const c = compactMap(a, collapsed);
    const at = withId(c.nodes, 'fdn-controller');
    const d = compactMap(a, collapsed, { id: 'fdn-controller', x: at.x, y: at.y + 300 });
    expect(d.nodes.find((n) => n.id === 'fdn-controller')).toMatchObject({
      x: at.x,
      y: at.y + 300,
    });
    const ctrl = withId(d.groups, 'fdn-ctrl');
    expect(contains(ctrl, card({ x: at.x, y: at.y + 300 }))).toBe(true);
  });
});

describe('anchoring the view when the level of detail changes (#42)', () => {
  it('keeps the point under the pointer on the same part of the group it was over', async () => {
    const a = await arranged(fdnNested);
    const collapsed = new Set(['logistics-ui']);
    const c = compactMap(a, collapsed);
    const before = withId(a.groups, 'logistics-ui');
    // On the group's label row, in the middle (not over a sub-group or card inside it).
    const point = { x: before.x + before.width / 2, y: before.y + 10 };
    const shift = anchorShift(a, c, point);
    const after = withId(c.groups, 'logistics-ui');
    // After shifting the new layout, the pointer is over the same spot across the collapsed box.
    expect(after.x + shift.x + after.width / 2).toBeCloseTo(point.x);
    expect(after.y + shift.y + (10 / before.height) * after.height).toBeCloseTo(point.y);
  });

  it('anchors on the innermost thing under the point: a card inside an open group', async () => {
    const a = await arranged(fdnNested);
    const c = compactMap(a, new Set(['fdn-show-page']));
    const idx = withId(a.nodes, 'fdn-index-views');
    const shift = anchorShift(a, c, { x: idx.x + 10, y: idx.y + 10 });
    const moved = withId(c.nodes, 'fdn-index-views');
    expect({ x: moved.x + shift.x, y: moved.y + shift.y }).toEqual({ x: idx.x, y: idx.y });
  });
});
