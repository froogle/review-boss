import { type JSX, type ReactNode, useState } from 'react';

import type { Draft, LineRange } from './api';
import { type DraftRef, where } from './draftQueue';
import { languageOf, Markdown } from './Markdown';
import { useReviewFocus } from './reviewFocus';
import { useSessionWords } from './sessionWords';

// The parts of a review card, shared by the drafts (Drafts.tsx) and agent detail's findings.

// Agent drafts start with a `**title**` line: that line becomes the card's heading.
export function splitTitle(body: string): { title: string | null; rest: string } {
  const m = /^\*\*([^*\n]+)\*\*[ \t]*(?:\n+|$)/.exec(body);
  const title = m?.[1];
  return m && title !== undefined
    ? { title: title.trim(), rest: body.slice(m[0].length) }
    : { title: null, rest: body };
}

// Opens and closes a decided draft's card (#41).
export function Chevron({
  open,
  onToggle,
  label,
}: {
  open: boolean;
  onToggle: () => void;
  label: string;
}): JSX.Element {
  return (
    <button
      type="button"
      className="btn-subtle icon-button chevron"
      aria-expanded={open}
      aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`}
      onClick={onToggle}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden
      >
        <path
          d={open ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

// Header row shared by draft and finding cards.
export function ReviewCardHead({
  badge,
  title,
  state,
  Heading = 'h3',
  after,
}: {
  badge?: ReactNode;
  title: string | null;
  state?: Draft['state'] | undefined;
  Heading?: 'h3' | 'h5';
  after?: ReactNode; // e.g. the collapse chevron of a decided draft
}): JSX.Element {
  return (
    <div className="review-card-head">
      {badge}
      {title !== null && title !== '' && (
        <Heading className="review-card-title">
          <Markdown inline>{title}</Markdown>
        </Heading>
      )}
      {state && (
        <span className={`badge draft-state${state === 'accepted' ? ' status-pass' : ''}`}>
          {state}
        </span>
      )}
      {after}
    </div>
  );
}

// The file:line chip; opens the code there, or closes it when it's already showing that line
// for this draft (#41).
export function Location({
  file,
  range,
  draftRef,
}: {
  file: string;
  range: LineRange;
  draftRef?: DraftRef;
}): JSX.Element {
  const label = where(file, range);
  const words = useSessionWords();
  const jump = useReviewFocus();
  if (!jump) return <span className="location">{label}</span>;
  const can = jump.canJump(file);
  const open = jump.isShowing(file, range.line, draftRef);
  let title = `Not one of ${words.changedFiles}`;
  if (can) title = open ? 'Close code' : 'Open code';
  return (
    <button
      className="location"
      aria-label={`Go to ${label}`}
      aria-expanded={open}
      disabled={!can}
      title={title}
      onClick={(e) => {
        if (open) {
          e.stopPropagation(); // the card would select (and so reopen) it
          jump.close();
          return;
        }
        jump.jumpTo(file, range.line, draftRef);
      }}
    >
      {label}
    </button>
  );
}

// Icon button beside the file:line chip: opens the full-screen code view at the line, with the
// draft selected in its margin. Not shown where there's no code view to open.
export function OpenInCodeView({
  file,
  line,
  draftRef,
}: {
  file: string;
  line: number;
  draftRef?: DraftRef;
}): ReactNode {
  const jump = useReviewFocus();
  if (!jump) return null;
  return (
    <button
      type="button"
      className="btn-subtle icon-button"
      aria-label="Open in code view"
      title="Open in code view"
      onClick={() => jump.openInCodeView(file, line, draftRef)}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path d="M6 2.5H2.5V6M10 2.5h3.5V6M6 13.5H2.5V10M10 13.5h3.5V10" />
        <path d="M6.5 6.5 5 8l1.5 1.5M9.5 6.5 11 8l-1.5 1.5" />
      </svg>
    </button>
  );
}

// A Markdown body that collapses behind "Show more" when long.
export function ReviewBody({ text }: { text: string }): ReactNode {
  const jump = useReviewFocus() ?? undefined;
  const long = text.length > 600 || text.split('\n').length > 12;
  const [open, setOpen] = useState(false);
  if (!text.trim()) return null;
  return (
    <div className="review-body">
      <Markdown className={long && !open ? 'clamped' : undefined} jump={jump}>
        {text}
      </Markdown>
      {long && (
        <button
          className="btn-subtle show-more"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
}

// Wrapped, with fenced code highlighted in the commented file's language.
export function SuggestedFix({ fix, file }: { fix: string; file: string }): JSX.Element {
  return (
    <figure className="suggested-fix" aria-label="Suggested fix">
      <figcaption>Suggested fix</figcaption>
      <Markdown language={languageOf(file)}>{fix}</Markdown>
    </figure>
  );
}
