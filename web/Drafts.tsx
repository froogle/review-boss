import { type CSSProperties, type JSX, type Ref, useEffect, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import type { Draft, LineRange } from './api';
import { DraftControls } from './DraftControls';
import { type DraftsApi, isDecided, postableCount, queueOrder, where } from './draftQueue';
import { Chevron, Location, OpenInCodeView, ReviewCardHead, splitTitle } from './ReviewCard';
import { useReviewFocus } from './reviewFocus';
import { firstLine, FollowUpThreadComments } from './ReviewThreadView';
import { useSessionWords } from './sessionWords';

export function CommentForm({
  file,
  range,
  onSubmit,
}: {
  file: string;
  range: LineRange;
  onSubmit: (body: string) => Promise<void>;
}): JSX.Element {
  const [body, setBody] = useState('');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void onSubmit(body);
      }}
    >
      <textarea
        aria-label={`Comment on ${where(file, range)}`}
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      <button type="submit" disabled={!body.trim()}>
        Add comment
      </button>
    </form>
  );
}

// The first card of the draft under root, matched by its data-draft-id.
export function draftCardIn(root: ParentNode, id: number): HTMLElement | undefined {
  return [...root.querySelectorAll<HTMLElement>('[data-draft-id]')].find(
    (card) => card.dataset['draftId'] === String(id),
  );
}

