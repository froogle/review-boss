import { describe, expect, it } from 'vitest';

import { fakeClaude, loadFixtureSchema, loadTranscript } from '../testing/fakeClaude';
import { createCliRunner } from './cliRunner';
import { limitConcurrency } from './limit';
import type { AgentEvent, AgentHandle, AgentSpec } from './runner';

const sample = loadTranscript('security-sample');
const spec: AgentSpec = {
  key: 'security',
  model: 'haiku',
  systemPrompt: 'x',
  outputSchema: loadFixtureSchema(),
  readOutput: (output) => ({ output }),
};
const input = { cwd: '/work/pr-1', prompt: 'review' };
const tick = () => new Promise((r) => setTimeout(r, 20));

async function collect(h: AgentHandle) {
  const out: AgentEvent[] = [];
  for await (const e of h.events) out.push(e);
  return out;
}

describe('limitConcurrency', () => {
  it('runs at most N agents at once and starts the next when one finishes', async () => {
    const spawn = fakeClaude({ events: sample.slice(0, 1), hang: true });
    const runner = limitConcurrency(createCliRunner({ spawn, userHome: '/home/user' }), 2);

    const first = runner.start(spec, input);
    const second = runner.start(spec, input);
    const third = runner.start(spec, input);
    const thirdEvents = collect(third);
    await tick();
    expect(spawn.calls).toHaveLength(2);

    runner.cancel(first);
    await tick();
    expect(spawn.calls).toHaveLength(3);

    runner.cancel(third);
    expect((await thirdEvents).at(-1)).toEqual({
      type: 'status',
      status: 'error',
      error: 'Cancelled',
    });
    runner.cancel(second);
  });

  it('cancelling a queued agent ends it without ever starting it', async () => {
    const spawn = fakeClaude({ events: sample.slice(0, 1), hang: true });
    const runner = limitConcurrency(createCliRunner({ spawn, userHome: '/home/user' }), 1);
    const running = runner.start(spec, input);
    const queued = runner.start(spec, input);

    runner.cancel(queued);
    // A queued agent says so (the UI shows it is waiting for a slot), then ends without running.
    expect(await collect(queued)).toEqual([
      { type: 'status', status: 'queued' },
      { type: 'status', status: 'error', error: 'Cancelled' },
    ]);

    runner.cancel(running);
    await tick();
    expect(spawn.calls).toHaveLength(1);
  });

  it('passes events through unchanged', async () => {
    const spawn = fakeClaude({ events: sample });
    const runner = limitConcurrency(createCliRunner({ spawn, userHome: '/home/user' }), 1);
    const events = await collect(runner.start(spec, input));
    expect(events.at(-1)).toEqual({ type: 'status', status: 'done' });
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });
});
