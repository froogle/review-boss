import type { Diagram, DiagramGroup, DiagramLayer, DiagramNode, NodeKind } from './api';
import { fallbackGroups, isConfigNode } from './diagramGroups';

// Maps stored before lanes existed (or with a node outside the declared layers) get lanes from
// the node kinds, in this order, with config/locales/assets in their own lane last (#28).
const KIND_LANES: [NodeKind | 'config', string][] = [
  ['ui', 'UI'],
  ['controller', 'Controllers'],
  ['service', 'Services'],
  ['model', 'Models'],
  ['db', 'Data'],
  ['external', 'External'],
  ['config', 'Config & i18n'],
];

// Lanes and groups as declared, or derived (kind lanes; groups from the files when the map has
// none, diagramGroups.ts).
export function resolveLanes(d: Diagram): {
  layers: DiagramLayer[];
  groups: DiagramGroup[];
  nodes: (DiagramNode & { layer: string })[];
} {
  const layers = d.layers ?? [];
  const declared = new Set(layers.map((l) => l.id));
  const inDeclaredLane = (n: DiagramNode): n is DiagramNode & { layer: string } =>
    n.layer !== undefined && declared.has(n.layer);
  if (declared.size > 0 && d.nodes.every(inDeclaredLane)) {
    const groups = (d.groups ?? []).filter((g) => declared.has(g.layer));
    const groupLayer = new Map(groups.map((g) => [g.id, g.layer]));
    const nodes = d.nodes.map((n) => {
      const { group, ...rest } = n;
      return {
        ...rest,
        ...(group !== undefined && groupLayer.get(group) === n.layer && { group }),
      };
    });
    if (groups.length === 0) return { layers, ...fallbackGroups(nodes, d.edges) };
    return { layers, groups: validParents(groups), nodes };
  }
  const nodes = d.nodes.map(({ group: _group, ...n }) => ({
    ...n,
    layer: isConfigNode(n) ? 'config' : n.kind,
  }));
  return {
    layers: KIND_LANES.map(([id, label]) => ({ id, label })),
    ...fallbackGroups(nodes, d.edges),
  };
}

// A group's parent (#35) counts only if it is a group in the same lane and not part of a cycle.
function validParents(groups: DiagramGroup[]): DiagramGroup[] {
  const layer = new Map(groups.map((g) => [g.id, g.layer]));
  const parent = new Map<string, string>();
  for (const g of groups)
    if (g.parent !== undefined && layer.get(g.parent) === g.layer) parent.set(g.id, g.parent);
  const cyclic = (id: string) => {
    const seen = new Set<string>();
    for (let p: string | undefined = id; p !== undefined; p = parent.get(p)) {
      if (seen.has(p)) return true;
      seen.add(p);
    }
    return false;
  };
  return groups.map(({ parent: _parent, ...g }) => {
    const p = parent.get(g.id);
    return p === undefined || cyclic(g.id) ? g : { ...g, parent: p };
  });
}
