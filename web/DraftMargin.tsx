import { type JSX, useEffect, useLayoutEffect, useReducer, useRef } from 'react';

import type { Draft } from './api';
import type { DraftsApi } from './draftQueue';
import { DraftCard } from './Drafts';

export interface MarginCard {
  id: number;
  top: number; // where its line is, relative to the top of the editor's viewport
  height: number;
}

// Where each margin card goes: at its line when there's room, else nudged so cards don't
// overlap (in line order, `gap` apart). The current card (`anchor`) stays at its line; cards
// before it are pushed up, cards after it down.
export function stackCards(
  cards: MarginCard[],
  gap: number,
  anchor: number | null,
): Map<number, number> {
  const sorted = cards.toSorted((a, b) => (a.top === b.top ? a.id - b.id : a.top - b.top));
  const at = Math.max(
    0,
    sorted.findIndex((c) => c.id === anchor),
  );
  const pos = new Map<number, number>();
  const fixed = sorted[at];
  if (!fixed) return pos;
  pos.set(fixed.id, fixed.top);
  let below = fixed.top + fixed.height + gap; // where the next card down may start
  const after = sorted.slice(at + 1);
  for (const c of after) {
    const top = Math.max(c.top, below);
    pos.set(c.id, top);
    below = top + c.height + gap;
  }
  let above = fixed.top; // the top of the card below the next one up
  const before = sorted.slice(0, at).toReversed(); // nearest first
  for (const c of before) {
    const top = Math.min(c.top, above - gap - c.height);
    pos.set(c.id, top);
    above = top;
  }
  return pos;
}

// What the margin needs of the editor beside it: where a line is now, and when that changes.
// Adapters: `monacoGeometry` (DiffEditor.tsx) and `FakeGeometry` (testing/fakeGeometry.ts).
export interface EditorGeometry {
  lineCount(): number;
  lineTop(line: number): number; // relative to the top of the editor's viewport
  scrollBy(dy: number): void;
  subscribe(onChange: () => void): () => void; // scroll, content size or layout changed
}

const GAP = 8;
const ESTIMATE = 96; // a compact card's height until it's measured

// The full-screen code view's right margin (spec §8/§9): the open file's drafts as cards beside
// the lines they refer to, moving with the editor's scroll. Drafts whose line the editor doesn't
// show (past the end of the file as it is now) are listed above the code instead.
export function DraftMargin({
  geometry,
  drafts,
  api,
  current,
  onSelect,
}: {
  geometry: EditorGeometry | null; // null until the editor has mounted
  drafts: Draft[];
  api: DraftsApi;
  current: number | null;
  onSelect: (d: Draft) => void;
}): JSX.Element {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  // A layout effect, so the margin follows the editor from the commit that brings the geometry.
  useLayoutEffect(() => geometry?.subscribe(redraw), [geometry]);

  // Card heights, measured as they render and change (a current card opens up).
  const heights = useRef(new Map<number, number>());
  const observer = useRef<ResizeObserver | null>(null);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    observer.current = new ResizeObserver((entries) => {
      let changed = false;
      for (const e of entries) {
        if (!(e.target instanceof HTMLElement)) continue;
        const id = Number(e.target.dataset['draftId']);
        const h = e.target.offsetHeight;
        if (h === 0 || heights.current.get(id) === h) {
          continue;
        }

        heights.current.set(id, h);
        changed = true;
      }
      if (changed) redraw();
    });
    return () => observer.current?.disconnect();
  }, []);
  const measure = (el: HTMLLIElement | null) => {
    if (el) observer.current?.observe(el);
  };

  const lines = geometry?.lineCount() ?? 0;
  // Each shown draft with where its line is.
  const shown = geometry
    ? drafts
        .filter((d) => d.line <= lines)
        .map((d) => ({ draft: d, lineTop: geometry.lineTop(d.line) }))
    : [];
  const elsewhere = geometry ? drafts.filter((d) => d.line > lines) : [];
  const pos = stackCards(
    shown.map(({ draft: d, lineTop }) => ({
      id: d.id,
      top: lineTop,
      height: heights.current.get(d.id) ?? ESTIMATE,
    })),
    GAP,
    current,
  );
  const ordered = shown.toSorted((a, b) =>
    a.draft.line === b.draft.line ? a.draft.id - b.draft.id : a.draft.line - b.draft.line,
  );

  const card = (d: Draft, style?: React.CSSProperties) => (
    <DraftCard
      key={d.id}
      draft={d}
      drafts={api}
      current={d.id === current}
      collapsed={d.id !== current}
      inCodeView
      onSelect={onSelect}
      cardRef={style ? measure : undefined}
      style={style}
    />
  );

  return (
    <>
      {elsewhere.length > 0 && (
        // Folded by default so the code keeps its height; open while one of them is current.
        <details
          className="draft-margin-elsewhere"
          open={elsewhere.some((d) => d.id === current) || undefined}
        >
          <summary className="muted">
            {elsewhere.length} {elsewhere.length === 1 ? 'draft isn’t' : 'drafts aren’t'} on a line
            shown here
          </summary>
          <ul aria-label="Drafts not on a shown line" className="rows review-cards">
            {elsewhere.map((d) => card(d))}
          </ul>
        </details>
      )}
      <aside
        className="draft-margin"
        aria-label="Drafts beside the code"
        // The margin doesn't scroll by itself: wheel over it scrolls the code, and the cards follow.
        onWheel={(e) => geometry?.scrollBy(e.deltaY)}
      >
        <ul aria-label="Drafts by line" className="rows review-cards">
          {ordered.map(({ draft: d, lineTop }) => {
            const top = pos.get(d.id) ?? lineTop; // stackCards places every shown card
            // --dy: where the card's line is, relative to the card (a nudged card's leader points at it).
            return card(d, {
              transform: `translateY(${top}px)`,
              ['--dy' as string]: `${lineTop - top}px`,
            });
          })}
        </ul>
        {geometry && drafts.length === 0 && (
          <p className="draft-margin-empty faint">
            No drafts in this file. Select lines to add one.
          </p>
        )}
      </aside>
    </>
  );
}
