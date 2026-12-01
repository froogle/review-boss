import type { Draft } from './api';

// Head-side draft outlines (web/draftLines.ts): one outline per draft, as plain line ranges with
// classes, so it is testable without Monaco. The first line has the top edge, the last the bottom
// edge, every line the sides; on-diff/off-diff and the current draft pick the outline's colour.
export function draftEdges(
  drafts: Pick<Draft, 'id' | 'line' | 'endLine' | 'onDiff'>[],
  currentDraftId: number | null,
): { line: number; endLine: number; className: string }[] {
  return drafts.flatMap((d) => {
    const current = d.id === currentDraftId ? ' rb-draft-current' : '';
    const base = `${d.onDiff ? 'rb-draft-on' : 'rb-draft-off'}${current} rb-draft-sides`;
    if (d.line === d.endLine)
      return { line: d.line, endLine: d.line, className: `${base} rb-draft-top rb-draft-bottom` };
    const middle =
      d.endLine - d.line > 1 ? [{ line: d.line + 1, endLine: d.endLine - 1, className: base }] : [];
    return [
      { line: d.line, endLine: d.line, className: `${base} rb-draft-top` },
      ...middle,
      { line: d.endLine, endLine: d.endLine, className: `${base} rb-draft-bottom` },
    ];
  });
}
