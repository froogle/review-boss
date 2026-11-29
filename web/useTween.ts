import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';

import type { FlowNode } from './diagramNodes';

// While `key` (the collapsed groups) changes, each node moves and resizes from where it was drawn
// to its new place over TWEEN_MS (edges follow, since React Flow draws them from the nodes).
// Reduced motion: no glide.
const TWEEN_MS = 260;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
// From `a` to `b` at `t`; a size not known on both ends is `b`.
const mix = (a: number | undefined, b: number | undefined, t: number) =>
  a === undefined || b === undefined ? b : a + (b - a) * t;
export function useTween(nodes: FlowNode[], key: string): FlowNode[] {
  type Geom = { x: number; y: number; width?: number | undefined; height?: number | undefined };
  const drawn = useRef(new Map<string, Geom>());
  const last = useRef(key);
  const [glide, setGlide] = useState<{ from: Map<string, Geom>; start: number } | null>(null);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  if (last.current !== key) {
    last.current = key;
    // jsdom (tests) has no matchMedia.
    if (
      typeof window.matchMedia !== 'function' ||
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      setGlide({ from: new Map(drawn.current), start: performance.now() });
  }
  useEffect(() => {
    if (!glide) return;
    let frame = requestAnimationFrame(function step() {
      if (performance.now() - glide.start >= TWEEN_MS) setGlide(null);
      else {
        tick();
        frame = requestAnimationFrame(step);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [glide]);
  const t = glide ? easeInOut(Math.min(1, (performance.now() - glide.start) / TWEEN_MS)) : 1;
  const out =
    !glide || t >= 1
      ? nodes
      : nodes.map((n) => {
          const f = glide.from.get(n.id);
          if (!f) return n;
          const width = mix(f.width, n.width, t);
          const height = mix(f.height, n.height, t);
          return {
            ...n,
            position: {
              x: f.x + (n.position.x - f.x) * t,
              y: f.y + (n.position.y - f.y) * t,
            },
            ...(width !== undefined && { width }),
            ...(height !== undefined && { height }),
          };
        });
  useLayoutEffect(() => {
    drawn.current = new Map(
      out.map((n) => [
        n.id,
        { x: n.position.x, y: n.position.y, width: n.width, height: n.height },
      ]),
    );
  });
  return out;
}
