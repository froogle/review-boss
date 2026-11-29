import {
  createContext,
  type JSX,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';

import { type AgentRun, parseApiJson, type SessionEvent, type StoredEntry } from './api';

// The session's SSE stream (/api/sessions/:id/events): `runs` snapshot, then `run` and
// `transcript` events. SessionView opens it once and shares it through context; a component
// rendered on its own (tests) opens its own.
export interface SessionEvents {
  runs: AgentRun[] | null; // latest run per agent; null until the snapshot arrives
  live: Record<number, StoredEntry[]>; // live transcript entries per run id
  onRun: (fn: (run: AgentRun) => void) => () => void; // every `run` event (not the snapshot)
}

const Shared = createContext<SessionEvents | null>(null);

export function SessionEventsProvider({
  sessionId,
  children,
}: {
  sessionId: number;
  children: ReactNode;
}): JSX.Element {
  return <Shared.Provider value={useStream(sessionId)}>{children}</Shared.Provider>;
}

export function useSessionEvents(sessionId: number): SessionEvents {
  const shared = useContext(Shared);
  const own = useStream(shared ? null : sessionId);
  return shared ?? own;
}

function useStream(sessionId: number | null): SessionEvents {
  const [runs, setRuns] = useState<AgentRun[] | null>(null);
  const [live, setLive] = useState<Record<number, StoredEntry[]>>({});
  const listeners = useRef(new Set<(run: AgentRun) => void>());
  const [onRun] = useState(() => (fn: (run: AgentRun) => void) => {
    listeners.current.add(fn);
    return () => {
      listeners.current.delete(fn);
    };
  });

  useEffect(() => {
    if (sessionId === null) return;
    const es = new EventSource(`/api/sessions/${sessionId}/events`);
    es.addEventListener('runs', (e: MessageEvent<string>) =>
      setRuns(parseApiJson<AgentRun[]>(e.data)),
    );
    es.addEventListener('run', (e: MessageEvent<string>) => {
      const run = parseApiJson<AgentRun>(e.data);
      setRuns((prev) => upsert(prev ?? [], run));
      for (const fn of listeners.current) fn(run);
    });
    es.addEventListener('transcript', (e: MessageEvent<string>) => {
      const { runId, seq, entry } = parseApiJson<
        Extract<SessionEvent, { event: 'transcript' }>['data']
      >(e.data);
      setLive((prev) => ({ ...prev, [runId]: [...(prev[runId] ?? []), { seq, entry }] }));
    });
    return () => es.close();
  }, [sessionId]);

  return { runs, live, onRun };
}

function upsert(runs: AgentRun[], run: AgentRun): AgentRun[] {
  const existing = runs.find((r) => r.agentKey === run.agentKey);
  if (!existing) return [...runs, run];
  if (existing.id > run.id) return runs;
  return runs.map((r) => (r === existing ? run : r));
}
