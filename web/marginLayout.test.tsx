import { describe, expect, it } from 'vitest';

import { stackCards } from './DraftMargin';

const card = (id: number, top: number, height = 50) => ({ id, top, height });

describe('stackCards (margin cards beside their lines)', () => {
  it('keeps cards at their line when they fit', () => {
    expect(stackCards([card(1, 0), card(2, 200)], 8, null)).toEqual(
      new Map([
        [1, 0],
        [2, 200],
      ]),
    );
  });

  it('nudges overlapping cards down, in line order', () => {
    expect(stackCards([card(2, 20), card(1, 0), card(3, 30)], 8, null)).toEqual(
      new Map([
        [1, 0],
        [2, 58],
        [3, 116],
      ]),
    );
  });

  it('keeps the current card at its line and pushes earlier cards up', () => {
    expect(stackCards([card(1, 0), card(2, 20), card(3, 30)], 8, 2)).toEqual(
      new Map([
        [1, -38],
        [2, 20],
        [3, 78],
      ]),
    );
  });
});
