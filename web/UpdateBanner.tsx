import { type JSX, useEffect, useState } from 'react';

import { getJson, type UpdateStatus } from './api';

// How often the banner asks the server again (the server itself asks GitHub at most daily).
export const UPDATE_POLL_MS = 10 * 60_000;

// Says when a newer release is available, on every screen (mounted once in App). Notify-only:
// the update itself is `scripts/update.sh`. Any failure to ask just leaves it hidden.
export function UpdateBanner(): JSX.Element | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null);

  useEffect(() => {
    const load = () => {
      getJson<UpdateStatus>('/api/update').then(setStatus, () => setStatus(null));
    };
    load();
    const timer = setInterval(load, UPDATE_POLL_MS);
    return () => clearInterval(timer);
  }, []);

  if (!status?.available || status.latest === null) return null;
  return (
    <p role="status" aria-label="Update available" className="update-banner">
      review-boss v{status.latest.version} is available (you have v{status.current}).{' '}
      <a href={status.latest.url} target="_blank" rel="noopener noreferrer">
        Release notes
      </a>{' '}
      · Update with <code>scripts/update.sh</code>
    </p>
  );
}
