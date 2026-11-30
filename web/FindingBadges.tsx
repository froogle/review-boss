import { NodeToolbar, Position } from '@xyflow/react';
import type { JSX, MouseEvent } from 'react';

import { type NodeFindings, SEVERITIES } from '../shared/nodeFindings';
import type { Finding } from './api';
import { useReviewFocus } from './reviewFocus';

// Popover height (styles.css ul.finding-popover max-height) plus its offset: when there's less
// room than this below the node, the list opens above it instead.
const POPOVER_ROOM = 272;

// Count badges on a diagram node card; click them to list the node's findings, each with Go to
// code. Only one list is open at a time: DiagramCanvas owns which (`open`, `onToggle`). The list
// is a NodeToolbar so it stays readable at any canvas zoom. `nodrag nopan nowheel` keep React
// Flow from treating clicks as canvas gestures, and stopPropagation keeps them from counting as
// a click on the node.
const stop = (e: MouseEvent): void => {
  e.stopPropagation();
};

export function FindingBadges({
  label,
  findings,
  open,
  above = false,
  onToggle,
  onJumped,
}: {
  label: string;
  findings: NodeFindings<Finding>;
  open: boolean;
  above?: boolean;
  onToggle: (above: boolean) => void;
  onJumped: () => void;
}): JSX.Element {
  const jump = useReviewFocus();
  const shown = SEVERITIES.filter((s) => findings.counts[s] > 0);
  const total = findings.findings.length;
  const counts = shown.map((s) => `${findings.counts[s]} ${s}`).join(', ');

  function toggle(e: MouseEvent<HTMLButtonElement>) {
    const canvas = e.currentTarget.closest('.react-flow')?.getBoundingClientRect();
    const node = e.currentTarget.closest('.react-flow__node')?.getBoundingClientRect();
    onToggle(
      !!canvas &&
        !!node &&
        canvas.bottom - node.bottom < POPOVER_ROOM &&
        node.top - canvas.top > canvas.bottom - node.bottom,
    );
  }

  return (
    <div className="finding-badges nodrag nopan nowheel" onClick={stop}>
      <button
        type="button"
        className="finding-badges-button"
        aria-expanded={open}
        aria-label={`${total} finding${total === 1 ? '' : 's'}: ${counts}`}
        onClick={toggle}
      >
        {shown.map((s) => (
          <span key={s} className={`badge sev-${s}`}>
            {findings.counts[s]}
          </span>
        ))}
      </button>
      <NodeToolbar
        isVisible={open}
        position={above ? Position.Top : Position.Bottom}
        align="end"
        offset={6}
      >
        <ul
          aria-label={`Findings in ${label}`}
          className="rows finding-popover nodrag nopan nowheel"
          onClick={stop}
        >
          {findings.findings.map((f) => (
            <li key={f.id}>
              <span className={`badge sev-${f.severity}`}>{f.severity}</span>
              <span className="finding-popover-body">
                <strong>{f.title}</strong>
                <span className="faint">
                  {f.agentName} ·{' '}
                  <span className="mono">
                    {f.file}:{f.line}
                  </span>
                </span>
              </span>
              {jump && (
                <button
                  type="button"
                  className="btn-subtle"
                  disabled={!jump.canJump(f.file)}
                  onClick={() => {
                    onJumped();
                    jump.jumpTo(f.file, f.line, { findingId: f.id });
                  }}
                >
                  Go to code
                </button>
              )}
            </li>
          ))}
        </ul>
      </NodeToolbar>
    </div>
  );
}

// What the node colours mean.
export function DiagramLegend(): JSX.Element {
  return (
    <ul aria-label="Legend" className="rows diagram-legend">
      <li className="diagram-changed">
        <span className="dot" /> changed
      </li>
      {SEVERITIES.map((s) => (
        <li key={s} className={`sev-${s}`}>
          <span className="dot" /> {s}
        </li>
      ))}
      <li className="diagram-legend-focus">
        <span className="legend-out" aria-hidden>
          →
        </span>
        <span className="legend-in" aria-hidden>
          ←
        </span>{' '}
        Hover or select a box to trace its links (out, in); hover or click a link for why
      </li>
    </ul>
  );
}
