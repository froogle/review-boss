import { useCallback, useReducer } from 'react';

// How existing GitHub review threads show in the code (#40): every thread expanded, every
// thread as a one-line bar, or none. Per-thread expand/collapse and Hide apply on top until the
// mode is chosen again.
export type ThreadMode = 'all' | 'collapsed' | 'hidden';
export const THREAD_MODES: ThreadMode[] = ['all', 'collapsed', 'hidden'];

export interface ThreadDisplayState {
  mode: ThreadMode;
  toggled: ReadonlySet<string>; // threads opened (or, in "all", closed) against the mode
  hidden: ReadonlySet<string>;
}

export type ThreadDisplayAction =
  | { type: 'mode'; mode: ThreadMode }
  | { type: 'toggle'; id: string }
  | { type: 'hide'; id: string };

export function initialThreadDisplay(mode: ThreadMode): ThreadDisplayState {
  return { mode, toggled: new Set(), hidden: new Set() };
}

export function threadDisplayReducer(
  s: ThreadDisplayState,
  a: ThreadDisplayAction,
): ThreadDisplayState {
  if (a.type === 'mode') return initialThreadDisplay(a.mode);
  if (a.type === 'hide') return { ...s, hidden: new Set(s.hidden).add(a.id) };
  const toggled = new Set(s.toggled);
  if (!toggled.delete(a.id)) toggled.add(a.id);
  return { ...s, toggled };
}

export function isExpanded(s: ThreadDisplayState, id: string): boolean {
  return (s.mode === 'all') !== s.toggled.has(id);
}

export function visibleThreads<T extends { id: string }>(
  s: Pick<ThreadDisplayState, 'mode' | 'hidden'>,
  threads: T[],
): T[] {
  return s.mode === 'hidden' ? [] : threads.filter((t) => !s.hidden.has(t.id));
}

const KEY = 'review-boss.githubComments';

function storedMode(): ThreadMode {
  try {
    const v = localStorage.getItem(KEY);
    return THREAD_MODES.find((m) => m === v) ?? 'collapsed';
  } catch {
    return 'collapsed';
  }
}

export interface ThreadDisplay {
  state: ThreadDisplayState;
  mode: ThreadMode;
  setMode: (mode: ThreadMode) => void; // remembered across sessions
  toggle: (id: string) => void;
  hide: (id: string) => void;
}

export function useThreadDisplay(): ThreadDisplay {
  const [state, dispatch] = useReducer(threadDisplayReducer, undefined, () =>
    initialThreadDisplay(storedMode()),
  );
  const setMode = useCallback((mode: ThreadMode) => {
    try {
      localStorage.setItem(KEY, mode);
    } catch {
      // not remembered, still applied
    }
    dispatch({ type: 'mode', mode });
  }, []);
  const toggle = useCallback((id: string) => dispatch({ type: 'toggle', id }), []);
  const hide = useCallback((id: string) => dispatch({ type: 'hide', id }), []);
  return { state, mode: state.mode, setMode, toggle, hide };
}
