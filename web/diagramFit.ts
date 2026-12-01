import type { ReactFlowInstance } from '@xyflow/react';
import { type RefObject, useEffect, useRef } from 'react';

import type { AutoLayout } from './diagramLayout';
import type { FlowNode } from './diagramNodes';
import { FIT_PADDING, type FitTarget, fitTarget } from './mapView';

const MIN_FOCUS_ZOOM = 0.65;

interface FitInputs {
  box: RefObject<HTMLDivElement | null>;
  flow: RefObject<ReactFlowInstance<FlowNode> | null>;
  fitting: RefObject<{ until: number; reflowed: boolean } | null>;
  live: RefObject<Parameters<typeof fitTarget>[0]>;
  placed: AutoLayout | null;
  openNodeId: string | null;
  refitKey: number;
  fitFloor: number;
}

// Re-frames the canvas (`box`) after a new layout (`placed`), when a node is opened or closed,
// when `refitKey` changes, and whenever the canvas resizes (the split, the drafts panel, the
// window): the open node with its direct neighbours, or the whole map (mapView.ts, fitTarget),
// as `live` holds it then. `fitting` is set while our own fit runs. Opening another node while
// one is open only pans to it, at the zoom the canvas has (#49).
export function useFit(inputs: FitInputs): void {
  const { box, flow, fitting, live, placed, openNodeId, refitKey, fitFloor } = inputs;
  const shown = useRef(openNodeId);
  useEffect(() => {
    const switched = shown.current !== null && openNodeId !== null && shown.current !== openNodeId;
    shown.current = openNodeId;
    const el = box.current;
    if (!el || !placed) return;
    let frame = 0;
    let again = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refit = () => {
      cancelAnimationFrame(frame);
      // Two frames: React Flow takes in the canvas's new size a frame after a resize, and a fit
      // before that used the old width (seen when the drafts panel closed: the map stayed small).
      frame = requestAnimationFrame(() => (frame = requestAnimationFrame(fit)));
    };
    const fit = () => {
      const f = flow.current;
      if (!f) return;
      // The zoom changes the level of detail, and so the map: that reflow is framed here, not
      // anchored (see the anchor in DiagramCanvas).
      // A reflow already under way (Expand all / Collapse all, #64) is framed once more too.
      const prior = fitting.current;
      const reflowing = prior !== null && prior.reflowed && performance.now() < prior.until;
      fitting.current = { until: performance.now() + 400, reflowed: reflowing };
      const target = fitTarget(
        live.current,
        { width: el.clientWidth, height: el.clientHeight },
        fitFloor,
      );
      if (!target) return;
      show(f, target);
      if ('viewport' in target) return;
      // The zoom reflowed the map under the node: frame it once more where it is now.
      clearTimeout(timer);
      timer = setTimeout(() => fitting.current?.reflowed && again++ < 1 && fit(), 300);
    };
    // Linear keeps the zoom exact on the way (the default dips it, and can change the level of
    // detail); the default ease still applies.
    const pan = () => {
      const f = flow.current;
      const open = live.current.openNodeId;
      const n = f && open !== null ? f.getInternalNode(live.current.rep?.get(open) ?? open) : null;
      if (!f || !n) return;
      const { x, y } = n.internals.positionAbsolute;
      const width = n.measured.width ?? n.width ?? 0;
      const height = n.measured.height ?? n.height ?? 0;
      void f.setCenter(x + width / 2, y + height / 2, {
        zoom: f.getZoom(),
        duration: 300,
        interpolate: 'linear',
      });
    };
    if (switched) frame = requestAnimationFrame(() => (frame = requestAnimationFrame(pan)));
    else refit();
    // A ResizeObserver reports the size when it starts observing: after a switch, a report of the
    // size the canvas had then is no resize. A hidden canvas (0×0) is refit once it is shown.
    const sizeOf = () => `${el.clientWidth}×${el.clientHeight}`;
    let unchanged = switched ? sizeOf() : null;
    const ro = new ResizeObserver(() => {
      if (unchanged === sizeOf()) return;
      unchanged = null;
      refit();
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [box, flow, fitting, live, placed, openNodeId, refitKey, fitFloor]);
}

// The whole map is set directly: React Flow's fitView, called again before an earlier one
// settles, can keep the earlier result. Nodes are framed.
function show(f: ReactFlowInstance<FlowNode>, target: FitTarget): void {
  if ('viewport' in target) {
    void f.setViewport(target.viewport, { duration: 200 });
    return;
  }
  void f.fitView({
    nodes: target.nodeIds.map((id) => ({ id })),
    padding: FIT_PADDING,
    maxZoom: 1,
    // Beside the code the canvas is narrow: keep the open node legible even if some of
    // its neighbours end up off-screen.
    minZoom: MIN_FOCUS_ZOOM,
    duration: 200,
  });
}
