import { type ReactNode, useEffect, useState } from 'react';

import { type DiffSize, getJson } from './api';
import { useSessionWords } from './sessionWords';

// Spec §4 / §6.5: over the threshold, reviewers only get the file list and stats.
export function LargePrBadge({ sessionId }: { sessionId: number }): ReactNode {
  const [size, setSize] = useState<DiffSize | null>(null);
  const words = useSessionWords();

  useEffect(() => {
    // The badge is only a hint: without the size it stays hidden.
    getJson<DiffSize>(`/api/sessions/${sessionId}/size`).then(setSize, () => setSize(null));
  }, [sessionId]);

  if (!size?.large) return null;
  return (
    <span
      className="badge status-working"
      title={`${size.changedLines} changed lines (threshold ${size.threshold}, excluding ${size.excluded.length} lockfile/generated/vendored files). Reviewers get the file list and stats instead of the full diff.`}
    >
      {words.large} — review quality may degrade
    </span>
  );
}