// Undecided suggestions first (blockers first), then your own drafts; decided suggestions are
// folded away under "Decided (N)" (#41), and drafts already posted under "Posted (N)" (#20). The current draft (spec §9 selection sync) is
// highlighted and scrolled into view whenever it changes. `followUps`: the follow-ups its own
// section shows (default all; the Drafts tab leaves out those listed on the Follow-ups tab, #80).
// `count`: whether it shows the publish count (the tabs show it above themselves instead, #80).
export function DraftQueue({
  drafts,
  followUps = drafts.followUps,
  count = true,
}: {
  drafts: DraftsApi;
  followUps?: Draft[];
  count?: boolean;
}): JSX.Element {
  const focus = useReviewFocus();
  const current = focus?.current ?? null;
  const { undecided, yours, decided, posted } = queueOrder(drafts.drafts);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (current === null || !panel.current) return;
    // jsdom has no matchMedia.
    const reduce =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    draftCardIn(panel.current, current)?.scrollIntoView({
      block: 'nearest',
      behavior: reduce ? 'auto' : 'smooth',
    });
  }, [current]);
  const card = (d: Draft) => (
    <DraftCard
      key={d.id}
      draft={d}
      drafts={drafts}
      current={d.id === current}
      onSelect={focus ? (x) => focus.jumpTo(x.file, x.line, { draftId: x.id }) : undefined}
    />
  );
  return (
    <section ref={panel} className="panel">
      <h2>Drafts</h2>
      {count && <PublishCount drafts={drafts} />}
      {drafts.loadError !== null && (
        <p role="alert">Could not load the drafts: {drafts.loadError}</p>
      )}
      {undecided.length === 0 && decided.length > 0 && (
        <p role="status" className="all-reviewed">
          All suggestions reviewed
        </p>
      )}
      <ul aria-label="Draft queue" className="rows review-cards">
        {undecided.map(card)}
        {yours.map(card)}
      </ul>
      {followUps.length > 0 && (
        // Replies to pushback on your GitHub threads (#23): not on a diff line; posted as replies (#24).
        <section aria-label={`Follow-ups (${followUps.length})`} className="stack">
          <h3>Follow-ups ({followUps.length})</h3>
          <ul aria-label="Follow-ups" className="rows review-cards">
            {followUps.map((d) => (
              <FollowUpCard key={d.id} draft={d} drafts={drafts} />
            ))}
          </ul>
        </section>
      )}
      {decided.length > 0 && (
        // Folded by default; open while one of them is current.
        <details
          className="decided-drafts"
          aria-label={`Decided (${decided.length})`}
          open={decided.some((d) => d.id === current) || undefined}
        >
          <summary>Decided ({decided.length})</summary>
          <ul aria-label="Decided drafts" className="rows review-cards">
            {decided.map(card)}
          </ul>
        </details>
      )}
      {posted.length > 0 && (
        <details
          className="decided-drafts"
          aria-label={`Posted (${posted.length})`}
          open={posted.some((d) => d.id === current) || undefined}
        >
          <summary>Posted ({posted.length})</summary>
          <ul aria-label="Posted drafts" className="rows review-cards">
            {posted.map(card)}
          </ul>
        </details>
      )}
      {drafts.suppressed.length > 0 && (
        // Repeats of prior issues (#22): folded away, each beside what it repeats.
        <details className="decided-drafts" aria-label={`${drafts.suppressed.length} suppressed`}>
          <summary>{drafts.suppressed.length} suppressed</summary>
          <ul aria-label="Suppressed drafts" className="rows review-cards">
            {drafts.suppressed.map((d) => (
              <SuppressedDraft key={d.id} draft={d} restore={drafts.restore} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

// How many of the drafts will go out with the next review. Follow-ups are posted too (#24), so
// they count with the drafts.
export function PublishCount({ drafts }: { drafts: DraftsApi }): JSX.Element {
  const counted = [...drafts.drafts, ...drafts.followUps];
  const words = useSessionWords();
  return (
    <p className="muted">
      {postableCount(counted)} of {counted.filter((d) => d.state !== 'posted').length} drafts will
      be {words.published}
    </p>
  );
}

// A follow-up (#23): your reply to pushback on one of your GitHub threads, shown with the thread
// (the reply it answers marked) and a link to it on GitHub. A comment on a whole file has no line.
// `inThread`: shown under its thread (#80), which already gives the place, link and comments.
export function FollowUpCard({
  draft: d,
  drafts,
  inThread = false,
}: {
  draft: Draft;
  drafts: DraftsApi;
  inThread?: boolean;
}): JSX.Element {
  // Current in the Follow-ups tab's review focus (#83), marked like the queue's current draft.
  const current = useReviewFocus()?.current === d.id;
  return (
    <li
      data-draft-id={d.id}
      tabIndex={-1}
      aria-current={current || undefined}
      className={`review-card accent-left draft-${d.state}${current ? ' current' : ''}`}
    >
      <ReviewCardHead
        badge={<span className="badge origin-follow-up">Follow-up</span>}
        title={splitTitle(d.body).title}
        state={d.state}
      />
      {!inThread && <FollowUpMeta draft={d} />}
      {!inThread && <FollowUpThreadComments thread={d.thread} />}
      <DraftControls draft={d} drafts={drafts} />
    </li>
  );
}

// Where a follow-up goes, who wrote it, and its thread on GitHub.
function FollowUpMeta({ draft: d }: { draft: Draft }) {
  const t = d.thread;
  return (
    <div className="review-card-meta">
      <span>{t && !t.missing && t.fileLevel ? `${d.file} (whole file)` : where(d.file, d)}</span>
      <span className="muted">{d.agentName ?? 'agent'}</span>
      {t && !t.missing && t.resolved && <span className="badge">resolved</span>}
      {t && !t.missing && (
        <a href={t.url} target="_blank" rel="noopener noreferrer">
          View thread on GitHub
        </a>
      )}
    </div>
  );
}

// A finding the matching agent judged a repeat (#22), beside what it repeats, with Restore.
function SuppressedDraft({
  draft: d,
  restore,
}: {
  draft: Draft;
  restore: (id: number) => Promise<void>;
}): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const title = splitTitle(d.body).title ?? firstLine(d.body);
  const sev = d.severity ? ` sev-${d.severity}` : '';
  return (
    <li className={`review-card accent-left draft-suppressed${sev}`}>
      <ReviewCardHead badge={<DraftBadge draft={d} />} title={title} state={d.state} />
      <div className="review-card-meta">
        <span>{where(d.file, d)}</span>
        <span className="muted">{d.agentName ?? 'agent'}</span>
      </div>
      <p>
        <span className="muted">Duplicate of </span>
        <DuplicateTarget draft={d} />
      </p>
      <button
        className="btn-subtle"
        onClick={() => {
          setError(null);
          restore(d.id).catch((e: unknown) => setError(errorMessage(e)));
        }}
      >
        Restore
      </button>
      {error !== null && <p role="alert">Could not restore: {error}</p>}
    </li>
  );
}

// What a suppressed draft repeats: a prior draft, a GitHub thread's root comment, or one gone.
function DuplicateTarget({ draft: d }: { draft: Draft }): JSX.Element {
  const of = d.duplicateOf;
  if (!of || of.kind === 'missing')
    return of?.what === 'thread' ? (
      <span>a GitHub thread no longer on the PR</span>
    ) : (
      <span>a draft that has since been deleted</span>
    );
  if (of.kind === 'thread')
    return (
      <span>
        <a href={of.url} target="_blank" rel="noreferrer">
          GitHub thread
        </a>{' '}
        on {where(of.path, { line: of.startLine ?? of.line, endLine: of.line })} by {of.author}:{' '}
        {firstLine(of.body)}
      </span>
    );
  return (
    <span>
      {where(of.file, of)} <span className="badge">{of.state}</span>{' '}
      {splitTitle(of.body).title ?? firstLine(of.body)}
      {of.earlierSession && <span className="muted"> (earlier session)</span>}
    </span>
  );
}

// One draft: severity (or "yours"), title, where it goes, body, fix and actions. Used by the
// queue and the full-screen code view's margin. Clicking the card (not one of its controls)
// selects it; `collapsed` leaves out the body and actions (the margin's non-current cards).
// `inCodeView`: already in the code view, so the card doesn't offer to open it again.
export function DraftCard({
  draft: d,
  drafts,
  current = false,
  collapsed = false,
  inCodeView = false,
  onSelect,
  cardRef,
  style,
}: {
  draft: Draft;
  drafts: DraftsApi;
  current?: boolean;
  collapsed?: boolean;
  inCodeView?: boolean;
  onSelect?: ((d: Draft) => void) | undefined;
  cardRef?: Ref<HTMLLIElement> | undefined;
  style?: CSSProperties | undefined;
}): JSX.Element {
  const title = splitTitle(d.body).title;
  const words = useSessionWords();
  // A decided suggestion is one line (#41) until its row is clicked open.
  const [open, setOpen] = useState(false);
  const rolled = isDecided(d) && !open;
  const chevron = isDecided(d) ? (
    <Chevron open={open} onToggle={() => setOpen(!open)} label={title ?? where(d.file, d)} />
  ) : undefined;
  const badge = <DraftBadge draft={d} />;
  const sev = d.severity ? ` sev-${d.severity}` : '';
  const excerpt = d.body.trim().split('\n', 1)[0] ?? '';
  return (
    <li
      ref={cardRef}
      style={style}
      data-draft-id={d.id}
      tabIndex={-1}
      aria-current={current || undefined}
      className={`review-card accent-left draft-${d.state}${sev}${current ? ' current' : ''}${onSelect || rolled ? ' selectable' : ''}${rolled ? ' rolled' : ''}`}
      onClick={(e) => {
        // The file:line chip selects too; other buttons, links and edit boxes do their own thing.
        if (
          e.target instanceof Element &&
          e.target.closest('a, textarea, input, button:not(.location)')
        ) {
          return;
        }
        if (rolled) setOpen(true);
        onSelect?.(d);
      }}
    >
      {rolled ? (
        <>
          <ReviewCardHead badge={badge} title={title ?? excerpt} state={d.state} after={chevron} />
          <Location file={d.file} range={d} draftRef={{ draftId: d.id }} />
        </>
      ) : (
        <>
          <ReviewCardHead badge={badge} title={title} state={d.state} after={chevron} />
          <DraftMeta draft={d} inCodeView={inCodeView} />
          {d.stale && d.state !== 'posted' && (
            <p role="status">
              Lines changed in {words.newWork}, so this draft won’t be {words.published}. Comment on
              the new lines instead.
            </p>
          )}
          {collapsed ? (
            (title ?? '') === '' && <p className="review-card-excerpt">{excerpt}</p>
          ) : (
            <DraftControls draft={d} drafts={drafts} />
          )}
        </>
      )}
    </li>
  );
}

// The draft's severity, or "yours" for one the user wrote.
function DraftBadge({ draft: d }: { draft: Draft }) {
  return d.severity ? (
    <span className={`badge badge-solid sev-${d.severity}`}>{d.severity}</span>
  ) : (
    <span className="badge origin-you">yours</span>
  );
}

// Where the draft goes (and the way into the code view there), who wrote it, and whether it is
// on the diff.
function DraftMeta({ draft: d, inCodeView }: { draft: Draft; inCodeView: boolean }) {
  return (
    <div className="review-card-meta">
      <Location file={d.file} range={d} draftRef={{ draftId: d.id }} />
      {!inCodeView && <OpenInCodeView file={d.file} line={d.line} draftRef={{ draftId: d.id }} />}
      <span className="muted">{d.origin === 'agent' ? (d.agentName ?? 'agent') : 'you'}</span>
      <span className={`badge ${d.onDiff ? 'on-diff' : 'off-diff'}`}>
        {d.onDiff ? 'on-diff' : 'off-diff'}
      </span>
    </div>
  );
}
