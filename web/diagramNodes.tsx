import {
  Handle,
  type Node,
  type NodeHandle,
  type NodeProps,
  Position,
  useViewport,
} from '@xyflow/react';
import type { JSX } from 'react';

import type { NodeFindings } from '../shared/nodeFindings';
import type { DiagramNode, Finding } from './api';
import { type GroupBox, type Lane, NODE_HEIGHT, NODE_WIDTH } from './diagramLayout';
import { type Summary, summaryId } from './diagramLod';
import { FindingBadges } from './FindingBadges';
import { KindIcon } from './KindIcon';
import { Spinner } from './Spinner';

// The React Flow nodes of the diagram: lanes, group boxes, collapsed groups and the cards.

type NodeData = DiagramNode & {
  open: boolean;
  expanding: boolean;
  busy: boolean; // a node is expanding (one at a time)
  findingsOpen: false | 'below' | 'above'; // this node's findings list is open (one at a time)
  onToggleFindings: (id: string, above: boolean) => void;
  onCloseFindings: () => void;
  findings?: NodeFindings<Finding> | undefined;
  onOpen?: (node: DiagramNode) => void;
  onExpand?: ((node: DiagramNode) => void) | undefined;
  onChat?: ((node: DiagramNode) => void) | undefined;
  hasChat: boolean; // the node has a chat thread: its 💬 shows a dot (#45)
};
export type ComponentNodeType = Node<NodeData & Record<string, unknown>, 'component'>;
export type LaneNodeType = Node<Lane & { first: boolean } & Record<string, unknown>, 'lane'>;
export type GroupNodeType = Node<
  GroupBox & { onCollapse: (id: string) => void } & Record<string, unknown>,
  'featureGroup'
>;
// A collapsed group (#35): one box standing for everything in it.
type SummaryData = Summary & {
  findingsOpen: false | 'below' | 'above';
  onToggleFindings: (id: string, above: boolean) => void;
  onCloseFindings: () => void;
  onExpandGroup: (id: string) => void;
};
export type SummaryNodeType = Node<SummaryData & Record<string, unknown>, 'summary'>;
export type FlowNode = ComponentNodeType | LaneNodeType | GroupNodeType | SummaryNodeType;

export const nodeTypes = {
  component: ComponentNode,
  lane: LaneNode,
  featureGroup: GroupNode,
  summary: SummaryNode,
};
const DOWN_X = Math.round(NODE_WIDTH / 3);
// Where each card's connectors attach (diagramEdges.ts): across lanes left in, right out; inside a
// lane both on the left. Given up front so edges draw before React Flow measures the cards.
export const HANDLES: (NodeHandle & { id: string })[] = [
  {
    id: 'in',
    type: 'target',
    position: Position.Left,
    x: 0,
    y: NODE_HEIGHT / 2,
    width: 1,
    height: 1,
  },
  {
    id: 'lane-in',
    type: 'target',
    position: Position.Left,
    x: 0,
    y: NODE_HEIGHT / 2,
    width: 1,
    height: 1,
  },
  {
    id: 'lane-out',
    type: 'source',
    position: Position.Left,
    x: 0,
    y: NODE_HEIGHT / 2,
    width: 1,
    height: 1,
  },
  {
    id: 'out',
    type: 'source',
    position: Position.Right,
    x: NODE_WIDTH - 1,
    y: NODE_HEIGHT / 2,
    width: 1,
    height: 1,
  },
  // Backward edges (into a lane further left): out on the left, in on the right.
  {
    id: 'back-out',
    type: 'source',
    position: Position.Left,
    x: 0,
    y: NODE_HEIGHT / 2,
    width: 1,
    height: 1,
  },
  {
    id: 'back-in',
    type: 'target',
    position: Position.Right,
    x: NODE_WIDTH - 1,
    y: NODE_HEIGHT / 2,
    width: 1,
    height: 1,
  },
  // Inside a group (#34): down to a card in a lower row, bottom to top, left of the expand (+) button.
  {
    id: 'down-out',
    type: 'source',
    position: Position.Bottom,
    x: DOWN_X,
    y: NODE_HEIGHT - 1,
    width: 1,
    height: 1,
  },
  { id: 'down-in', type: 'target', position: Position.Top, x: DOWN_X, y: 0, width: 1, height: 1 },
];

// A lane: the dashed separator on its left (not the first) and its label, which stays in view
// at the top of the canvas while the lane is taller than the view.
function LaneNode({ data }: NodeProps<LaneNodeType>): JSX.Element {
  const { y: ty, zoom } = useViewport();
  const visibleTop = -ty / zoom;
  const offset = Math.min(Math.max(0, visibleTop - data.y + 8), Math.max(0, data.height - 48));
  return (
    <div className={`diagram-lane${data.first ? '' : ' separated'}`} aria-hidden>
      <span className="diagram-lane-label" style={{ transform: `translateY(${offset}px)` }}>
        {data.label}
      </span>
    </div>
  );
}

function GroupNode({ data }: NodeProps<GroupNodeType>): JSX.Element {
  return (
    <div className="diagram-group">
      <span className="diagram-group-head">
        <span className="diagram-group-label">{data.label}</span>
        <button
          type="button"
          className="diagram-group-collapse nopan nodrag"
          aria-label={`Collapse ${data.label}`}
          title="Show this group as one box"
          onClick={() => data.onCollapse(data.id)}
        >
          −
        </button>
      </span>
    </div>
  );
}

