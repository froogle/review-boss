import { type JSX, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { getJson, postJson, type UpdateStatus } from './api';

// How often the banner asks the server again (the server itself asks GitHub at most daily).
export const UPDATE_POLL_MS = 10 * 60_000;

// Says when a newer release is available, on every screen (mounted once in App). Notify-only:
// the update itself is `scripts/update.sh`. Any failure to ask just leaves it hidden. With the
// Check for updates setting off it shows nothing and asks nothing.
export function UpdateBanner({
  checkForUpdates = true,
}: {
  checkForUpdates?: boolean;
}): JSX.Element | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [skipError, setSkipError] = useState<string | null>(null);

  useEffect(() => {
    if (!checkForUpdates) return undefined;
    const load = () => {
      getJson<UpdateStatus>('/api/update').then(setStatus, () => setStatus(null));
    };
    load();
    const timer = setInterval(load, UPDATE_POLL_MS);
    return () => clearInterval(timer);
  }, [checkForUpdates]);

  if (!checkForUpdates || !status?.available || status.latest === null) return null;
  const { latest } = status;
  // The answer is the new status (available: false), so the banner goes without asking again.
  const skip = () => {
    setSkipError(null);
    postJson<UpdateStatus>('/api/update/skip', { version: latest.version }).then(
      setStatus,
      (e: unknown) => setSkipError(`Could not skip: ${errorMessage(e)}`),
    );
  };
  return (
    <div role="status" aria-label="Update available" className="update-banner">
      review-boss v{latest.version} is available (you have v{status.current}).{' '}
      <a href={latest.url} target="_blank" rel="noopener noreferrer">
        Release notes
      </a>{' '}
      · Update with <code>scripts/update.sh</code>{' '}
      <button type="button" className="btn-subtle" onClick={skip}>
        Skip this version
      </button>
      {skipError !== null && <p role="alert">{skipError}</p>}
    </div>
  );
}
