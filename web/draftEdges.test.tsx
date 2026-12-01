import { describe, expect, it } from 'vitest';

import { draftEdges } from './draftEdges';

const draft = (id: number, line: number, endLine: number, onDiff = true) => ({
  id,
  line,
  endLine,
  onDiff,
});

describe('draftEdges (one outline per draft block)', () => {
  it('draws top, bottom and sides on a one-line draft', () => {
    expect(draftEdges([draft(1, 5, 5)], null)).toEqual([
      { line: 5, endLine: 5, className: 'rb-draft-on rb-draft-sides rb-draft-top rb-draft-bottom' },
    ]);
  });

  it('draws top on the first line, bottom on the last and only sides on the lines between', () => {
    expect(draftEdges([draft(1, 3, 6)], null)).toEqual([
      { line: 3, endLine: 3, className: 'rb-draft-on rb-draft-sides rb-draft-top' },
      { line: 4, endLine: 5, className: 'rb-draft-on rb-draft-sides' },
      { line: 6, endLine: 6, className: 'rb-draft-on rb-draft-sides rb-draft-bottom' },
    ]);
  });

  it('has no middle range for a two-line draft', () => {
    expect(draftEdges([draft(1, 3, 4)], null)).toEqual([
      { line: 3, endLine: 3, className: 'rb-draft-on rb-draft-sides rb-draft-top' },
      { line: 4, endLine: 4, className: 'rb-draft-on rb-draft-sides rb-draft-bottom' },
    ]);
  });

  it('marks on-diff drafts rb-draft-on and off-diff drafts rb-draft-off', () => {
    expect(draftEdges([draft(1, 2, 2, true), draft(2, 8, 8, false)], null)).toEqual([
      { line: 2, endLine: 2, className: 'rb-draft-on rb-draft-sides rb-draft-top rb-draft-bottom' },
      {
        line: 8,
        endLine: 8,
        className: 'rb-draft-off rb-draft-sides rb-draft-top rb-draft-bottom',
      },
    ]);
  });

  it('adds rb-draft-current to every edge of the current draft only', () => {
    expect(draftEdges([draft(1, 2, 3), draft(2, 8, 8, false)], 1)).toEqual([
      {
        line: 2,
        endLine: 2,
        className: 'rb-draft-on rb-draft-current rb-draft-sides rb-draft-top',
      },
      {
        line: 3,
        endLine: 3,
        className: 'rb-draft-on rb-draft-current rb-draft-sides rb-draft-bottom',
      },
      {
        line: 8,
        endLine: 8,
        className: 'rb-draft-off rb-draft-sides rb-draft-top rb-draft-bottom',
      },
    ]);
  });

  it('gives overlapping drafts each their own edges, with no inset', () => {
    // Draft 2 sits inside draft 1 and shares its last line; draft 3 overlaps draft 1's end.
    expect(draftEdges([draft(1, 1, 4), draft(2, 3, 4), draft(3, 4, 5, false)], null)).toEqual([
      { line: 1, endLine: 1, className: 'rb-draft-on rb-draft-sides rb-draft-top' },
      { line: 2, endLine: 3, className: 'rb-draft-on rb-draft-sides' },
      { line: 4, endLine: 4, className: 'rb-draft-on rb-draft-sides rb-draft-bottom' },
      { line: 3, endLine: 3, className: 'rb-draft-on rb-draft-sides rb-draft-top' },
      { line: 4, endLine: 4, className: 'rb-draft-on rb-draft-sides rb-draft-bottom' },
      { line: 4, endLine: 4, className: 'rb-draft-off rb-draft-sides rb-draft-top' },
      { line: 5, endLine: 5, className: 'rb-draft-off rb-draft-sides rb-draft-bottom' },
    ]);
  });
});
