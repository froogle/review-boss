import fdnLayeredJson from '../../test/fixtures/diagrams/fdn-layered.json';
import fdnLegacyJson from '../../test/fixtures/diagrams/fdn-legacy.json';
import fdnNestedJson from '../../test/fixtures/diagrams/fdn-nested.json';
import type { Diagram, DiagramNode, NodeKind } from '../api';

// The stored diagram fixtures in test/fixtures/diagrams, and lookups the diagram tests share.

// A JSON import is typed with `kind: string`: check each node's kind, the rest the compiler checks.
const KINDS: readonly string[] = [
  'ui',
  'controller',
  'service',
  'model',
  'db',
  'external',
] satisfies NodeKind[];
const isKind = (kind: string): kind is NodeKind => KINDS.includes(kind);
const diagram = (
  json: Omit<Diagram, 'nodes'> & { nodes: (Omit<DiagramNode, 'kind'> & { kind: string })[] },
): Diagram => ({
  ...json,
  nodes: json.nodes.map((n) => {
    if (!isKind(n.kind)) throw new Error(`${n.id}: unknown kind ${n.kind}`);
    return { ...n, kind: n.kind };
  }),
});

// The same map as a current Cartographer draws it: layers and page/feature groups.
export const fdnLayered = diagram(fdnLayeredJson);
// A map as stored before #23 (no layers or groups): FDN pages.
export const fdnLegacy = diagram(fdnLegacyJson);
// ... and with nested groups (#35): Logistics UI > FDN show page > Parcels table; Shipping services >
// FDN show, Shipco; FDN controllers, FDN records, Parcels & customers at the top level; locales and
// WUI ungrouped.
export const fdnNested = diagram(fdnNestedJson);

// The lane, group, card or summary with this id; the test fails if there is none.
export const withId = <T extends { id: string }>(items: T[], id: string): T => {
  const item = items.find((i) => i.id === id);
  if (!item) throw new Error(`nothing with id ${id}`);
  return item;
};
