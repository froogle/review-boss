import type { JSX } from 'react';

import type { FollowUpThread, ReviewThread } from './api';
import { Markdown } from './Markdown';

// One existing GitHub review thread, read-only (spec §8). Collapsed it is a one-line bar (#40);
// expanded, the comments (Markdown, untrusted) scroll inside a capped height.
export function ReviewThreadView({
  thread,
  expanded,
  onToggle,
  onHide,
}: {
  thread: ReviewThread;
  expanded: boolean;
  onToggle: () => void;
  onHide: () => void;
}): JSX.Element {
  const [first, ...replies] = thread.comments;
  if (!first) throw new Error(`Review thread ${thread.id} has no comments`);
  return (
    <article
      aria-label={`Review thread by ${first.author}`}
      className={`review-thread${expanded ? ' expanded' : ''}`}
    >
      <div className="review-thread-bar">
        <button
          className="review-thread-toggle"
          aria-expanded={expanded}
          title={expanded ? 'Collapse thread' : 'Expand thread'}
          onClick={onToggle}
        >
          <span className="review-thread-avatar" aria-hidden>
            {first.author.charAt(0).toUpperCase()}
          </span>
          <strong>{first.author}</strong>
          {replies.length > 0 && (
            <span className="faint">
              {replies.length} {replies.length === 1 ? 'reply' : 'replies'}
            </span>
          )}
          {!expanded && (
            <span className="review-thread-summary truncate grow">{firstLine(first.body)}</span>
          )}
          <small className="faint">{new Date(first.createdAt).toLocaleString()}</small>
          {thread.outdated && <span className="badge">outdated</span>}
        </button>
        {expanded && (
          <button
            className="btn-subtle"
            onClick={onHide}
            title="Hide this thread until the comments mode is chosen again"
          >
            Hide
          </button>
        )}
      </div>
      {expanded && (
        <div className="review-thread-body">
          {thread.comments.map((c) => (
            <div key={c.id} className="review-thread-comment">
              <strong>{c.author}</strong>{' '}
              <a href={c.url} target="_blank" rel="noopener noreferrer">
                <small>{new Date(c.createdAt).toLocaleString()}</small>
              </a>
              <Markdown>{c.body}</Markdown>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

// A follow-up's thread (#23) as last fetched: each comment (Markdown, untrusted), the reply the
// follow-up answers marked. Shown on the follow-up's card and in the posting modal (#24).
export function FollowUpThreadComments({ thread }: { thread: FollowUpThread | null }): JSX.Element {
  if (!thread || thread.missing) return <p className="muted">The thread is no longer on the PR.</p>;
  return (
    <ul aria-label="Thread" className="follow-up-thread">
      {thread.comments.map((c) => (
        <li key={c.id} className="review-thread-comment">
          <strong>{c.author}</strong>
          {c.id === thread.answering && <span className="muted"> replying to this</span>}
          <Markdown>{c.body}</Markdown>
        </li>
      ))}
    </ul>
  );
}

// The first line of text in a comment, without Markdown/HTML markup (shown as plain text). Also
// how the drafts panel describes what a suppressed draft repeats (#22).
export function firstLine(body: string): string {
  // Two of these regexes backtrack quadratically only on pathological input within the one
  // comment (many `<` without a `>`, a long run of `_` inside a word); comments are short, and
  // their exact matching defines what the summary shows.
  // eslint-disable-next-line sonarjs/super-linear-regex -- bounded by one comment body (see above)
  const text = body.replaceAll(/<!--[\s\S]*?-->/g, '').replaceAll(/<[^>]*>/g, '');
  const line = text.split('\n').find((l) => l.trim()) ?? '';
  return (
    line
      .replace(/^\s*(#+|>|[-*]\s)\s*/, '')
      // eslint-disable-next-line sonarjs/super-linear-regex -- bounded by one comment body (see above)
      .replaceAll(/[*`]|(^|\W)_+|_+(?=\W|$)/g, '$1')
      .trim()
  );
}
