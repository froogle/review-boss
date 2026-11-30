import type { JSX } from 'react';

import type { AgentStep } from './api';
import { Spinner } from './Spinner';
import { minSec, useElapsed } from './useElapsed';

// Progress of a request an agent answers (Explain, node chat): the step and the time so far.

const STEPS = {
  starting: 'Sending',
  waiting: 'Starting the agent',
  queued: 'Waiting for a free agent slot (5 agents are running)',
  working: 'Claude is reading the code',
};

export function AgentProgress({
  step,
  startedAt,
}: {
  step: 'starting' | AgentStep;
  startedAt: number;
}): JSX.Element {
  const s = useElapsed(startedAt) ?? 0; // never null: there is a start
  return (
    <p role="status" className="agent-progress">
      <Spinner /> {STEPS[step]}… <span className="faint">{minSec(s)}</span>
    </p>
  );
}
