import { describe, expect, it } from 'vitest';

import { createRunner, type Run } from './runLifecycle';
import {
  type AgentEvent,
  type AgentHandle,
  type AgentRunner,
  type AgentSpec,
  EventQueue,
} from './runner';
import { AgentRunError, runOnce } from './runOnce';

const spec: AgentSpec = {
  key: 'explain',
  model: 'haiku',
  systemPrompt: '',
  outputSchema: {},
  readOutput: (output) => ({ output }),
};
const input = { cwd: '/w', prompt: 'p' };
const usage = {
  inputTokens: 1,
  freshInputTokens: 1,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 1,
  numTurns: 1,
  costUsd: 0,
};

// A runner whose one run is driven by the test through `run`, as a backend drives it.
function scriptedRunner() {
  let run: Run | undefined;
  const inner = createRunner((_spec, _input, r) => {
    run = r;
  });
  const cancelled: AgentHandle[] = [];
  const runner: AgentRunner = {
    start: (s, i) => inner.start(s, i),
    cancel(handle) {
      cancelled.push(handle);
      inner.cancel(handle);
    },
  };
  const started = () => {
    if (!run) throw new Error('runOnce did not start the run');
    return run;
  };
  return { runner, started, cancelled };
}

describe('runOnce', () => {
  it('resolves to the output and reports queued/working along the way', async () => {
    const { runner, started } = scriptedRunner();
    const seen: string[] = [];
    const done = runOnce(runner, spec, input, {
      signal: new AbortController().signal,
      onStatus: (s) => {
        seen.push(s);
      },
    });
    const run = started();
    run.push({ type: 'status', status: 'queued' });
    run.push({ type: 'status', status: 'working' });
    run.succeed({ explanation: 'x' }, usage, 'haiku'); // the result, then status done
    expect(await done).toEqual({ explanation: 'x' });
    expect(seen).toEqual(['queued', 'working']);
  });

  it("rejects with the runner's error", async () => {
    const { runner, started } = scriptedRunner();
    const done = runOnce(runner, spec, input, { signal: new AbortController().signal });
    started().fail('Timed out after 5 min');
    await expect(done).rejects.toEqual(new AgentRunError('Timed out after 5 min'));
  });

  it('rejects when the run ends without a result', async () => {
    // A runner whose run ends done without a result (the lifecycle never does that).
    const queue = new EventQueue<AgentEvent<never>>();
    const runner: AgentRunner = { start: () => ({ events: queue }), cancel: () => {} };
    const done = runOnce(runner, spec, input, { signal: new AbortController().signal });
    queue.push({ type: 'status', status: 'done' });
    queue.end();
    await expect(done).rejects.toEqual(new AgentRunError('The agent finished without a result'));
  });

  it('cancels the run when the signal aborts', async () => {
    const { runner, started, cancelled } = scriptedRunner();
    const abort = new AbortController();
    const done = runOnce(runner, spec, input, { signal: abort.signal });
    started().push({ type: 'status', status: 'working' });
    abort.abort();
    await expect(done).rejects.toEqual(new AgentRunError('Cancelled'));
    expect(cancelled).toHaveLength(1);
  });

  it('starts nothing when the signal has already aborted', async () => {
    let starts = 0;
    const runner: AgentRunner = {
      start: () => (starts++, { events: new EventQueue() }),
      cancel: () => {},
    };
    const abort = new AbortController();
    abort.abort();
    await expect(runOnce(runner, spec, input, { signal: abort.signal })).rejects.toEqual(
      new AgentRunError('Cancelled'),
    );
    expect(starts).toBe(0);
  });
});
