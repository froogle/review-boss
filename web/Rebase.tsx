import { type JSX, type ReactNode, useEffect, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { del, getJson, postJson, type RebaseResult, type RebaseState, type Session } from './api';
import { Step } from './SessionCreation';
import { Spinner } from './Spinner';

const POLL_MS = 300;

export interface Rebase {
  busy: boolean;
  error: string | null;
  start: () => Promise<void>; // never rejects: a failure is in `error`
  dismiss: () => Promise<void>;
}

// Rebasing the session onto the PR's new head (spec §11), or for a local session Refresh
// snapshot (#32: same steps after a new snapshot of the working tree). Started only by the user;
// polls the session while the server works through the steps, passing each update to onSession.
export function useRebase(session: Session, onSession: (s: Session) => void): Rebase {
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onSessionRef = useRef(onSession);
  onSessionRef.current = onSession;
  const running = session.rebase?.status === 'running';

  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => {
      getJson<Session>(`/api/sessions/${session.id}`).then(onSessionRef.current, (e: unknown) =>
        setError(errorMessage(e)),
      );
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [session, running]);

  return {
    busy: posting || running,
    error,
    async start() {
      setPosting(true);
      setError(null);
      try {
        const action = session.kind === 'local' ? 'refresh-snapshot' : 'rebase';
        onSessionRef.current(await postJson<Session>(`/api/sessions/${session.id}/${action}`));
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setPosting(false);
      }
    },
    async dismiss() {
      await del(`/api/sessions/${session.id}/rebase`).catch(() => {
        // Only hides the outcome: hide it here even if the server missed it (it shows again on reload).
      });
      onSessionRef.current({ ...session, rebase: null });
    },
  };
}

// Progress while rebasing, the failed step on failure, and the outcome with re-run offers.
export function RebaseStatus({ session, rebase }: { session: Session; rebase: Rebase }): ReactNode {
  const state = session.rebase;
  const local = session.kind === 'local';
  if (!state && rebase.error !== null) {
    return (
      <div role="alert" className="error-state">
        {local ? 'Could not refresh the snapshot' : 'Could not start the rebase'}
        <pre>{rebase.error}</pre>
      </div>
    );
  }
  if (!state) return null;
  if (state.status === 'running') {
    return (
      <ol className="steps" aria-label={local ? 'Refreshing snapshot' : 'Rebasing session'}>
        {state.steps.map((s) => (
          <Step key={s.label} step={s} />
        ))}
      </ol>
    );
  }
  if (state.status === 'failed')
    return <RebaseFailed state={state} local={local} rebase={rebase} />;
  return <RebaseOutcome state={state} session={session} rebase={rebase} />;
}

// The step it failed at; the session stays where it was. Retry or dismiss.
function RebaseFailed({
  state,
  local,
  rebase,
}: {
  state: RebaseState;
  local: boolean;
  rebase: Rebase;
}) {
  const failed = state.steps.find((s) => s.status === 'failed');
  const verb = local ? 'Refresh' : 'Rebase';
  return (
    <div role="alert" className="error-state">
      {failed ? `${verb} failed at “${failed.label}”` : `${verb} failed`}. The session is still at{' '}
      <span className="mono">{state.fromHead.slice(0, 7)}</span>.<pre>{state.error}</pre>
      <span className="row">
        <button onClick={() => void rebase.start()} disabled={rebase.busy}>
          {rebase.busy && <Spinner />}
          Retry
        </button>
        <button className="btn-subtle" onClick={() => void rebase.dismiss()}>
          Dismiss
        </button>
      </span>
    </div>
  );
}

// Where the session went and what became of its drafts, with a re-run offer for each agent that
// reviewed the old code.
function RebaseOutcome({
  state,
  session,
  rebase,
}: {
  state: RebaseState;
  session: Session;
  rebase: Rebase;
}) {
  const local = session.kind === 'local';
  const r = state.result;
  if (!r) throw new Error('A finished rebase has no result');
  return (
    <section className="panel" aria-label={local ? 'Refresh result' : 'Rebase result'}>
      <RebaseSummary result={r} fromHead={state.fromHead} local={local} />
      {r.rerun.length > 0 && (
        <>
          <p className="muted">These agents reviewed the old {local ? 'snapshot' : 'commits'}:</p>
          <span className="row">
            {r.rerun.map((a) => (
              <RerunButton key={a.key} sessionId={session.id} agent={a} />
            ))}
          </span>
        </>
      )}
      <button className="btn-subtle" onClick={() => void rebase.dismiss()}>
        Dismiss
      </button>
    </section>
  );
}

function RebaseSummary({
  result: r,
  fromHead,
  local,
}: {
  result: RebaseResult;
  fromHead: string;
  local: boolean;
}) {
  if (local && r.toHead === fromHead) return <p>No changes since the last snapshot.</p>;
  const old = local ? 'snapshot' : 'head';
  return (
    <p>
      {local ? 'Snapshot refreshed to' : 'Rebased onto'}{' '}
      <span className="mono">{r.toHead.slice(0, 7)}</span>: {r.reanchored} drafts re-anchored,{' '}
      {r.flagged} flagged{r.flagged > 0 && ' (their lines changed; see the draft queue)'}.{' '}
      {r.changedFiles.length === 0
        ? `No files changed since the old ${old}.`
        : `${r.changedFiles.length} files changed since the old ${old}.`}
    </p>
  );
}

function RerunButton({
  sessionId,
  agent,
}: {
  sessionId: number;
  agent: { key: string; name: string };
}): JSX.Element {
  const [state, setState] = useState<'idle' | 'pending' | 'started'>('idle');
  const [error, setError] = useState<string | null>(null);
  async function rerun() {
    setState('pending');
    setError(null);
    try {
      await postJson(`/api/sessions/${sessionId}/agents/${agent.key}/run`);
      setState('started');
    } catch (e) {
      setError(errorMessage(e));
      setState('idle');
    }
  }
  if (state === 'started') return <span className="muted">{agent.name} started</span>;
  return (
    <>
      <button disabled={state === 'pending'} onClick={() => void rerun()}>
        {state === 'pending' && <Spinner />}
        Re-run {agent.name}
      </button>
      {error !== null && <span role="alert">{error}</span>}
    </>
  );
}
