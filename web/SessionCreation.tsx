import { type JSX, useEffect, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { getJson, postJson, type Session, type SessionStep } from './api';
import { Spinner } from './Spinner';
import { useElapsed } from './useElapsed';

const POLL_MS = 300;

export interface SessionCreation {
  session: Session | null;
  error: string | null;
  busy: boolean;
  start: (repo: string, pr: number | string) => Promise<void>;
  startLocal: (repo: string, base: string) => Promise<void>;
  retry: () => void; // the last start, again
}

// Starts a session (POST /api/sessions, or /api/local-sessions for local changes) and polls it
// while the server creates the workspace. Calls onOpen once the session is open. The start
// functions never reject: a failure is in `error`.
export function useSessionCreation(onOpen: (s: Session) => void): SessionCreation {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const last = useRef<{ url: string; body: object } | null>(null);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  async function post(url: string, body: object) {
    last.current = { url, body };
    setPosting(true);
    setError(null);
    setSession(null);
    try {
      setSession(await postJson<Session>(url, body));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPosting(false);
    }
  }

  useEffect(() => {
    if (session?.status === 'open') onOpenRef.current(session);
    if (session?.status !== 'creating') return;
    const timer = setTimeout(() => {
      getJson<Session>(`/api/sessions/${session.id}`).then(setSession, (e: unknown) =>
        setError(errorMessage(e)),
      );
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [session]);

  return {
    session,
    error,
    busy: posting || session?.status === 'creating',
    start: (repo: string, pr: number | string) => post('/api/sessions', { repo, pr }),
    startLocal: (repo: string, base: string) => post('/api/local-sessions', { repo, base }),
    retry: () => {
      if (last.current) void post(last.current.url, last.current.body);
    },
  };
}

// Step list while creating, plus the failed step's error and Retry.
export function CreationProgress({ creation }: { creation: SessionCreation }): JSX.Element {
  const { session, error, busy } = creation;
  const failedStep = session?.steps.find((s) => s.status === 'failed');
  const failure = session?.status === 'failed' ? session.error : error;
  return (
    <>
      {busy && !session && (
        <p>
          <Spinner /> Starting…
        </p>
      )}
      {session && session.status !== 'open' && (
        <ol className="steps" aria-label="Creating workspace">
          {session.steps.map((s) => (
            <Step key={s.label} step={s} />
          ))}
        </ol>
      )}
      {failure !== null && !busy && (
        <div role="alert" className="error-state">
          {failedStep ? `Failed at “${failedStep.label}”` : 'Could not start the session'}
          <pre>{failure}</pre>
          {session && <button onClick={creation.retry}>Retry</button>}
        </div>
      )}
    </>
  );
}

export function Step({ step }: { step: SessionStep }): JSX.Element {
  if (step.status !== 'active') return <li className={`step-${step.status}`}>{step.label}</li>;
  return (
    <li className="step-active">
      <Spinner />
      {step.label} <Elapsed since={step.startedAt} />
    </li>
  );
}

function Elapsed({ since }: { since: string | null }) {
  return <span className="muted">{useElapsed(since) ?? 0}s</span>;
}

// Shown when resuming an open session whose worktree is missing or broken (e.g. the server was
// killed mid `git worktree add`): close it and create the workspace again.
export function RecreateWorkspace({
  session,
  onSession,
}: {
  session: Session;
  onSession: (s: Session) => void;
}): JSX.Element {
  const creation = useSessionCreation(onSession);
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);

  async function recreate() {
    setClosing(true);
    setCloseError(null);
    try {
      await postJson<Session>(`/api/sessions/${session.id}/close`);
    } catch (e) {
      setCloseError(errorMessage(e));
      return;
    } finally {
      setClosing(false);
    }
    if (session.kind === 'local') await creation.startLocal(session.repo, session.baseRef ?? '');
    else await creation.start(session.repo, session.prNumber);
  }

  const started = creation.session !== null || creation.busy || creation.error !== null;
  return (
    <main>
      <h1>{sessionTitle(session)}</h1>
      {!started && (
        <div role="alert" className="error-state">
          The workspace for this session is missing or broken:{' '}
          <span className="mono">{session.worktreePath}</span>
          {closeError !== null && <pre>{closeError}</pre>}
          <p>
            <button onClick={() => void recreate()} disabled={closing}>
              {closing && <Spinner />}
              Recreate workspace
            </button>
          </p>
        </div>
      )}
      <CreationProgress creation={creation} />
    </main>
  );
}

// "#7 Add feature", or just the title for a local session.
export const sessionTitle = (s: Session): string =>
  s.kind === 'local' ? s.title : `#${s.prNumber} ${s.title}`;
