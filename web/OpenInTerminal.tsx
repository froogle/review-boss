import { type ReactNode, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { ApiError, getJson, postJson } from './api';
import { Spinner } from './Spinner';

// "Open in terminal" for an agent running in an hc terminal (spec §6.8). Renders nothing unless
// the server runs agents in hc (GET /api/runner). The server opens `hc attach <name>` in the
// default terminal emulator; the command is shown too, to run by hand if no window appears.
export function OpenInTerminal({
  sessionId,
  agentKey,
}: {
  sessionId: number;
  agentKey: string;
}): ReactNode {
  const [enabled, setEnabled] = useState(false);
  const [pending, setPending] = useState(false);
  const [command, setCommand] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getJson<{ terminals: boolean }>('/api/runner')
      .then((r) => setEnabled(r.terminals))
      .catch(() => {
        // Without the runner's answer the button stays hidden.
      });
  }, []);
  if (!enabled) return null;

  async function open() {
    setPending(true);
    setError(null);
    try {
      const data = await postJson<{ command: string }>(
        `/api/sessions/${sessionId}/agents/${agentKey}/terminal`,
      );
      setCommand(data.command);
    } catch (e) {
      // A terminal that failed to open still says how to attach by hand.
      if (e instanceof ApiError && typeof e.data['command'] === 'string') {
        setCommand(e.data['command']);
      }
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <span className="card-sub" onClick={(e) => e.stopPropagation()}>
      <button className="btn-subtle" disabled={pending} onClick={() => void open()}>
        {pending && <Spinner />}
        Open in terminal
      </button>
      {error === null ? (
        command !== null && (
          <span>
            {' '}
            Opened. Or run <code>{command}</code>
          </span>
        )
      ) : (
        <span role="alert">
          {error}
          {command !== null && (
            <>
              {' '}
              Run it yourself: <code>{command}</code>
            </>
          )}
        </span>
      )}
    </span>
  );
}
