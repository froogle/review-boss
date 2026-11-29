import { useEffect, useState } from 'react';

// Whole seconds since `since` (ISO string or epoch ms), ticking every second; null without a start.
export function useElapsed(since: string | number | null | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null || since === undefined) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [since]);
  if (since === null || since === undefined) return null;
  const start = typeof since === 'number' ? since : Date.parse(since);
  return Math.max(0, Math.floor((now - start) / 1000));
}

// m:ss
export const minSec = (s: number): string =>
  `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
