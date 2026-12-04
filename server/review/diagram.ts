import { outputReader } from '../agents/agentOutput';
import type { AgentSpec } from '../agents/runner';
import { isArrayOf, isBoolean, isNumber, isObjectOf, isOneOf, isOptional, isString } from '../json';

// The map contract (spec §7): the diagram the Cartographer, the base map and an expansion return,
// its JSON Schema, and the typed guard and checks that read it.

const NODE_KINDS = ['ui', 'controller', 'service', 'model', 'db', 'external'] as const;
export type NodeKind = (typeof NODE_KINDS)[number];

export interface DiagramNode {
  id: string;
  label: string;
  kind: NodeKind; // picks the icon
  layer?: string; // the architectural lane it sits in (#23); absent on maps stored before lanes
  group?: string; // a feature group inside that lane
  files: string[];
  changed: boolean;
}

// An architectural layer (lane), discovered from the project. `layers` is ordered from the
// user-facing side to persistence/external.
export interface DiagramLayer {
  id: string;
  label: string;
}

// A feature group (e.g. "Orders page") inside one layer, optionally inside a broader group of the
// same layer (#35: "Storefront" > "Order show page" > its components).
export interface DiagramGroup {
  id: string;
  label: string;
  layer: string;
  parent?: string;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
  why?: string; // one short sentence: why the caller depends on the callee (#28)
}

// The map contract's version, stamped on every stored map (session diagrams and cached base
// maps). 2 = #28: config/i18n layer, page/feature groups and a `why` per edge. 3 = #35: nested
// groups (high-level screens and services with finer sub-groups). A stored map
// without layers, or with an older version, is stale: a cached base map is rebuilt on the next
// run and an old session diagram offers Regenerate.
export const MAP_VERSION = 3;

export const mapIsStale = (graph: Diagram): boolean =>
  !graph.layers || (graph.version ?? 1) < MAP_VERSION;

export interface Diagram {
  version?: number; // set when stored, not by the agent
  layers?: DiagramLayer[]; // absent on maps stored before lanes; the UI then derives lanes from kinds
  groups?: DiagramGroup[];
  nodes: DiagramNode[];
  edges: DiagramEdge[];
}

// A diagram as an agent returns it (diagramSchema): layers and groups are always there.
export type DiagramOutput = Diagram & { layers: DiagramLayer[]; groups: DiagramGroup[] };

export const diagramSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['layers', 'groups', 'nodes', 'edges'],
  properties: {
    layers: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'label'],
        properties: {
          id: { type: 'string', minLength: 1 },
          label: { type: 'string', minLength: 1 },
        },
      },
    },
    groups: {
      type: 'array',
      maxItems: 30,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'label', 'layer'],
        properties: {
          id: { type: 'string', minLength: 1 },
          label: { type: 'string', minLength: 1 },
          layer: { type: 'string', minLength: 1 },
          parent: { type: 'string', minLength: 1 },
        },
      },
    },
    nodes: {
      type: 'array',
      maxItems: 60,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'label', 'kind', 'layer', 'files', 'changed'],
        properties: {
          id: { type: 'string', minLength: 1 },
          label: { type: 'string', minLength: 1 },
          kind: { enum: NODE_KINDS },
          layer: { type: 'string', minLength: 1 },
          group: { type: 'string', minLength: 1 },
          files: { type: 'array', items: { type: 'string' } },
          changed: { type: 'boolean' },
        },
      },
    },
    edges: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['from', 'to'],
        properties: {
          from: { type: 'string' },
          to: { type: 'string' },
          label: { type: 'string' },
          why: { type: 'string', maxLength: 240 },
        },
      },
    },
  },
} as const;

// The type diagramSchema describes, as a guard.
const isLayer = isObjectOf<DiagramLayer>({ id: isString, label: isString });
const isGroup = isObjectOf<DiagramGroup>({
  id: isString,
  label: isString,
  layer: isString,
  parent: isOptional(isString),
});
const isNode = isObjectOf<DiagramNode>({
  id: isString,
  label: isString,
  kind: isOneOf(NODE_KINDS),
  layer: isOptional(isString),
  group: isOptional(isString),
  files: isArrayOf(isString),
  changed: isBoolean,
});
const isEdge = isObjectOf<DiagramEdge>({
  from: isString,
  to: isString,
  label: isOptional(isString),
  why: isOptional(isString),
});
const isDiagramOutput = isObjectOf<DiagramOutput>({
  version: isOptional(isNumber), // never in agent output: the schema has no `version`
  layers: isArrayOf(isLayer),
  groups: isArrayOf(isGroup),
  nodes: isArrayOf(isNode),
  edges: isArrayOf(isEdge),
});

