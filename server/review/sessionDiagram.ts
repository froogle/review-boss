import type { Db } from '../db';
import { readStoredJson } from '../json';
import { type Diagram, MAP_VERSION, mapIsStale } from './diagram';

// A session's diagram in `session_diagrams`: the map of its latest successful Cartographer run,
// expansions merged in, and the user's layout of it.

// The user's manual layout of a session's diagram (#23): dragged node positions, and nodes moved
// into another lane or group (null = out of any group). It outlives re-runs and expansions; ids
// no longer on the map are ignored by the UI.
export interface DiagramLayout {
  positions: Record<string, { x: number; y: number }>;
  layers: Record<string, string>;
  groups: Record<string, string | null>;
}

const emptyLayout = (): DiagramLayout => ({ positions: {}, layers: {}, groups: {} });

export const diagramLayoutSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['positions', 'layers', 'groups'],
  properties: {
    positions: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y'],
        properties: { x: { type: 'number' }, y: { type: 'number' } },
      },
    },
    layers: { type: 'object', additionalProperties: { type: 'string' } },
    groups: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
  },
} as const;

export interface SessionDiagram {
  runId: number;
  createdAt: string;
  graph: Diagram;
  layout: DiagramLayout;
  stale: boolean; // predates the current map contract (mapIsStale): the UI offers Regenerate
}

// One diagram per session: a newer successful run replaces it.
export function saveSessionDiagram(
  db: Db,
  sessionId: number,
  runId: number,
  graph: Diagram,
  createdAt: string,
): void {
  db.prepare(
    `INSERT INTO session_diagrams (session_id, agent_run_id, graph_json, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (session_id) DO UPDATE SET agent_run_id = excluded.agent_run_id, graph_json = excluded.graph_json,
       created_at = excluded.created_at`,
  ).run(sessionId, runId, JSON.stringify({ ...graph, version: MAP_VERSION }), createdAt);
}

export function getSessionDiagram(db: Db, sessionId: number): SessionDiagram | undefined {
  const row = db
    .prepare<[number], { runId: number; createdAt: string; graph: string; layout: string | null }>(
      `SELECT agent_run_id AS runId, created_at AS createdAt, graph_json AS graph, layout_json AS layout
       FROM session_diagrams WHERE session_id = ?`,
    )
    .get(sessionId);
  if (!row) return undefined;
  const graph = readStoredJson<Diagram>(row.graph);
  return {
    ...row,
    graph,
    layout: row.layout === null ? emptyLayout() : readStoredJson<DiagramLayout>(row.layout),
    stale: mapIsStale(graph),
  };
}

// Null resets to the automatic layout. False when the session has no diagram.
export function saveDiagramLayout(
  db: Db,
  sessionId: number,
  layout: DiagramLayout | null,
): boolean {
  const json = layout && JSON.stringify(layout);
  return (
    db
      .prepare(`UPDATE session_diagrams SET layout_json = ? WHERE session_id = ?`)
      .run(json, sessionId).changes > 0
  );
}

export function replaceSessionGraph(db: Db, sessionId: number, graph: Diagram): void {
  db.prepare(`UPDATE session_diagrams SET graph_json = ? WHERE session_id = ?`).run(
    JSON.stringify(graph),
    sessionId,
  );
}
