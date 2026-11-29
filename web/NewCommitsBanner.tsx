import { type ReactNode, useEffect, useState } from 'react';

import { getJson } from './api';
import { Spinner } from './Spinner';

// Spec §11: when the user returns to the tab, check whether the PR head moved.
// Never changes the session itself; the user can choose to rebase (onRebase).
export function NewCommitsBanner({
  sessionId,
  onRebase,
  rebasing = false,
}: {
  sessionId: number;
  onRebase?: () => void;
  rebasing?: boolean;
}): ReactNode {
  const [newHead, setNewHead] = useState<string | null>(null);

  useEffect(() => {
    function check() {
      if (document.visibilityState === 'hidden') return;
      getJson<{ headSha: string; changed: boolean }>(`/api/sessions/${sessionId}/remote-head`).then(
        (head) => setNewHead(head.changed ? head.headSha : null),
        () => {
          // A failed check leaves the banner as it is; the next focus checks again.
        },
      );
    }
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [sessionId]);

  if (newHead === null) return null;
  return (
    <p role="status">
      PR has new commits (now at {newHead.slice(0, 7)}).{' '}
      {onRebase && (
        <button onClick={onRebase} disabled={rebasing}>
          {rebasing && <Spinner />}
          Rebase session
        </button>
      )}
    </p>
  );
}
