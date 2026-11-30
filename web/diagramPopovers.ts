import type { Edge } from '@xyflow/react';
import { type RefObject, useCallback, useEffect, useState } from 'react';

import { modalIsOpen } from './sessionPanels';

interface FindingsOpen {
  id: string;
  above: boolean;
}
interface EdgeTipAt {
  index: number; // in the visible edges
  x: number;
  y: number;
  pinned: boolean;
}
interface Popovers {
  findingsOpen: FindingsOpen | null;
  edgeTip: EdgeTipAt | null;
  toggleFindings: (id: string, above: boolean) => void;
  closeFindings: () => void;
  closePopovers: () => void;
  showTip: (e: { clientX: number; clientY: number }, edge: Edge, pinned: boolean) => void;
  leaveEdge: () => void;
}

// The diagram's two popovers, one at a time: each closes the other.
// The findings list of one node. It closes on a click anywhere else (canvas, a node, the code
// pane), Esc, a pan/zoom by the user, Go to code, and whenever a node is opened (`openNodeId`).
// The link tooltip (#28): follows the hovered edge, or stays put once an edge is clicked
// (pinned). It is placed relative to `box`, the canvas.
export function usePopovers(
  openNodeId: string | null,
  box: RefObject<HTMLDivElement | null>,
): Popovers {
  const [findingsOpen, setFindingsOpen] = useState<FindingsOpen | null>(null);
  const [edgeTip, setEdgeTip] = useState<EdgeTipAt | null>(null);
  const toggleFindings = useCallback((id: string, above: boolean) => {
    setEdgeTip(null);
    setFindingsOpen((o) => (o?.id === id ? null : { id, above }));
  }, []);
  const closeFindings = useCallback(() => setFindingsOpen(null), []);
  const closePopovers = useCallback(() => {
    setFindingsOpen(null);
    setEdgeTip(null);
  }, []);
  useEffect(() => closePopovers(), [openNodeId, closePopovers]);
  const closeTip = useCallback(() => setEdgeTip(null), []);
  useDismiss(findingsOpen !== null || !!edgeTip?.pinned, closeFindings, closeTip, closePopovers);
  const showTip = useCallback(
    (e: { clientX: number; clientY: number }, edge: Edge, pinned: boolean) => {
      const r = box.current?.getBoundingClientRect();
      const tip = {
        index: Number(edge.id.slice(1)),
        x: e.clientX - (r?.left ?? 0),
        y: e.clientY - (r?.top ?? 0),
        pinned,
      };
      if (pinned) setFindingsOpen(null);
      setEdgeTip((t) => (!pinned && t?.pinned === true ? t : tip));
    },
    [box],
  );
  // The pointer left an edge: a tooltip that follows it goes.
  const leaveEdge = () => setEdgeTip((t) => (t?.pinned ? t : null));
  return {
    findingsOpen,
    edgeTip,
    toggleFindings,
    closeFindings,
    closePopovers,
    showTip,
    leaveEdge,
  };
}

// While a popover is open: a pointer down outside the findings list closes it, one off the
// edges and the tooltip closes the tooltip, and Esc closes both.
function useDismiss(
  open: boolean,
  closeFindings: () => void,
  closeTip: () => void,
  closePopovers: () => void,
): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target?.closest('.finding-badges, .finding-popover')) closeFindings();
      if (!target?.closest('.react-flow__edge, .edge-tip')) closeTip();
    };
    // Capture phase, ahead of the code pane's own Esc (which yields to a handled event).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || modalIsOpen()) return; // the modal's own Esc
      e.preventDefault();
      closePopovers();
    };
    document.addEventListener('pointerdown', onDown, { capture: true });
    window.addEventListener('keydown', onKey, { capture: true });
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, closeFindings, closeTip, closePopovers]);
}
