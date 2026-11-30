import { describe, expect, it } from 'vitest';

import { fuzzyMatch } from './fuzzy';

describe('fuzzy match', () => {
  it('matches the letters of the query in order, not necessarily adjacent', () => {
    expect(fuzzyMatch('rvbs', 'review-boss')).toBe(true);
  });

  it('does not match the letters out of order', () => {
    expect(fuzzyMatch('bsrv', 'review-boss')).toBe(false);
  });

  it('ignores case on both sides', () => {
    expect(fuzzyMatch('RB', 'review-boss')).toBe(true);
    expect(fuzzyMatch('rb', 'Review-Boss')).toBe(true);
  });

  it('matches everything with an empty query', () => {
    expect(fuzzyMatch('', 'review-boss')).toBe(true);
    expect(fuzzyMatch('', '')).toBe(true);
  });

  it('does not match a query longer than the text', () => {
    expect(fuzzyMatch('review-bosses', 'review-boss')).toBe(false);
  });
});
