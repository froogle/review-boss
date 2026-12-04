import { describe, expect, it, vi } from 'vitest';

import { isObjectOf, isString } from '../json';
import { outputReader } from './agentOutput';
import { createRunner, type Run } from './runLifecycle';
import type { AgentEvent, AgentSpec } from './runner';

const spec: AgentSpec = {
  key: 'security',
  model: 'haiku',
  systemPrompt: '',
  outputSchema: {
    type: 'object',
    required: ['summary'],
    properties: { summary: { type: 'string' } },
  },
  readOutput: (output) => ({ output }),
};
const input = { cwd: '/work', prompt: '' };
const usage = {
  inputTokens: 1,
  freshInputTokens: 1,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 2,
  numTurns: 1,
  costUsd: null,
};

async function collect(events: AsyncIterable<AgentEvent>) {
  const out: AgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

// Starts one run and hands back its Run, as a backend would see it.
function start(s: AgentSpec = spec) {
  let run!: Run;
  const ended: string[] = [];
  const runner = createRunner((_, __, r) => {
    run = r;
    r.onEnd((status) => {
      ended.push(status);
    });
  });
  const handle = runner.start(s, input);
  return { runner, handle, run, ended };
}

describe('run lifecycle', () => {
  it('finishes exactly once: the first end wins and later ones are ignored', async () => {
    const { handle, run, ended } = start();
    run.push({ type: 'status', status: 'working' });
    run.succeed({ summary: 'ok' }, usage, 'm');
    run.fail('too late');
    run.push({ type: 'status', status: 'working' });
    expect(await collect(handle.events)).toEqual([
      { type: 'status', status: 'working' },
      { type: 'result', output: { summary: 'ok' }, usage, model: 'm' },
      { type: 'status', status: 'done' },
    ]);
    expect(run.finished).toBe(true);
    expect(ended).toEqual(['done']);
  });

  it('fails a malformed output with the spec readOutput problem, and gives no result', async () => {
    const { handle, run } = start({ ...spec, readOutput: () => ({ problem: 'no findings' }) });
    run.succeed({ summary: 'ok' }, usage, 'm');
    expect(await collect(handle.events)).toEqual([
      { type: 'status', status: 'error', error: 'Malformed output: no findings' },
    ]);
  });

  it('reads the output with the guard for its type, then the spec check', () => {
    const read = outputReader(isObjectOf<{ summary: string }>({ summary: isString }), (o) =>
      o.summary === 'bad' ? 'a bad summary' : '',
    );
    expect(read({ summary: 'ok' })).toEqual({ output: { summary: 'ok' } });
    expect(read({ summary: 'bad' })).toEqual({ problem: 'a bad summary' });
    expect(read({ summary: 1 })).toEqual({ problem: 'it is not the type its schema describes' });
    expect(outputReader(isString)('x')).toEqual({ output: 'x' });
  });

  it('times out after spec.timeoutMs', async () => {
    vi.useFakeTimers();
    try {
      const { handle, ended } = start({ ...spec, timeoutMs: 120_000 });
      vi.advanceTimersByTime(120_000);
      expect(await collect(handle.events)).toEqual([
        { type: 'status', status: 'error', error: 'Timed out after 2 min' },
      ]);
      expect(ended).toEqual(['error']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the timer once finished', () => {
    vi.useFakeTimers();
    try {
      const { run } = start();
      run.fail('x');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels one run by its handle, and cancelAll cancels the rest; a finished run is no longer cancellable', async () => {
    let n = 0;
    const ended: string[] = [];
    const runner = createRunner((_, __, r) => {
      const i = n++;
      r.onEnd(() => {
        ended.push(`run ${i}`);
      });
    });
    const a = runner.start(spec, input);
    const b = runner.start(spec, input);
    runner.cancel(a);
    runner.cancelAll();
    runner.cancel(a);
    expect(await collect(a.events)).toEqual([
      { type: 'status', status: 'error', error: 'Cancelled' },
    ]);
    expect(await collect(b.events)).toEqual([
      { type: 'status', status: 'error', error: 'Cancelled' },
    ]);
    expect(ended).toEqual(['run 0', 'run 1']);
  });

  it('ends the run if the backend throws while starting, and still throws', () => {
    vi.useFakeTimers();
    try {
      const runner = createRunner(() => {
        throw new Error('no space');
      });
      expect(() => runner.start(spec, input)).toThrow('no space');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('formats every schema error with its path, / for the root', () => {
    const { run } = start();
    expect(run.schemaErrors({ summary: 'ok' })).toBeNull();
    expect(run.schemaErrors({ summary: 1 })).toBe('/summary must be string');
    expect(run.schemaErrors(undefined)).toBe('/ must be object');
    expect(
      start({ ...spec, outputSchema: { type: 'object', required: ['a', 'b'] } }).run.schemaErrors(
        {},
      ),
    ).toBe("/ must have required property 'a'; / must have required property 'b'");
  });

  it('compiles each schema once, however many runs use it', async () => {
    const ajv = await import('ajv');
    const compile = vi.spyOn(ajv.Ajv.prototype, 'compile');
    try {
      const schema = { type: 'string' };
      for (let i = 0; i < 3; i++) start({ ...spec, outputSchema: schema }).run.schemaErrors('x');
      expect(compile).toHaveBeenCalledTimes(1);
    } finally {
      compile.mockRestore();
    }
  });
});
