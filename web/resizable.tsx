import { type JSX, type RefObject, useRef, useState } from 'react';

// A panel width set by dragging one of its edges (or arrow keys on the handle), remembered per
// browser. `edge` is the side the handle sits on: 'left' for a panel on the right (code pane,
// drafts), 'right' for one on the left (rail). `room` gives an extra, measured upper limit
// (ignored unless positive: under jsdom it measures nothing).
export interface ResizeOptions {
  storageKey: string;
  min: number;
  max?: number;
  edge: 'left' | 'right';
  room?: (el: HTMLElement) => number | undefined;
}

export interface Resize {
  width: number | null; // null until the user resizes
  dragging: boolean;
  min: number;
  max: number;
  handlers: {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => void;
    onPointerUp: () => void;
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  };
}

const STEP = 32;

export function useResizableWidth(
  el: RefObject<HTMLElement | null>,
  { storageKey, min, max = Infinity, edge, room }: ResizeOptions,
): Resize {
  // null until the user resizes: then the panel keeps its CSS width.
  const [width, setWidth] = useState<number | null>(() => {
    try {
      const stored = Number(localStorage.getItem(storageKey));
      return stored === 0 || Number.isNaN(stored) ? null : stored; // nothing stored reads as 0
    } catch {
      return null;
    }
  });
  const [dragging, setDragging] = useState(false);
  // The width the drag last set: pointermove updates may not have rendered by pointerup.
  const dragged = useRef<number | null>(null);
  const clamp = (w: number) => {
    const r = el.current ? room?.(el.current) : undefined;
    return Math.round(Math.max(min, Math.min(w, max, r !== undefined && r > 0 ? r : Infinity)));
  };
  const save = (w: number) => {
    try {
      localStorage.setItem(storageKey, String(w));
    } catch {
      // storage blocked: the width just isn't remembered
    }
  };
  return {
    width,
    dragging,
    min,
    max,
    handlers: {
      onPointerDown(e: React.PointerEvent<HTMLElement>) {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragging(true);
      },
      onPointerMove(e: React.PointerEvent<HTMLElement>) {
        if (!dragging || !el.current) return;
        const rect = el.current.getBoundingClientRect();
        dragged.current = clamp(edge === 'left' ? rect.right - e.clientX : e.clientX - rect.left);
        setWidth(dragged.current);
      },
      onPointerUp() {
        setDragging(false);
        if (dragged.current !== null) save(dragged.current);
        dragged.current = null;
      },
      onKeyDown(e: React.KeyboardEvent<HTMLElement>) {
        const grow = edge === 'left' ? 'ArrowLeft' : 'ArrowRight';
        const shrink = edge === 'left' ? 'ArrowRight' : 'ArrowLeft';
        if (e.key !== grow && e.key !== shrink) return;
        const step = e.key === grow ? STEP : -STEP;
        e.preventDefault();
        const w = clamp((width ?? el.current?.getBoundingClientRect().width ?? 0) + step);
        setWidth(w);
        save(w);
      },
    },
  };
}

// The drag handle: a thin vertical separator, accent-lit on hover, focus and drag.
export function ResizeHandle({
  resize,
  label,
  className,
}: {
  resize: Resize;
  label: string;
  className: string;
}): JSX.Element {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title="Drag, or use the arrow keys, to resize"
      aria-valuenow={resize.width ?? undefined}
      aria-valuemin={resize.min}
      aria-valuemax={Number.isFinite(resize.max) ? resize.max : undefined}
      tabIndex={0}
      className={`resize-handle ${className}`}
      data-dragging={resize.dragging || undefined}
      {...resize.handlers}
    />
  );
}

// A boolean remembered per browser in localStorage (try/catch: blocked storage just forgets).
export function useStoredFlag(
  key: string,
  initial: boolean,
): readonly [boolean, (next: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      const v = localStorage.getItem(key);
      return v === null ? initial : v === 'true';
    } catch {
      return initial;
    }
  });
  const set = (next: boolean) => {
    setOn(next);
    try {
      localStorage.setItem(key, String(next));
    } catch {
      // storage blocked: the choice just isn't remembered
    }
  };
  return [on, set] as const;
}
