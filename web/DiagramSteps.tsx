import type { JSX } from 'react';

import { Spinner } from './Spinner';
import { minSec, useElapsed } from './useElapsed';

const STEPS = [
  'Start the Cartographer',
  'Mapping the change and its neighbours',
  'Load the diagram',
  'Lay out the diagram',
];

// Step progress for the main area; elapsed time on the long step (the agent run).
// `baseMap`: the agent step is building the repo's base map first (none cached for this base).
export function DiagramSteps({
  active,
  failed,
  startedAt,
  baseMap,
}: {
  active: number;
  failed?: boolean;
  startedAt?: string;
  baseMap?: boolean;
}): JSX.Element {
  const secs = useElapsed(startedAt);
  const elapsed = secs === null ? null : minSec(secs);
  const steps = baseMap
    ? STEPS.with(
        1,
        'Building the base architecture map (cached for later PRs), then mapping the change',
      )
    : STEPS;
  return (
    <ol className="steps diagram-message" role={failed ? undefined : 'status'}>
      {steps.map((label, i) => {
        let state = failed === true ? 'failed' : 'active';
        if (i < active) state = 'done';
        else if (i > active) state = 'pending';
        return (
          <li key={label} className={`step-${state}`}>
            {state === 'active' && <Spinner />}
            {label}
            {state === 'active' && i === 1 && elapsed !== null && (
              <span className="faint">{elapsed}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
