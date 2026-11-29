import { useCallback, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { del, type DiagramLayout, putJson } from './api';

export interface UserLayout {
  layout: DiagramLayout;
  setLayout: (layout: DiagramLayout) => void;
  save: (next: DiagramLayout) => void; // a drop
  reset: () => Promise<void>;
  resets: number; // how many times it was reset (re-frames the view)
  resetting: boolean;
  moved: boolean; // the user moved a card
  error: string | null;
  dismiss: () => void;
}

const EMPTY_LAYOUT: DiagramLayout = { positions: {}, layers: {}, groups: {} };

// The user's layout (#23): applied at once on a drop and saved in the background; Reset layout
// clears it on the server first (spinner on the button), then re-frames the view.
export function useUserLayout(sessionId: number): UserLayout {
  const [layout, setLayout] = useState<DiagramLayout>(EMPTY_LAYOUT);
  const [resets, setResets] = useState(0);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = `/api/sessions/${sessionId}/diagram/layout`;

  const save = useCallback(
    (next: DiagramLayout) => {
      setLayout(next);
      setError(null);
      putJson(url, next).catch((e: unknown) => {
        setError(`Could not save the layout: ${errorMessage(e)}`);
      });
    },
    [url],
  );
  const reset = useCallback(async () => {
    setResetting(true);
    setError(null);
    try {
      await del(url);
      setLayout(EMPTY_LAYOUT);
      setResets((n) => n + 1);
    } catch (e) {
      setError(`Could not reset the layout: ${errorMessage(e)}`);
    } finally {
      setResetting(false);
    }
  }, [url]);

  const moved = Object.keys(layout.positions).length > 0;
  return {
    layout,
    setLayout,
    save,
    reset,
    resets,
    resetting,
    moved,
    error,
    dismiss: () => setError(null),
  };
}
