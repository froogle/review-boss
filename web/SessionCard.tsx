import { type JSX, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { getJson, postJson, type Session } from './api';
import { sessionTitle } from './SessionCreation';
import { Spinner } from './Spinner';

// GET /api/sessions/:id/close-check (server/app.ts): what closing would lose.
interface CloseCheck {
  unsentDrafts: number;
  runningAgents: string[];
}

// One card in the home screen's Open sessions list (#39): opens the session, and its ✕ closes it
// after an inline confirm that warns about unsent drafts and running agents.
export function SessionCard({
  session,
  onOpen,
  onClosed,
}: {
  session: Session;
  onOpen: () => void;
  onClosed: () => void;
}): JSX.Element {
  type CloseState =
    | { step: 'idle' }
    | { step: 'checking' }
    | { step: 'confirm'; check: CloseCheck }
    | { step: 'closing'; check: CloseCheck }
    | { step: 'error'; check: CloseCheck | null; error: string };
  const [state, setState] = useState<CloseState>({ step: 'idle' });
  const name = sessionTitle(session);

  async function check() {
    setState({ step: 'checking' });
    try {
      setState({
        step: 'confirm',
        check: await getJson<CloseCheck>(`/api/sessions/${session.id}/close-check`),
      });
    } catch (e) {
      setState({ step: 'error', check: null, error: errorMessage(e) });
    }
  }

  async function close(found: CloseCheck) {
    setState({ step: 'closing', check: found });
    try {
      await postJson<Session>(`/api/sessions/${session.id}/close`);
      onClosed();
    } catch (e) {
      setState({ step: 'error', check: found, error: errorMessage(e) });
    }
  }

  const keep = () => setState({ step: 'idle' });
  const checkData = 'check' in state ? state.check : null;
  return (
    <li className="session-card">
      <button onClick={onOpen}>
        <span className="badge">
          {session.kind === 'local' ? 'Local' : `PR #${session.prNumber}`}
        </span>{' '}
        <strong>{session.title}</strong> <small className="mono">{session.repo}</small>
      </button>
      <button
        className="session-card-close"
        aria-label={`Close session ${name}`}
        title={`Close session ${name}`}
        onClick={() => void check()}
        disabled={state.step !== 'idle'}
      >
        {state.step === 'checking' ? <Spinner /> : '✕'}
      </button>
      {state.step === 'checking' && (
        <p className="session-card-confirm" role="status">
          <Spinner /> Checking for drafts and running agents
        </p>
      )}
      {checkData && (
        <div
          className="session-card-confirm"
          role="group"
          aria-label={`Close ${name}?`}
          onKeyDown={(e) => e.key === 'Escape' && state.step !== 'closing' && keep()}
        >
          <p>
            Its worktree <span className="mono">{session.worktreePath}</span> will be removed.
          </p>
          <Warnings session={session} check={checkData} />
          {state.step === 'error' && (
            <div role="alert" className="error-state">
              Could not close the session
              <pre>{state.error}</pre>
            </div>
          )}
          <div className="session-card-actions">
            <button
              className="danger"
              autoFocus
              onClick={() => void close(checkData)}
              disabled={state.step === 'closing'}
            >
              {state.step === 'closing' && <Spinner />}
              {state.step === 'error' ? 'Try again' : 'Close session'}
            </button>
            <button onClick={keep} disabled={state.step === 'closing'}>
              Keep
            </button>
            {state.step === 'closing' && <span className="muted">Removing worktree</span>}
          </div>
        </div>
      )}
      {state.step === 'error' && !checkData && (
        <div className="session-card-confirm">
          <div role="alert" className="error-state">
            Could not check this session before closing
            <pre>{state.error}</pre>
          </div>
          <div className="session-card-actions">
            <button onClick={() => void check()}>Retry</button>
            <button onClick={keep}>Keep</button>
          </div>
        </div>
      )}
    </li>
  );
}

function Warnings({ session, check }: { session: Session; check: CloseCheck }) {
  const n = check.unsentDrafts;
  const drafts = n === 1 ? '1 accepted draft' : `${n} accepted drafts`;
  const have = n === 1 ? 'has' : 'have';
  return (
    <>
      {n > 0 && (
        <p className="session-card-warning">
          {session.kind === 'local'
            ? `${drafts} will be lost: export the review first if you still need it.`
            : `${drafts} ${have} not been posted and will be lost.`}
        </p>
      )}
      {check.runningAgents.length > 0 && (
        <p className="session-card-warning">
          Running agents will be cancelled: {check.runningAgents.join(', ')}.
        </p>
      )}
    </>
  );
}
