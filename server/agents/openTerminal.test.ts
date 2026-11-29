import { describe, expect, it } from 'vitest';

import { xdgTerminals } from './openTerminal';

describe('xdgTerminals', () => {
  it('starts xdg-terminal-exec attached to the hc terminal, through the injected spawner', async () => {
    const calls: [string, string[]][] = [];
    await xdgTerminals(async (cmd, args) => {
      calls.push([cmd, args]);
    }).open('review-7-security-abc123');
    expect(calls).toEqual([['xdg-terminal-exec', ['hc', 'attach', 'review-7-security-abc123']]]);
  });
});
