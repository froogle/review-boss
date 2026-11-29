import { describe, expect, it } from 'vitest';

import type { Exec } from '../exec';
import { clearStale } from './hcTerminal';

// An Exec whose `hc get` prints `get`; every call is recorded.
function hcStub(get: string): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    calls.push(args);
    return { stdout: args[0] === 'get' ? get : '', stderr: '' };
  };
  return { exec, calls };
}

describe('clearStale', () => {
  it('removes a terminal whose hc get output is not a JSON object', async () => {
    const { exec, calls } = hcStub('null');
    await clearStale(exec, 'review-7-security', '/wt');
    expect(calls).toEqual([
      ['get', 'review-7-security', '--json'],
      ['rm', 'review-7-security', '--json'],
    ]);
  });

  it('does nothing when hc get fails (no such terminal)', async () => {
    const calls: string[][] = [];
    const exec: Exec = async (_cmd, args) => {
      calls.push(args);
      throw new Error('not found');
    };
    await clearStale(exec, 'review-7-security', '/wt');
    expect(calls).toEqual([['get', 'review-7-security', '--json']]);
  });
});
