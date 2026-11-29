import type { JSX } from 'react';

import type { Diagram } from './api';
import { type Summary, summaryId, type VisibleEdge } from './diagramLod';

// What a link is and why it exists (#28): its label, the Cartographer's `why`, and the files at
// both ends. A link to or from a collapsed group (#35) stands for several: each is listed.
export function EdgeTip({
  graph,
  summaries,
  edge,
  x,
  y,
}: {
  graph: Diagram;
  summaries: Summary[];
  edge: VisibleEdge;
  x: number;
  y: number;
}): JSX.Element {
  const nameOf = (id: string) => graph.nodes.find((m) => m.id === id)?.label ?? id;
  const end = (id: string) => {
    const g = summaries.find((s) => summaryId(s.id) === id);
    const n = graph.nodes.find((m) => m.id === id);
    let files = 'No files in this repo';
    if (g) files = `${g.count} component${g.count === 1 ? '' : 's'}`;
    else if (n && n.files.length > 0) files = n.files.join(', ');
    return (
      <div className="edge-tip-end">
        <strong>{g?.label ?? n?.label ?? id}</strong>
        <span className="edge-tip-files">{files}</span>
      </div>
    );
  };
  return (
    <div role="tooltip" className="edge-tip" style={{ left: x + 12, top: y + 12 }}>
      {edge.label !== undefined && edge.label !== '' && (
        <div className="edge-tip-label">{edge.label}</div>
      )}
      {edge.why !== undefined && edge.why !== '' && <p className="edge-tip-why">{edge.why}</p>}
      {end(edge.from)}
      <span className="edge-tip-arrow" aria-label="calls">
        ↓
      </span>
      {end(edge.to)}
      {edge.links.length > 1 && (
        <ul className="edge-tip-links" aria-label="Links">
          {edge.links.map((l) => (
            <li key={`${l.from}>${l.to}`}>
              <span className="edge-tip-link">
                {nameOf(l.from)} → {nameOf(l.to)}
                {l.label !== undefined && l.label !== '' && `: ${l.label}`}
              </span>
              {l.why !== undefined && l.why !== '' && <span className="edge-tip-why">{l.why}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
