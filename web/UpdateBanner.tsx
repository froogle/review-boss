import { type JSX, useEffect, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { ApiError, getJson, postJson, type UpdateResult, type UpdateStatus } from './api';

// How often the banner asks the server again (the server itself asks GitHub at most daily).
export const UPDATE_POLL_MS = 10 * 60_000;
// While updating: how often the overlay asks whether the server is back, and when it gives up
// waiting and points at the log.
export const UPDATE_RESTART_POLL_MS = 2000;
export const UPDATE_RESTART_TIMEOUT_MS = 10 * 60_000;

const reloadPage = () => window.location.reload();

// Says when a newer release is available, on every screen (mounted once in App), and how the
// last update went (from the same status) until dismissed. An eligible install gets Update &
// restart (the launcher applies it, ADR 0006); otherwise the update is `scripts/update.sh`. Any
// failure to ask just leaves it hidden. With the Check for updates setting off it shows nothing
// and asks nothing.
export function UpdateBanner({
  checkForUpdates = true,
  reload = reloadPage,
}: {
  checkForUpdates?: boolean;
  reload?: () => void; // tests pass a stub: jsdom's location.reload can't be replaced
}): JSX.Element | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  // Set by a 202: from then on the overlay owns the page until the server is back.
  const [updating, setUpdating] = useState<{ version: string; from: string; log: string } | null>(
    null,
  );
  // Client-side only: the server reports the result until it restarts, so a reload shows it again.
  const [resultDismissed, setResultDismissed] = useState(false);

  useEffect(() => {
    if (!checkForUpdates) return undefined;
    const load = () => {
      getJson<UpdateStatus>('/api/update').then(setStatus, () => setStatus(null));
    };
    load();
    const timer = setInterval(load, UPDATE_POLL_MS);
    return () => clearInterval(timer);
  }, [checkForUpdates]);

  if (updating !== null) return <UpdatingOverlay {...updating} reload={reload} />;
  if (!checkForUpdates || status === null) return null;
  const { latest, lastResult } = status;
  // The answer is the new status (available: false), so the banner goes without asking again.
  const skip = (version: string) => {
    setError(null);
    postJson<UpdateStatus>('/api/update/skip', { version }).then(setStatus, (e: unknown) =>
      setError(`Could not skip: ${errorMessage(e)}`),
    );
  };
  // 202: the server restarts into the update. 409: why not (the status has changed, so ask again).
  const update = (version: string) => {
    setError(null);
    setPosting(true);
    postJson<{ version: string; log: string }>('/api/update/apply', { version }).then(
      ({ log }) => setUpdating({ version, from: status.current, log }),
      (e: unknown) => {
        setPosting(false);
        const reason = e instanceof ApiError && e.status === 409 ? e.data['reason'] : undefined;
        if (typeof reason === 'string') {
          setError(reason);
          getJson<UpdateStatus>('/api/update').then(setStatus, () => setStatus(null));
        } else setError(`Could not update: ${errorMessage(e)}`);
      },
    );
  };
  return (
    <>
      {lastResult !== null && !resultDismissed && (
        <ResultNotice result={lastResult} onDismiss={() => setResultDismissed(true)} />
      )}
      {status.available && latest !== null && (
        <div role="status" aria-label="Update available" className="update-banner">
          review-boss v{latest.version} is available (you have v{status.current}).{' '}
          <a href={latest.url} target="_blank" rel="noopener noreferrer">
            Release notes
          </a>{' '}
          {status.canApply ? (
            <span title={status.agentsRunning ? 'Wait for the agents to finish' : undefined}>
              <button
                type="button"
                className="btn-primary"
                disabled={status.agentsRunning || posting}
                onClick={() => update(latest.version)}
              >
                Update &amp; restart
              </button>
            </span>
          ) : (
            <>
              {status.reason !== null && `Can't update from here: ${status.reason}. `}· Update with{' '}
              <code>scripts/update.sh</code>
            </>
          )}{' '}
          <button type="button" className="btn-subtle" onClick={() => skip(latest.version)}>
            Skip this version
          </button>
          {error !== null && <p role="alert">{error}</p>}
        </div>
      )}
    </>
  );
}

// "Updated to vX", or "Update to vX failed, see <log>" (no version when the launcher had none).
function ResultNotice({
  result,
  onDismiss,
}: {
  result: UpdateResult;
  onDismiss: () => void;
}): JSX.Element {
  const dismiss = (
    <button type="button" className="btn-subtle" onClick={onDismiss}>
      Dismiss
    </button>
  );
  if (result.status === 'succeeded')
    return (
      <div role="status" aria-label="Update result" className="update-banner">
        Updated to v{result.version}. {dismiss}
      </div>
    );
  return (
    <div role="alert" aria-label="Update result" className="update-banner">
      {result.version === '' ? 'Update failed' : `Update to v${result.version} failed`}, see{' '}
      <code>{result.log}</code> {dismiss}
    </div>
  );
}

// A native modal <dialog> over the whole page while the launcher applies the update (the page's
// shortcuts stand down while one is open; Escape is refused, and if a browser closes it anyway,
// on a second Escape, it opens again). It reloads, once, when the server is back: when it reports
// a new version (only the new process can), or when it answers a poll sent after it was seen down
// (a failed update, rolled back: the reload shows the result). The old server keeps answering
// while it stops, so an answer alone, a slow answer to an earlier poll, or a last result proves
// nothing.
function UpdatingOverlay({
  version,
  from,
  log,
  reload,
}: {
  version: string;
  from: string;
  log: string;
  reload: () => void;
}): JSX.Element {
  const [late, setLate] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);

  useEffect(() => {
    let seenDown = false; // only polls after the 202 set it
    let reloaded = false;
    const timer = setInterval(() => {
      const downBefore = seenDown; // as known when this poll was sent
      getJson<UpdateStatus>('/api/update').then(
        (s) => {
          if (reloaded || (!downBefore && s.current === from)) return;
          reloaded = true;
          clearInterval(timer);
          reload();
        },
        () => {
          seenDown = true; // refused, 503 while closing, or a bad gateway: down
        },
      );
    }, UPDATE_RESTART_POLL_MS);
    const lateTimer = setTimeout(() => setLate(true), UPDATE_RESTART_TIMEOUT_MS);
    return () => {
      clearInterval(timer);
      clearTimeout(lateTimer);
    };
  }, [from, reload]);

  return (
    <dialog
      ref={ref}
      className="panel update-overlay"
      aria-label="Updating"
      onCancel={(e) => e.preventDefault()}
      onClose={() => ref.current?.showModal()}
    >
      <div>
        {late ? (
          <>
            <p>
              The update is taking longer than expected. See <code>{log}</code>.
            </p>
            <button type="button" className="btn-primary" onClick={reload}>
              Reload
            </button>
          </>
        ) : (
          <p>Updating review-boss to v{version}… This page reloads when it's back.</p>
        )}
      </div>
    </dialog>
  );
}
