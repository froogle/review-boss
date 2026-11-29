import type { DiagramGroup, DiagramNode, NodeKind } from './api';

// Fallback grouping (#28) for maps that came without groups (stored before #23, or a Cartographer
// that returned none): related nodes in a lane are grouped by the feature their files share (the
// deepest folder that isn't a framework folder, or the file's own name), and UI nodes further by
// the page they belong to (show_view.rb, index_view.rb, ...). Only 2+ nodes make a group.

// Folders that say what kind of file it is, not which feature it belongs to.
const GENERIC = new Set(
  (
    'app apps src lib libs packs packages components component views view controllers models services helpers ' +
    'javascript javascripts js ts web server client frontend backend pages concerns jobs mailers serializers ' +
    'policies presenters decorators forms queries api internal pkg cmd common shared utils util assets ' +
    'stylesheets styles config test tests spec'
  ).split(' '),
);
// Rails-style role suffixes: order_controller.rb belongs to the "order" feature.
const ROLE_SUFFIX =
  /_(controller|helper|mailer|job|serializer|policy|presenter|decorator|channel)$/;
// File names that start with a route action belong to that page (show_view.rb, index.html.erb).
const PAGE_ACTIONS = new Set(['show', 'index', 'new', 'edit']);
// Config, locales, translations, assets and generated files: the Config & i18n lane.
const CONFIG_PATH =
  /(^|\/)(config|locales?|i18n|l10n|translations?|assets|public|static|generated)\//;

export const isConfigNode = (n: DiagramNode): boolean =>
  n.files.length > 0 && n.files.every((f) => CONFIG_PATH.test(f));

const stem = (path: string) => path.split('/').at(-1)?.split('.', 1)[0] ?? '';
const singular = (t: string) => t.replace(/ies$/, 'y').replace(/(?<![su])s$/, '');

function featureOfFile(path: string): string | null {
  const name = stem(path);
  if (ROLE_SUFFIX.test(name)) return singular(name.replace(ROLE_SUFFIX, ''));
  const dir = path
    .split('/')
    .slice(0, -1)
    .findLast((d) => !GENERIC.has(d));
  return singular(dir ?? name);
}

