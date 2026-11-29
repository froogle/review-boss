import { describe, expect, it } from 'vitest';

import { exec } from './exec';

describe('exec', () => {
  it('returns the output of a command that finishes', async () => {
    await expect(exec('node', ['-e', 'process.stdout.write("hi")'])).resolves.toMatchObject({
      stdout: 'hi',
    });
  });

  it('rejects with the original error when a command fails', async () => {
    await expect(exec('node', ['-e', 'process.exit(3)'])).rejects.toMatchObject({ code: 3 });
  });

  it('kills a command that outlives its timeout and says so', async () => {
    const started = Date.now();
    await expect(
      exec('node', ['-e', 'setTimeout(() => {}, 60_000)'], { timeoutMs: 200 }),
    ).rejects.toThrow('node -e timed out after 0.2 s');
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
