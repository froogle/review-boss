import { describe, expect, it } from 'vitest';

import { arrange, type Arranged, layoutDiagram } from './diagramLayout';
import { collapsedGroups, compactMap, lodLevel, visibleMap } from './diagramLod';
import {
  detail,
  dropLayout,
  type FitTarget,
  fitTarget,
  initialDetail,
  MIN_FIT_ZOOM_GROUPED,
  reanchor,
} from './mapView';
import { fdnNested } from './testing/diagramFixtures';

const empty = { positions: {}, layers: {}, groups: {} };
const settledMap = async (layout = empty): Promise<Arranged> =>
  arrange(await layoutDiagram(fdnNested), layout);
// The map as DiagramCanvas draws it with these groups collapsed, moved by `shift`.
const unshifted = { x: 0, y: 0 };
const view = (settled: Arranged, collapsed: Set<string>, shift = unshifted) => {
  const compact = compactMap(settled, collapsed);
  return { settled, compact, visible: visibleMap(compact, collapsed, fdnNested.edges), shift };
};
const card = (a: Arranged, id: string) => {
  const n = a.nodes.find((m) => m.id === id);
  if (!n) throw new Error(`no card ${id}`);
  return n;
};
const groupBox = <G extends { id: string }>(groups: G[], id: string): G => {
  const g = groups.find((h) => h.id === id);
  if (!g) throw new Error(`no group ${id}`);
  return g;
};
const viewportOf = (t: FitTarget | null) => {
  if (!t || !('viewport' in t)) throw new Error('expected a viewport to fit');
  return t.viewport;
};

describe('saving a drop (compact map to expanded layout)', () => {
  const shift = { x: 120, y: -40 };

  it('saves a card dropped where it is drawn at its expanded place, in its lane and group', async () => {
    const s = await settledMap();
    // Logistics UI collapsed: the lanes right of it move left, so the controllers are drawn elsewhere.
    const v = view(s, new Set(['logistics-ui']), shift);
    const drawn = card(v.compact, 'fdn-controller');
    const was = card(s, 'fdn-controller');
    expect(drawn.x).not.toBe(was.x);
    const out = dropLayout(v, empty, 'fdn-controller', {
      x: drawn.x + shift.x,
      y: drawn.y + shift.y,
    });
    expect(out.positions['fdn-controller']).toEqual({ x: was.x, y: was.y });
    expect(out.layers['fdn-controller']).toBe('controllers');
    expect(out.groups['fdn-controller']).toBe('fdn-ctrl');
    // Re-arranged with that layout, the expanded map has the card where it was.
    const again = await settledMap(out);
    expect(card(again, 'fdn-controller')).toMatchObject({ x: was.x, y: was.y });
  });

  it('keeps the move: dropped 50px lower on the compact map, saved 50px lower on the expanded one', async () => {
    const s = await settledMap();
    const v = view(s, new Set(['logistics-ui', 'shipping-services']), shift);
    const drawn = card(v.compact, 'fdn-controller');
    const out = dropLayout(v, empty, 'fdn-controller', {
      x: drawn.x + shift.x,
      y: drawn.y + 50 + shift.y,
    });
    const was = card(s, 'fdn-controller');
    expect(out.positions['fdn-controller']).toEqual({ x: was.x, y: was.y + 50 });
  });

  it('drops into a collapsed group drawn on screen, not into a group hidden inside it', async () => {
    const s = await settledMap();
    const v = view(s, new Set(['shipping-services']), shift);
    const box = groupBox(v.visible.summaries, 'shipping-services');
    const out = dropLayout(v, empty, 'fdn-controller', {
      x: box.x + shift.x + 10,
      y: box.y + shift.y + 10,
    });
    expect(out.layers['fdn-controller']).toBe('domain');
    expect(out.groups['fdn-controller']).toBe('shipping-services');
  });

  it('drops into the innermost open group under the card', async () => {
    const s = await settledMap();
    const v = view(s, new Set(['logistics-ui']), shift);
    const box = groupBox(v.compact.groups, 'shipco');
    const out = dropLayout(v, empty, 'fdn-controller', {
      x: box.x + shift.x + 4,
      y: box.y + shift.y + 4,
    });
    expect(out.groups['fdn-controller']).toBe('shipco');
  });

  it('takes a card out of its group when dropped in another lane clear of any group', async () => {
    const s = await settledMap();
    const v = view(s, new Set(['logistics-ui']), shift);
    const wui = card(v.compact, 'wui');
    const out = dropLayout(
      v,
      { positions: { other: { x: 1, y: 2 } }, layers: {}, groups: {} },
      'fdn-controller',
      {
        x: wui.x + shift.x,
        y: wui.y + 200 + shift.y,
      },
    );
    expect(out.layers['fdn-controller']).toBe('external');
    expect(out.groups['fdn-controller']).toBeNull();
    // The rest of the saved layout stays.
    expect(out.positions['other']).toEqual({ x: 1, y: 2 });
  });
});

