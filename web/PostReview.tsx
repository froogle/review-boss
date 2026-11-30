import { type JSX, useEffect, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { getJson, type PostedReview, type ReviewPreview } from './api';
import { ReviewPreviewForm, RunningNotice } from './ReviewPreviewForm';
import { useSessionEvents } from './sessionEvents';
import { Spinner } from './Spinner';
import { useElapsed } from './useElapsed';

// Live from the session's SSE stream: true while any reviewer is queued or working.
function useAgentsRunning(sessionId: number): boolean {
  const { runs } = useSessionEvents(sessionId);
  return (runs ?? []).some((r) => r.status === 'queued' || r.status === 'working');
}

function Elapsed() {
  const [start] = useState(() => Date.now());
  return <span className="muted">{useElapsed(start)}s</span>;
}

// Spec §10: Claude consolidation (falling back to the plain drafts if it fails or is
// skipped), then a fully editable preview, posted only on explicit confirm. `onPosted`: the
// review went out, so its drafts are posted now (#20) and the queue should load them again.
export function PostReview({
  sessionId,
  onPosted,
}: {
  sessionId: number;
  onPosted: () => void;
}): JSX.Element {
  const [polishMine, setPolishMine] = useState(false);
  const agentsRunning = useAgentsRunning(sessionId);
  const { phase, setPhase, consolidate, openPlain } = usePostingPhase(sessionId, polishMine);

  if (phase.kind === 'closed') {
    return (
      <PostStart
        agentsRunning={agentsRunning}
        polishMine={polishMine}
        onPolishMine={setPolishMine}
        onStart={() => void consolidate()}
      />
    );
  }
  if (phase.kind === 'consolidating') return <Consolidating onSkip={() => void openPlain()} />;
  if (phase.kind === 'consolidateFailed') {
    return (
      <div role="alert">
        {phase.error} <button onClick={() => void consolidate()}>Retry</button>{' '}
        <button onClick={() => void openPlain()}>Use unconsolidated preview</button>
      </div>
    );
  }
  if (phase.kind === 'loading') {
    return (
      <p>
        <Spinner /> Building review preview
      </p>
    );
  }
  if (phase.kind === 'loadFailed') {
    return (
      <div role="alert">
        Couldn't build the review preview: {phase.error}{' '}
        <button onClick={() => void openPlain()}>Retry</button>
      </div>
    );
  }
  if (phase.kind === 'posted') {
    return (
      <p role="status">
        Review posted.{' '}
        <a href={phase.review.url} target="_blank" rel="noreferrer">
          View on GitHub
        </a>
      </p>
    );
  }

  return (
    <ReviewPreviewForm
      sessionId={sessionId}
      preview={phase.preview}
      previous={phase.previous}
      agentsRunning={agentsRunning}
      onPosted={(review) => {
        setPhase({ kind: 'posted', review });
        onPosted();
      }}
      onCancel={() => setPhase({ kind: 'closed' })}
    />
  );
}

// Where posting is: from consolidating the drafts (or loading them as they are) to the editable
// preview and the posted review. Leaving the drafts panel stops a consolidation.
function usePostingPhase(sessionId: number, polishMine: boolean) {
  type Phase =
    | { kind: 'closed' }
    | { kind: 'consolidating' }
    | { kind: 'consolidateFailed'; error: string }
    | { kind: 'loading' }
    | { kind: 'loadFailed'; error: string }
    | { kind: 'editing'; preview: ReviewPreview; previous: PostedReview[] }
    | { kind: 'posted'; review: PostedReview };
  const [phase, setPhase] = useState<Phase>({ kind: 'closed' });
  const abort = useRef<AbortController | null>(null);

  useEffect(() => () => abort.current?.abort(), []);

  const show = (preview: ReviewPreview, previous: PostedReview[]) =>
    setPhase({ kind: 'editing', preview, previous });

  const loadPosted = () => getJson<PostedReview[]>(`/api/sessions/${sessionId}/posted-reviews`);

  async function consolidate() {
    const ctrl = new AbortController();
    abort.current = ctrl;
    setPhase({ kind: 'consolidating' });
    try {
      const [p, posted] = await Promise.all([
        getJson<ReviewPreview>(`/api/sessions/${sessionId}/consolidated-preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ polishMine }),
          signal: ctrl.signal,
        }),
        loadPosted(),
      ]);
      show(p, posted);
    } catch (e) {
      if (!ctrl.signal.aborted) setPhase({ kind: 'consolidateFailed', error: errorMessage(e) });
    }
  }

  // The drafts as they are, without Claude.
  async function openPlain() {
    abort.current?.abort();
    setPhase({ kind: 'loading' });
    try {
      const [p, posted] = await Promise.all([
        getJson<ReviewPreview>(`/api/sessions/${sessionId}/post-preview`),
        loadPosted(),
      ]);
      show(p, posted);
    } catch (e) {
      setPhase({ kind: 'loadFailed', error: errorMessage(e) });
    }
  }
  return { phase, setPhase, consolidate, openPlain };
}

// Before posting: start (consolidating the drafts with Claude), optionally polishing your own
// drafts too. Not while reviewers are running.
function PostStart({
  agentsRunning,
  polishMine,
  onPolishMine,
  onStart,
}: {
  agentsRunning: boolean;
  polishMine: boolean;
  onPolishMine: (polish: boolean) => void;
  onStart: () => void;
}) {
  return (
    <div className="stack">
      <RunningNotice running={agentsRunning} />
      <div className="row">
        <button onClick={onStart} disabled={agentsRunning}>
          Post review…
        </button>
        <label>
          <input
            type="checkbox"
            checked={polishMine}
            onChange={(e) => onPolishMine(e.target.checked)}
          />{' '}
          Polish mine too
        </label>
      </div>
    </div>
  );
}

function Consolidating({ onSkip }: { onSkip: () => void }) {
  return (
    <div className="stack">
      <ol className="steps">
        <li className="step-active">
          <Spinner /> Consolidating drafts with Claude (Sonnet) <Elapsed />
        </li>
      </ol>
      <div className="row">
        <button className="btn-subtle" onClick={onSkip}>
          Skip: use unconsolidated preview
        </button>
      </div>
    </div>
  );
}
