import { act } from '@testing-library/react';

import type { EditorGeometry } from '../DraftMargin';

// Stands in for Monaco's head editor beside the draft margin: fixed-height lines and a scroll
// position the test moves by hand.
export class FakeGeometry implements EditorGeometry {
  private readonly listeners = new Set<() => void>();
  scrollTop = 0;
  lineCount = () => this.lines;
  lineTop = (line: number) => (line - 1) * this.lineHeight - this.scrollTop;
  scrollBy = (dy: number) => this.scrollTo(this.scrollTop + dy);
  subscribe = (onChange: () => void) => {
    this.listeners.add(onChange);
    return () => {
      this.listeners.delete(onChange);
    };
  };
  constructor(
    public lines: number,
    public lineHeight = 20,
  ) {}
  scrollTo(top: number) {
    this.scrollTop = top;
    act(() => this.listeners.forEach((f) => f()));
  }
}
