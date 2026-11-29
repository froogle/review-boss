import { type JSX, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { postJson } from './api';
import { useSessionWords } from './sessionWords';
import { Spinner } from './Spinner';

// Spec §7 Caching: re-runs the Cartographer with a fresh base architecture map instead of the
// cached one. Progress of the run itself shows in the diagram area and the sidebar card.
export function RegenerateMapButton({
  sessionId,
  disabled,
}: {
  sessionId: number;
  disabled?: boolean;
}): JSX.Element {
  const [pending, setPending] = useState(false);
  const words = useSessionWords();
  const [error, setError] = useState<string | null>(null);

  const regenerate = async () => {
    setPending(true);
    setError(null);
    try {
      await postJson(`/api/sessions/${sessionId}/agents/cartographer/run`, {
        regenerateBaseMap: true,
      });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="regenerate-map">
      <button
        type="button"
        className="btn-subtle"
        disabled={disabled === true || pending}
        onClick={() => void regenerate()}
        title={`Rebuild the cached architecture map of the base commit, then map ${words.change} on top of it`}
      >
        {pending && <Spinner />} Regenerate map
      </button>
      {error !== null && error !== '' && <p role="alert">Could not regenerate the map: {error}</p>}
    </div>
  );
}
