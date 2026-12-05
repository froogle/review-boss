import { type JSX, type ReactNode, useId, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { OWN_PR_REFUSED } from '../shared/review';
import {
  type PostedReview,
  postJson,
  type PreviewComment,
  type PreviewFollowUp,
  type ReviewEvent,
  type ReviewPreview,
} from './api';
import { Markdown } from './Markdown';
import { MarkdownField } from './MarkdownField';
import { FollowUpThreadComments } from './ReviewThreadView';
import { Spinner } from './Spinner';

const EVENTS: { value: ReviewEvent; label: string }[] = [
  { value: 'COMMENT', label: 'Comment' },
  { value: 'REQUEST_CHANGES', label: 'Request changes' },
  { value: 'APPROVE', label: 'Approve' },
];

const where = (c: PreviewComment) =>
  c.endLine === c.line ? `${c.path}:${c.line}` : `${c.path}:${c.line}–${c.endLine}`;

export function RunningNotice({ running }: { running: boolean }): ReactNode {
  return (
    running && (
      <p role="status">Reviewers are still running. Wait for them to finish before posting.</p>
    )
  );
}

// The review preview (spec §10): the editable summary, the inline comments (read-only, grouped by
// file: a comment is edited through its draft, #15), the follow-ups under their threads (#24) and
// the review type, posted only when Post review is pressed. `previous`: reviews already posted for this
// session; posting another one has to be asked for.
export function ReviewPreviewForm({
  sessionId,
  preview,
  previous,
  agentsRunning,
  onPosted,
  onPostFailed,
  onCancel,
}: {
  sessionId: number;
  preview: ReviewPreview;
  previous: PostedReview[];
  agentsRunning: boolean;
  onPosted: (review: PostedReview) => void;
  onPostFailed: () => void; // after the error is shown
  onCancel: () => void;
}): JSX.Element {
  const [body, setBody] = useState(preview.body);
  const [event, setEvent] = useState<ReviewEvent>('COMMENT');
  const [another, setAnother] = useState(false);
  const { posting, error, post } = usePosting(sessionId, onPosted, onPostFailed);
  const last = previous.at(-1);
  const threads = preview.followUps.map((f) => f.threadNodeId);
  const twoReplies = new Set(threads).size !== threads.length;

  return (
    <form
      className="panel stack"
      aria-label="Review preview"
      aria-busy={posting}
      onSubmit={(e) => {
        e.preventDefault();
        void post({
          event,
          body,
          comments: preview.comments,
          summaryDraftIds: preview.summaryDraftIds,
          followUpDraftIds: preview.followUps.map((f) => f.draftId),
          another,
        });
      }}
    >
      <h2>Review preview</h2>
      <RunningNotice running={agentsRunning} />
      {last && (
        <AlreadyPosted last={last} another={another} disabled={posting} onAnother={setAnother} />
      )}
      <MarkdownField
        heading="Review summary"
        label="Review summary"
        value={body}
        disabled={posting}
        onChange={setBody}
      />
      <InlineComments comments={preview.comments} />
      <FollowUps followUps={preview.followUps} twoReplies={twoReplies} />
      <ReviewType event={event} disabled={posting} ownPr={preview.ownPr} onChange={setEvent} />
      <PostActions
        posting={posting}
        error={error}
        canPost={!agentsRunning && !twoReplies && (!last || another)}
        onCancel={onCancel}
      />
    </form>
  );
}

// Posting the review to GitHub; on failure the form stays, with the error. `another`: post even
// though a review was posted for this session before.
function usePosting(
  sessionId: number,
  onPosted: (review: PostedReview) => void,
  onFailed: () => void,
) {
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function post({
    another,
    ...review
  }: {
    event: ReviewEvent;
    body: string;
    comments: PreviewComment[];
    summaryDraftIds: number[];
    followUpDraftIds: number[];
    another: boolean;
  }) {
    setPosting(true);
    setError(null);
    try {
      onPosted(
        await postJson<PostedReview>(`/api/sessions/${sessionId}/posted-reviews`, {
          ...review,
          ...(another && { another: true }),
        }),
      );
    } catch (e) {
      setPosting(false);
      setError(errorMessage(e));
      onFailed();
    }
  }
  return { posting, error, post };
}

// Posting's progress or failure, and Post review / Cancel.
function PostActions({
  posting,
  error,
  canPost,
  onCancel,
}: {
  posting: boolean;
  error: string | null;
  canPost: boolean; // apart from a post already under way
  onCancel: () => void;
}) {
  return (
    <>
      {posting && (
        <ol className="steps">
          <li className="step-active">
            <Spinner /> Posting review to GitHub
          </li>
        </ol>
      )}
      {error !== null && <div role="alert">Posting failed: {error}</div>}
      <div className="row">
        <button type="submit" disabled={posting || !canPost}>
          Post review
        </button>
        <button type="button" className="btn-subtle" disabled={posting} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </>
  );
}

// The review's inline comments, read-only and grouped by file (each file where its first comment
// is; posting keeps the preview's order).
function InlineComments({ comments }: { comments: PreviewComment[] }) {
  if (comments.length === 0) return <p className="muted">No inline comments.</p>;
  const byFile = new Map<string, PreviewComment[]>();
  for (const c of comments) byFile.set(c.path, [...(byFile.get(c.path) ?? []), c]);
  return [...byFile].map(([path, cs]) => (
    <section key={path} aria-label={path} className="stack">
      <h3 className="location">{path}</h3>
      {cs.map((c) => (
        <article key={c.draftIds.join(',')} aria-label={`Comment on ${where(c)}`} className="stack">
          <span className="location muted">{where(c)}</span>
          <Markdown>{c.body}</Markdown>
        </article>
      ))}
    </section>
  ));
}

// The accepted follow-ups (#24), each under the thread it replies in, read-only: the thread's
// comments (the one it answers marked), then your reply. Two in one thread can't be posted together.
function FollowUps({
  followUps,
  twoReplies,
}: {
  followUps: PreviewFollowUp[];
  twoReplies: boolean;
}) {
  if (followUps.length === 0) return null;
  return (
    <section aria-label="Follow-ups" className="stack">
      <h3>Follow-ups</h3>
      {twoReplies && (
        <p role="alert">Two follow-ups reply to one thread: discard one before posting.</p>
      )}
      {followUps.map((f) => (
        <article key={f.draftId} aria-label={followUpLabel(f)} className="stack">
          {!f.thread.missing && (
            <div className="row">
              <span className="location muted">
                {f.thread.fileLevel
                  ? `${f.thread.path} (whole file)`
                  : `${f.thread.path}:${f.thread.line}`}
              </span>
              <a href={f.thread.url} target="_blank" rel="noopener noreferrer">
                View thread on GitHub
              </a>
            </div>
          )}
          <FollowUpThreadComments thread={f.thread} />
          <strong>Your reply</strong>
          <Markdown>{f.body}</Markdown>
        </article>
      ))}
    </section>
  );
}

const followUpLabel = ({ thread: t }: PreviewFollowUp) => {
  if (t.missing) return 'Follow-up';
  return t.fileLevel ? `Follow-up on ${t.path}` : `Follow-up on ${t.path}:${t.line}`;
};

// A review was posted for this session before: link it, and ask before posting another.
function AlreadyPosted({
  last,
  another,
  disabled,
  onAnother,
}: {
  last: PostedReview;
  another: boolean;
  disabled: boolean;
  onAnother: (another: boolean) => void;
}) {
  return (
    <div role="status" className="stack">
      <span>
        A review was already posted for this session.{' '}
        <a href={last.url} target="_blank" rel="noreferrer">
          View on GitHub
        </a>
      </span>
      <label>
        <input
          type="checkbox"
          checked={another}
          disabled={disabled}
          onChange={(e) => onAnother(e.target.checked)}
        />{' '}
        Post another review
      </label>
    </div>
  );
}

// Comment, Request changes or Approve. GitHub refuses an approve or request changes on your own
// PR (`ownPr`), so only Comment is offered there.
function ReviewType({
  event,
  disabled,
  ownPr,
  onChange,
}: {
  event: ReviewEvent;
  disabled: boolean;
  ownPr: boolean;
  onChange: (event: ReviewEvent) => void;
}) {
  const ownPrReason = useId();
  const refused = (ev: ReviewEvent) => ownPr && ev !== 'COMMENT';
  return (
    <fieldset className="row" disabled={disabled}>
      <legend>Review type</legend>
      {EVENTS.map((ev) => (
        <label key={ev.value}>
          <input
            type="radio"
            name="event"
            value={ev.value}
            checked={event === ev.value}
            disabled={refused(ev.value)}
            aria-describedby={refused(ev.value) ? ownPrReason : undefined}
            onChange={() => onChange(ev.value)}
          />{' '}
          {ev.label}
        </label>
      ))}
      {ownPr && (
        <span id={ownPrReason} className="muted">
          {OWN_PR_REFUSED}
        </span>
      )}
    </fieldset>
  );
}