describe('anchoring across a level of detail change', () => {
  it('keeps the point under the pointer on the same part of the group, an earlier shift included', async () => {
    const s = await settledMap();
    const open = compactMap(s, new Set());
    const closed = compactMap(s, new Set(['logistics-ui']));
    const shift = { x: 300, y: -80 };
    const before = groupBox(s.groups, 'logistics-ui');
    // The pointer, in flow coordinates (drawn with `shift`), on the middle of the group's label row.
    const at = { x: before.x + shift.x + before.width / 2, y: before.y + shift.y + 10 };
    const next = reanchor(open, closed, shift, at);
    const after = groupBox(closed.groups, 'logistics-ui');
    expect(after.x + next.x + after.width / 2).toBeCloseTo(at.x);
    expect(after.y + next.y + (10 / before.height) * after.height).toBeCloseTo(at.y);
  });

  it('round-trips: collapsing and expanding again under the same point gives the shift back', async () => {
    const s = await settledMap();
    const open = compactMap(s, new Set());
    const closed = compactMap(s, new Set(['fdn-show-page']));
    const idx = card(s, 'fdn-index-views');
    const at = { x: idx.x + 10, y: idx.y + 10 };
    const there = reanchor(open, closed, { x: 0, y: 0 }, at);
    const back = reanchor(closed, open, there, at);
    expect(back.x).toBeCloseTo(0);
    expect(back.y).toBeCloseTo(0);
  });

  it('keeps the shift when there is no point to keep (our own fit frames the reflow)', async () => {
    const s = await settledMap();
    const shift = { x: 5, y: 6 };
    expect(reanchor(s, compactMap(s, new Set(['logistics-ui'])), shift, null)).toBe(shift);
  });
});

describe('the fit target', () => {
  const wide = { width: 1600, height: 1000 };

  it('frames the open node with its direct neighbours, a collapsed group standing for those in it', async () => {
    const s = await settledMap();
    const v = view(s, new Set(['shipping-services']));
    const t = fitTarget(
      {
        settled: s,
        overrides: {},
        openNodeId: 'fdn-controller',
        shift: v.shift,
        edges: fdnNested.edges,
        rep: v.visible.rep,
      },
      wide,
      MIN_FIT_ZOOM_GROUPED,
    );
    expect(t).toEqual({ nodeIds: ['fdn-controller', 'group:shipping-services', 'fdn-show-views'] });
  });

  it('frames the whole map at a viewport when nothing is open, moved with the shift', async () => {
    const s = await settledMap();
    const m = { settled: s, overrides: {}, openNodeId: null, edges: fdnNested.edges };
    const t = fitTarget({ ...m, shift: { x: 0, y: 0 } }, wide, MIN_FIT_ZOOM_GROUPED);
    expect(t && 'viewport' in t).toBe(true);
    const v = viewportOf(t);
    expect(v.zoom).toBeGreaterThanOrEqual(MIN_FIT_ZOOM_GROUPED);
    expect(v.zoom).toBeLessThanOrEqual(1);
    // Shifting the map 100px right moves the viewport 100px (at that zoom) left.
    const moved = viewportOf(
      fitTarget({ ...m, shift: { x: 100, y: 0 } }, wide, MIN_FIT_ZOOM_GROUPED),
    );
    expect(moved.zoom).toBe(v.zoom);
    expect(moved.x).toBeCloseTo(v.x - 100 * v.zoom);
  });

  it('zooms closer while the level of detail holds if the map drawn at that level fits; else from the top-left', async () => {
    const s = await settledMap();
    const m = {
      settled: s,
      overrides: {},
      openNodeId: null,
      shift: { x: 0, y: 0 },
      edges: fdnNested.edges,
    };
    const v = viewportOf(fitTarget(m, wide, MIN_FIT_ZOOM_GROUPED));
    // It stays below the zoom that opens the next level of groups.
    expect(lodLevel(v.zoom)).toBe(lodLevel(Math.max(MIN_FIT_ZOOM_GROUPED, v.zoom - 0.001)));
    // A small canvas can't fit it at the floor: framed from its first lane, at the padding.
    const small = viewportOf(fitTarget(m, { width: 400, height: 300 }, MIN_FIT_ZOOM_GROUPED));
    expect(small.zoom).toBe(MIN_FIT_ZOOM_GROUPED);
    const c = compactMap(s, collapsedGroups(s.groups, lodLevel(small.zoom), {}));
    expect(small.x).toBeCloseTo(32 - Math.min(...c.lanes.map((l) => l.x)) * small.zoom);
  });

  it('has nothing to frame before the map has lanes', () => {
    expect(
      fitTarget(
        { settled: null, overrides: {}, openNodeId: null, shift: { x: 0, y: 0 }, edges: [] },
        wide,
        0.7,
      ),
    ).toBeNull();
  });
});

describe("level of detail and the user's overrides", () => {
  const start = detail(initialDetail(), { type: 'set', ids: ['logistics-ui'], expanded: false });

  it('forgets the overrides when the user zooms across a level', () => {
    const d = detail(start, { type: 'zoom', zoom: 0.4, byUser: true });
    expect(d).toEqual({ level: lodLevel(0.4), overrides: {} });
  });

  it('keeps them when our own fit zooms across a level, or the zoom stays within the level', () => {
    expect(detail(start, { type: 'zoom', zoom: 0.4, byUser: false })).toEqual({
      level: lodLevel(0.4),
      overrides: { 'logistics-ui': false },
    });
    expect(detail(start, { type: 'zoom', zoom: 0.95, byUser: true })).toBe(start);
  });

  it('expands or collapses groups by hand, on top of the others', () => {
    const d = detail(start, { type: 'set', ids: ['fdn-ctrl', 'shipco'], expanded: true });
    expect(d.overrides).toEqual({ 'logistics-ui': false, 'fdn-ctrl': true, shipco: true });
  });
});