function featureOf(n: DiagramNode): string | null {
  const counts = new Map<string, number>();
  for (const f of n.files) {
    const k = featureOfFile(f);
    if (k !== null && k !== '') counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let best: string | null = null;
  let most = 0;
  for (const [k, c] of counts) {
    if (best !== null && c <= most) continue;
    best = k;
    most = c;
  }
  return best;
}

function pageOf(n: DiagramNode): string | null {
  if (n.kind !== 'ui') return null;
  for (const f of n.files) {
    const action = stem(f).split('_', 1)[0] ?? '';
    if (PAGE_ACTIONS.has(action)) return action;
  }
  return null;
}

// freight_delivery_note -> "FDN" (3+ words would not fit a group label); billing -> "Billing".
// `spelt`: always in words ("Freight delivery note"), to tell apart two that abbreviate alike.
const humanize = (t: string, spelt = false) => {
  const words = t.split(/[_-]+/).filter(Boolean);
  if (!spelt && words.length >= 3) return words.map((w) => w.charAt(0).toUpperCase()).join('');
  const s = words.join(' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
};

// What a group's cards are, after its feature name (#42): "Order services", "Order models".
const KIND_NOUN: Record<NodeKind | 'config', string> = {
  ui: 'UI',
  controller: 'controllers',
  service: 'services',
  model: 'models',
  db: 'data',
  external: 'external',
  config: 'config',
};

type Laned = DiagramNode & { layer: string };
type Edge = { from: string; to: string };
// The feature a node is grouped by and, for UI, the page it belongs to.
type GroupKey = { feature: string | null; page: string | null };

const pageKey = (k: GroupKey) => `${k.feature}\0${k.page}`;

// Each node's feature; a feature named after another one in the lane joins it (order_item -> order).
function laneFeatures(lane: Laned[]): Map<string, string | null> {
  const feature = new Map(lane.map((n) => [n.id, featureOf(n)]));
  const features = new Set(feature.values());
  for (const [id, f] of feature) {
    if (f === null) continue;
    const parent = [...features].find((p) => p !== null && p !== f && f.startsWith(`${p}_`));
    if (parent !== undefined) feature.set(id, parent);
  }
  return feature;
}

// One pass of: a UI node without a page of its own joins the page that renders it, when everything
// in its lane that uses it is on that one page (and it belongs to the same feature, or none of its
// own). Returns whether a node joined one.
function joinRenderingPages(
  lane: Laned[],
  edges: Edge[],
  keyOf: (id: string) => GroupKey,
): boolean {
  const inLane = new Set(lane.map((n) => n.id));
  const featureSize = (f: string | null) => lane.filter((n) => keyOf(n.id).feature === f).length;
  let changed = false;
  for (const n of lane) {
    const own = keyOf(n.id);
    if (n.kind !== 'ui' || own.page !== null) continue;
    const parents = edges
      .filter((e) => e.to === n.id && e.from !== n.id && inLane.has(e.from))
      .map((e) => keyOf(e.from));
    const keys = new Set(parents.map((p) => (p.page === null ? null : pageKey(p))));
    const [p] = parents;
    if (p === undefined || keys.size !== 1 || keys.has(null)) continue;
    if (own.feature !== null && own.feature !== p.feature && featureSize(own.feature) > 1) continue;
    own.feature = p.feature;
    own.page = p.page;
    changed = true;
  }
  return changed;
}

// The feature and page of each node in one lane.
function laneKeys(lane: Laned[], edges: Edge[]): Map<string, GroupKey> {
  const feature = laneFeatures(lane);
  const keys = new Map(
    lane.map((n): [string, GroupKey] => [
      n.id,
      { feature: feature.get(n.id) ?? null, page: pageOf(n) },
    ]),
  );
  const keyOf = (id: string) => {
    const k = keys.get(id);
    if (!k) throw new Error(`node ${id} is not in the lane`);
    return k;
  };
  for (let changed = true; changed;) changed = joinRenderingPages(lane, edges, keyOf);
  // A page with one node falls back to its feature.
  for (const n of lane) {
    const k = keyOf(n.id);
    if (k.page === null) continue;
    const onPage = lane.filter(
      (m) => keyOf(m.id).page !== null && pageKey(keyOf(m.id)) === pageKey(k),
    );
    if (onPage.length < 2) k.page = null;
  }
  return keys;
}

// The group a node falls in, if it has a feature.
function autoGroup(n: Laned, keyOf: Map<string, GroupKey>) {
  const k = keyOf.get(n.id);
  if (!k) throw new Error(`node ${n.id} was not seen in its lane`);
  if (k.feature === null) return null;
  const page = k.page === null ? '' : `:${k.page}`;
  return { id: `auto:${n.layer}:${k.feature}${page}`, feature: k.feature, page: k.page };
}

// A group's label: the feature, then the page ("Order show page") or what most of its cards are
// ("Order services").
function groupLabel(
  g: DiagramGroup,
  keys: Map<string, { feature: string; page: string | null }>,
  nodes: Laned[],
  spelt: boolean,
): string {
  const key = keys.get(g.id);
  if (!key) throw new Error(`group ${g.id} has no feature`);
  const { feature, page } = key;
  if (page !== null) return `${humanize(feature, spelt)} ${page} page`;
  const kinds = new Map<NodeKind | 'config', number>();
  for (const n of nodes) {
    if (n.group !== g.id) continue;
    const k = isConfigNode(n) ? 'config' : n.kind;
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
  }
  const [top] = [...kinds].toSorted((a, b) => b[1] - a[1]);
  if (!top) throw new Error(`group ${g.id} has no cards`);
  return `${humanize(feature, spelt)} ${KIND_NOUN[top[0]]}`;
}

// Two groups in a lane that would read the same: spelt out, and if still the same, numbered.
function labelGroups(
  groups: DiagramGroup[],
  keys: Map<string, { feature: string; page: string | null }>,
  nodes: Laned[],
): void {
  const label = (g: DiagramGroup, spelt: boolean) => groupLabel(g, keys, nodes, spelt);
  const clash = (g: DiagramGroup, l: string) =>
    groups.filter((h) => h.layer === g.layer && label(h, false) === l).length > 1;
  for (const g of groups) g.label = label(g, clash(g, label(g, false)));
  const seen = new Map<string, number>();
  for (const g of groups) {
    const key = `${g.layer}\0${g.label}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > 1) g.label = `${g.label} ${n}`;
  }
}

export function fallbackGroups(
  nodes: Laned[],
  edges: Edge[],
): { groups: DiagramGroup[]; nodes: Laned[] } {
  const byLane = new Map<string, Laned[]>();
  for (const n of nodes) byLane.set(n.layer, [...(byLane.get(n.layer) ?? []), n]);
  const keyOf = new Map<string, GroupKey>();
  for (const lane of byLane.values()) for (const [id, k] of laneKeys(lane, edges)) keyOf.set(id, k);

  const groups: DiagramGroup[] = [];
  const count = new Map<string, number>();
  for (const n of nodes) {
    const g = autoGroup(n, keyOf);
    if (g !== null) count.set(g.id, (count.get(g.id) ?? 0) + 1);
  }
  const keys = new Map<string, { feature: string; page: string | null }>();
  const out = nodes.map((n) => {
    const g = autoGroup(n, keyOf);
    if (g === null || (count.get(g.id) ?? 0) < 2) return n;
    const { id, feature, page } = g;
    if (groups.every((h) => h.id !== id)) {
      keys.set(id, { feature, page });
      groups.push({ id, layer: n.layer, label: '' });
    }
    return { ...n, group: id };
  });
  labelGroups(groups, keys, out);
  return { groups, nodes: out };
}
