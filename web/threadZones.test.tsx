import { describe, expect, it } from 'vitest';

import { anchorBaseLine } from './threadZones';

// Line changes as Monaco's getLineChanges() reports them (end 0 = empty range on that side).
const change = (os: number, oe: number, ms: number, me: number) => ({
  originalStartLineNumber: os,
  originalEndLineNumber: oe,
  modifiedStartLineNumber: ms,
  modifiedEndLineNumber: me,
});

describe('anchorBaseLine (LEFT threads in the inline diff)', () => {
  // base: 1..33, head: 1..30. Base 8-11 replaced by head 8; base 13 -> head 10; base 15 -> head 12.
  const changes = [change(8, 11, 8, 8), change(13, 13, 10, 10), change(15, 15, 12, 12)];

  it('puts a thread on a removed line after the removed block, before the inserted lines', () => {
    expect(anchorBaseLine(changes, 9)).toEqual({ afterLineNumber: 7, removed: true });
    expect(anchorBaseLine(changes, 13)).toEqual({ afterLineNumber: 9, removed: true });
  });

  it('maps an unchanged base line to the same line in head', () => {
    expect(anchorBaseLine(changes, 3)).toEqual({ afterLineNumber: 3, removed: false });
    expect(anchorBaseLine(changes, 12)).toEqual({ afterLineNumber: 9, removed: false });
    expect(anchorBaseLine(changes, 32)).toEqual({ afterLineNumber: 29, removed: false });
  });

  it('handles pure deletions and pure insertions', () => {
    // base 5-6 deleted after head line 4; 2 lines inserted after base 10 as head 9-10.
    const c = [change(5, 6, 4, 0), change(10, 0, 9, 10)];
    expect(anchorBaseLine(c, 6)).toEqual({ afterLineNumber: 4, removed: true });
    expect(anchorBaseLine(c, 7)).toEqual({ afterLineNumber: 5, removed: false });
    expect(anchorBaseLine(c, 11)).toEqual({ afterLineNumber: 11, removed: false });
  });
});
