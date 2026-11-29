import { type JSX, useState } from 'react';

import type { AgentRun, Session } from './api';
import { Spinner } from './Spinner';

// Whether the PR's head has moved since the session's: checked when the dialog opens (not for a
// local session).
export type Head =
  | { state: 'checking' }
  | { state: 'moved'; headSha: string }
  | { state: 'same' }
  | { state: 'error'; error: string };

const short = (sha: string) => sha.slice(0, 7);

// Re-run everything's confirm (#33): lists what will run, with the rebase (when the head moved)
// and rebuilding the base architecture map as options.
export function RerunDialog({
  session,
  head,
  reviewers,
  onConfirm,
  onCancel,
}: {
  session: Session;
  head: Head;
  reviewers: AgentRun[];
  onConfirm: (doRebase: boolean, rebuildMap: boolean) => void;
  onCancel: () => void;
}): JSX.Element {
  const local = session.kind === 'local';
  const [doRebase, setDoRebase] = useState(true);
  const [rebuildMap, setRebuildMap] = useState(false);
  return (
    <div
      role="dialog"
      aria-label="Re-run everything"
      className="panel rerun-dialog stack"
      onKeyDown={(e) => e.key === 'Escape' && onCancel()}
    >
      <h3>Re-run everything</h3>
      <ul className="rerun-plan">
        {local ? (
          <li>Refresh the working-tree snapshot</li>
        ) : (
          <RefreshPlan
            head={head}
            headSha={session.headSha}
            doRebase={doRebase}
            onDoRebase={setDoRebase}
          />
        )}
        <li>
          Re-run {reviewers.length} reviewer{reviewers.length === 1 ? '' : 's'}:{' '}
          {reviewers.map((r) => r.name).join(', ')}
        </li>
        <li>
          Regenerate the diagram
          <label className="rerun-option">
            <input
              type="checkbox"
              checked={rebuildMap}
              onChange={(e) => setRebuildMap(e.target.checked)}
            />{' '}
            Also rebuild the base architecture map (slower; normally reused from the cache)
          </label>
        </li>
      </ul>
      <p className="muted">
        Agents queue behind the usual limit on how many run at once. Untouched suggested drafts from
        the previous runs are replaced; accepted, edited and discarded drafts stay. Your diagram
        layout is kept.
      </p>
      <span className="row">
        <button
          className="btn-primary"
          onClick={() => onConfirm(doRebase, rebuildMap)}
          disabled={!local && head.state === 'checking'}
        >
          Re-run everything
        </button>
        <button className="btn-subtle" onClick={onCancel} autoFocus>
          Cancel
        </button>
      </span>
    </div>
  );
}

// A PR's first line in the plan: whether there are new commits to rebase onto first.
function RefreshPlan({
  head,
  headSha,
  doRebase,
  onDoRebase,
}: {
  head: Head;
  headSha: string;
  doRebase: boolean;
  onDoRebase: (doRebase: boolean) => void;
}): JSX.Element {
  switch (head.state) {
    case 'checking': {
      return (
        <li className="muted">
          <Spinner /> Checking the PR for new commits
        </li>
      );
    }
    case 'moved': {
      return (
        <li>
          <label>
            <input
              type="checkbox"
              checked={doRebase}
              onChange={(e) => onDoRebase(e.target.checked)}
            />{' '}
            Rebase onto the new commits first ({short(headSha)} → {short(head.headSha)})
          </label>
        </li>
      );
    }
    case 'same': {
      return <li className="muted">The PR has no new commits.</li>;
    }
    case 'error': {
      return <li role="alert">Could not check the PR for new commits: {head.error}</li>;
    }
  }
}