// Where a collapsed group's links attach: as on a card (HANDLES), on a box of its own size.
export const boxHandles = (width: number, height: number): NodeHandle[] =>
  HANDLES.map((h) => ({ ...h, ...handleAt(h.position, width, height) }));

function handleAt(side: Position, width: number, height: number): { x: number; y: number } {
  switch (side) {
    case Position.Left: {
      return { x: 0, y: height / 2 };
    }
    case Position.Right: {
      return { x: width - 1, y: height / 2 };
    }
    case Position.Top: {
      return { x: Math.round(width / 3), y: 0 };
    }
    case Position.Bottom: {
      return { x: Math.round(width / 3), y: height - 1 };
    }
  }
}

// Handles (HANDLES) where links attach, all hidden but the cross-lane `in` and `out` of a card.
const handleClass = (id: string, card: boolean): string | undefined => {
  if (card && (id === 'in' || id === 'out')) return undefined;
  return id.startsWith('down') ? 'lane-handle down-handle' : 'lane-handle';
};

function Handles({
  handles,
  card = false,
}: {
  handles: (NodeHandle & { id: string })[];
  card?: boolean;
}): JSX.Element {
  return (
    <>
      {handles.map((h) => (
        <Handle
          key={h.id}
          id={h.id}
          type={h.type}
          position={h.position}
          isConnectable={false}
          className={handleClass(h.id, card)}
        />
      ))}
    </>
  );
}

// A collapsed group (#35): its label (sized to stay legible zoomed out), how many components it
// holds and how many of them changed, and their findings. Click to open it (and frame it).
function SummaryNode({ data }: NodeProps<SummaryNodeType>): JSX.Element {
  const changedNote = data.changed > 0 ? ` · ${data.changed} changed` : '';
  const sub = `${data.count} component${data.count === 1 ? '' : 's'}${changedNote}`;
  const findingClass = data.findings ? ` has-findings sev-${data.findings.worst}` : '';
  return (
    <>
      <Handles handles={HANDLES} />
      <button
        type="button"
        className={`diagram-summary nopan${data.changed > 0 ? ' changed' : ''}${findingClass}`}
        aria-label={`Expand ${data.label}`}
        title={`${data.label}: ${sub}`}
        onClick={() => data.onExpandGroup(data.id)}
      >
        <span className="diagram-summary-label">{data.label}</span>
        <span className="diagram-summary-sub">{sub}</span>
      </button>
      {data.findings && (
        <FindingBadges
          label={data.label}
          findings={data.findings}
          open={data.findingsOpen !== false}
          above={data.findingsOpen === 'above'}
          onToggle={(above) => data.onToggleFindings(summaryId(data.id), above)}
          onJumped={data.onCloseFindings}
        />
      )}
    </>
  );
}

function ComponentNode({ data }: NodeProps<ComponentNodeType>): JSX.Element {
  const files = data.files.length > 0 ? data.files.join('\n') : 'No files in this repo';
  const findingClass = data.findings ? ` has-findings sev-${data.findings.worst}` : '';
  const node: DiagramNode = {
    id: data.id,
    label: data.label,
    kind: data.kind,
    files: data.files,
    changed: data.changed,
  };
  return (
    <>
      <Handles handles={HANDLES.slice(0, 3)} card />
      <button
        className={`card diagram-node nopan${data.changed ? ' changed' : ''}${findingClass}`}
        aria-label={`Open ${data.label}`}
        aria-current={data.open || undefined}
        title={`${data.label}\n${files}`}
        onClick={() => data.onOpen?.(node)}
      >
        <span className="card-icon">
          <KindIcon kind={data.kind} />
        </span>
        <span className="card-body">
          <span className="card-label">{data.label}</span>
          <span className="card-sub">
            {data.kind}
            {data.changed && <span className="diagram-changed"> · changed</span>}
          </span>
        </span>
      </button>
      {/* A sibling of the card button (no nested buttons); its clicks don't open the node. */}
      {data.findings && (
        <FindingBadges
          label={data.label}
          findings={data.findings}
          open={data.findingsOpen !== false}
          above={data.findingsOpen === 'above'}
          onToggle={(above) => data.onToggleFindings(data.id, above)}
          onJumped={data.onCloseFindings}
        />
      )}
      {data.onExpand && (
        <button
          className="diagram-expand nopan nodrag"
          aria-label={`Expand neighbours of ${data.label}`}
          title="Pull in this component's callers and callees"
          disabled={data.busy}
          onClick={() => data.onExpand?.(node)}
        >
          {data.expanding ? <Spinner /> : '+'}
        </button>
      )}
      {data.onChat && (
        <button
          className={`diagram-chat nopan nodrag${data.hasChat ? ' has-chat' : ''}`}
          aria-label={`Chat about ${data.label}${data.hasChat ? ' (has a conversation)' : ''}`}
          title="Ask Claude about this component"
          onClick={() => data.onChat?.(node)}
        >
          💬
          {data.hasChat && <span className="dot diagram-chat-dot" aria-hidden />}
        </button>
      )}
      <Handles handles={HANDLES.slice(3)} card />
    </>
  );
}
