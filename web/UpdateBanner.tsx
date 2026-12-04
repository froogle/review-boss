import { type JSX, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { getJson, postJson, type UpdateResult, type UpdateStatus } from './api';

// How often the banner asks the server again (the server itself asks GitHub at most daily).
export const UPDATE_POLL_MS = 10 * 60_000;

// Says when a newer release is available, on every screen (mounted once in App), and how the
// last update went (from the same status) until dismissed. Notify-only: the update itself is
// `scripts/update.sh`. Any failure to ask just leaves it hidden. With the Check for updates
// setting off it shows nothing and asks nothing.
export function UpdateBanner({
  checkForUpdates = true,
}: {
  checkForUpdates?: boolean;
}): JSX.Element | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [skipError, setSkipError] = useState<string | null>(null);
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

  if (!checkForUpdates || status === null) return null;
  const { latest, lastResult } = status;
  // The answer is the new status (available: false), so the banner goes without asking again.
  const skip = (version: string) => {
    setSkipError(null);
    postJson<UpdateStatus>('/api/update/skip', { version }).then(setStatus, (e: unknown) =>
      setSkipError(`Could not skip: ${errorMessage(e)}`),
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
          · Update with <code>scripts/update.sh</code>{' '}
          <button type="button" className="btn-subtle" onClick={() => skip(latest.version)}>
            Skip this version
          </button>
          {skipError !== null && <p role="alert">{skipError}</p>}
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
