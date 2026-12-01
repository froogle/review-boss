import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { type AgentStep, type ChatTurn, del, getJson, streamReply } from './api';

// The session's node chats (#42–#45): each node's thread and the question being asked about it.
// The session owns them, not the Chat tab, so a question keeps running while the user reads a
// file or chats about another node; only Stop, Clear or leaving the session ends it.

export type Turn = Pick<ChatTurn, 'role' | 'text' | 'headSha'>;

export type Asking =
  | { kind: 'loading'; question: string; step: 'starting' | AgentStep; startedAt: number }
  | { kind: 'error'; question: string; message: string };

export type NodeThread = {
  turns: Turn[];
  head: string; // the session head new turns run against
  loading: boolean; // the stored thread is on its way: nothing can be sent yet
  loadError: string | null;
  asking: Asking | null;
};

export type ChatTurns = {
  thread: (nodeId: string) => NodeThread;
  open: (nodeId: string) => void; // (re)loads the stored thread, unless a question runs on it
  send: (nodeId: string, question: string) => void;
  stop: (nodeId: string) => void;
  clear: (nodeId: string) => Promise<void>; // rejects when the server keeps the thread
};

const NOT_LOADED: NodeThread = {
  turns: [],
  head: '',
  loading: true,
  loadError: null,
  asking: null,
};

export function useChatTurns(
  sessionId: number,
  onThreadChange: (nodeId: string, has: boolean) => void, // an answer was stored, or Clear
): ChatTurns {
  const [threads, setThreads] = useState<ReadonlyMap<string, NodeThread>>(() => new Map());
  const running = useRef(new Map<string, AbortController>());
  const loads = useRef(new Map<string, number>()); // a load that is no longer the latest is dropped

  const update = useCallback((nodeId: string, change: (t: NodeThread) => NodeThread) => {
    setThreads((old) => new Map(old).set(nodeId, change(old.get(nodeId) ?? NOT_LOADED)));
  }, []);

  // Leaving the session ends its questions.
  useEffect(() => {
    const questions = running.current;
    return () => {
      for (const abort of questions.values()) abort.abort();
      questions.clear();
    };
  }, []);

  const open = useCallback(
    (nodeId: string) => {
      // A running question's thread stays as it was when the question started; its answer adds
      // to it.
      if (running.current.has(nodeId)) return;
      const load = (loads.current.get(nodeId) ?? 0) + 1;
      loads.current.set(nodeId, load);
      update(nodeId, (t) => ({ ...t, turns: [], loading: true, loadError: null }));
      const latest = () => loads.current.get(nodeId) === load;
      getJson<{ turns: ChatTurn[]; headSha: string }>(threadUrl(sessionId, nodeId)).then(
        (stored) => {
          if (latest())
            update(nodeId, (t) => ({
              ...t,
              turns: stored.turns,
              head: stored.headSha,
              loading: false,
            }));
        },
        (e: unknown) => {
          if (latest())
            update(nodeId, (t) => ({ ...t, loading: false, loadError: errorMessage(e) }));
        },
      );
    },
    [sessionId, update],
  );

  const send = useCallback(
    (nodeId: string, question: string) => {
      const abort = new AbortController();
      running.current.set(nodeId, abort);
      update(nodeId, (t) => ({
        ...t,
        asking: { kind: 'loading', question, step: 'starting', startedAt: Date.now() },
      }));
      streamReply<{ answer: string }>(
        `/api/sessions/${sessionId}/diagram/chat`,
        { nodeId, message: question },
        'answer',
        {
          signal: abort.signal,
          onStep: (step) =>
            update(nodeId, (t) =>
              t.asking?.kind === 'loading' ? { ...t, asking: { ...t.asking, step } } : t,
            ),
        },
      ).then(
        ({ answer }) => {
          running.current.delete(nodeId);
          update(nodeId, (t) => ({
            ...t,
            turns: [
              ...t.turns,
              { role: 'user', text: question, headSha: t.head },
              { role: 'assistant', text: answer, headSha: t.head },
            ],
            asking: null,
          }));
          onThreadChange(nodeId, true);
        },
        (e: unknown) => {
          if (abort.signal.aborted) return;
          running.current.delete(nodeId);
          update(nodeId, (t) => ({
            ...t,
            asking: { kind: 'error', question, message: errorMessage(e) },
          }));
        },
      );
    },
    [sessionId, update, onThreadChange],
  );

  const stop = useCallback(
    (nodeId: string) => {
      running.current.get(nodeId)?.abort();
      running.current.delete(nodeId);
      update(nodeId, (t) => ({ ...t, asking: null }));
    },
    [update],
  );

  const clear = useCallback(
    (nodeId: string) =>
      del(threadUrl(sessionId, nodeId)).then(() => {
        update(nodeId, (t) => ({ ...t, turns: [], asking: null })); // a failed question goes too
        onThreadChange(nodeId, false);
      }),
    [sessionId, update, onThreadChange],
  );

  const thread = useCallback((nodeId: string) => threads.get(nodeId) ?? NOT_LOADED, [threads]);
  return useMemo(() => ({ thread, open, send, stop, clear }), [thread, open, send, stop, clear]);
}

const threadUrl = (sessionId: number, nodeId: string) =>
  `/api/sessions/${sessionId}/diagram/chat/${encodeURIComponent(nodeId)}`;