// What JSON Schema can't say about layers and groups: unique ids, every node in a declared
// layer, every group in a declared layer, a grouped node in a declared group, and a group's
// parent a declared group in the same layer with no cycle. An expansion (`partial`) may name a
// parent that is only on the map; mergeExpansion drops it if it isn't there either.
function checkLayers(d: DiagramOutput, partial = false): string | null {
  const layers = new Set<string>();
  for (const l of d.layers) {
    if (layers.has(l.id)) return `duplicate layer id "${l.id}"`;
    layers.add(l.id);
  }
  const groups = new Map<string, string>(); // group id -> its layer
  for (const g of d.groups) {
    if (groups.has(g.id)) return `duplicate group id "${g.id}"`;
    if (!layers.has(g.layer)) return `group "${g.id}" is in an undeclared layer "${g.layer}"`;
    groups.set(g.id, g.layer);
  }
  return checkGroupParents(d.groups, groups, partial) ?? checkNodePlaces(d.nodes, layers, groups);
}

function checkGroupParents(
  groups: DiagramGroup[],
  layerOf: Map<string, string>,
  partial: boolean,
): string | null {
  const parent = new Map<string, string>();
  for (const g of groups) if (g.parent !== undefined) parent.set(g.id, g.parent);
  for (const g of groups) {
    if (g.parent === undefined) continue;
    if (!layerOf.has(g.parent)) {
      if (partial) continue;
      return `group "${g.id}" has an undeclared parent group "${g.parent}"`;
    }
    if (layerOf.get(g.parent) !== g.layer)
      return `parent group "${g.parent}" is in another layer than group "${g.id}"`;
    if (ancestryLoops(g.id, parent)) return `group "${g.id}" is its own ancestor`;
  }
  return null;
}

// Following parents up from `id` comes back to a group already passed.
function ancestryLoops(id: string, parent: Map<string, string>): boolean {
  const seen = new Set([id]);
  for (let p = parent.get(id); p !== undefined; p = parent.get(p)) {
    if (seen.has(p)) return true;
    seen.add(p);
  }
  return false;
}

// Every node in a declared layer, and a grouped node in a declared group (inGroupLayers has
// already put it in that group's layer).
function checkNodePlaces(
  nodes: DiagramNode[],
  layers: Set<string>,
  layerOf: Map<string, string>,
): string | null {
  for (const n of nodes) {
    if (n.layer === undefined || !layers.has(n.layer))
      return `node "${n.id}" is in an undeclared layer "${n.layer}"`;
    if (n.group === undefined) continue;
    if (!layerOf.has(n.group)) return `node "${n.id}" is in an undeclared group "${n.group}"`;
  }
  return null;
}

// What JSON Schema can't say: ids are unique, edges join existing nodes, layers/groups add up.
function checkDiagram(d: DiagramOutput): string | null {
  const ids = new Set<string>();
  for (const n of d.nodes) {
    if (ids.has(n.id)) return `duplicate node id "${n.id}"`;
    ids.add(n.id);
  }
  const dangling = d.edges.find((e) => !ids.has(e.from) || !ids.has(e.to));
  if (dangling) return `edge ${dangling.from} -> ${dangling.to} refers to a missing node`;
  return checkLayers(d);
}

// A grouped node sits in its group's layer. Agents sometimes give a node the layer its role
// suggests and the group its folder suggests (a service class under app/models/); the group wins.
function inGroupLayers(d: DiagramOutput): DiagramOutput {
  const layerOf = new Map(d.groups.map((g) => [g.id, g.layer]));
  const nodes = d.nodes.map((n) => {
    const layer = n.group === undefined ? undefined : layerOf.get(n.group);
    return layer === undefined ? n : { ...n, layer };
  });
  return { ...d, nodes };
}

const placingNodes =
  (read: AgentSpec<DiagramOutput>['readOutput']): AgentSpec<DiagramOutput>['readOutput'] =>
  (output) =>
    read(isDiagramOutput(output) ? inGroupLayers(output) : output);

// Reads a whole map an agent returned (the Cartographer's slice, a base map).
export const readDiagram = placingNodes(outputReader(isDiagramOutput, checkDiagram));

// Reads an expansion: not checkDiagram, since its edges may point at nodes already on the map.
export const readExpansion = placingNodes(
  outputReader(isDiagramOutput, (d) => checkLayers(d, true)),
);
