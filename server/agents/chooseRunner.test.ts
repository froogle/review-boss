import { describe, expect, it } from 'vitest';

import type { Exec } from '../exec';
import { chooseRunner } from './chooseRunner';

const status = { core: { id: 'c1' }, pid: 17_030, version: '0.1.19' };
const hcUp: Exec = async (cmd, args) => {
  if (cmd === 'hc' && args.join(' ') === 'server status --json')
    return { stdout: JSON.stringify(status), stderr: '' };
  throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
};
const noHc: Exec = async () => {
  throw Object.assign(new Error('spawn hc ENOENT'), { code: 'ENOENT' });
};

describe('chooseRunner', () => {
  it('defaults to hc when hc is on PATH and its server answers', async () => {
    expect(await chooseRunner({}, hcUp)).toEqual({ kind: 'hc', fallback: null });
  });

  it('falls back to the CLI when hc is not on PATH', async () => {
    expect(await chooseRunner({}, noHc)).toEqual({ kind: 'cli', fallback: 'hc is not on PATH' });
  });

  it('falls back to the CLI when the hc server does not answer', async () => {
    const failing: Exec = async () => {
      throw Object.assign(new Error('Command failed: hc server status'), {
        code: 1,
        stderr: 'no core running',
      });
    };
    expect(await chooseRunner({}, failing)).toEqual({
      kind: 'cli',
      fallback: 'the hc server did not respond',
    });
    const hanging: Exec = () => new Promise(() => {});
    expect(await chooseRunner({}, hanging, 10)).toEqual({
      kind: 'cli',
      fallback: 'the hc server did not respond',
    });
  });

  it('takes REVIEW_BOSS_RUNNER as given, without probing', async () => {
    expect(await chooseRunner({ REVIEW_BOSS_RUNNER: 'cli' }, hcUp)).toEqual({
      kind: 'cli',
      fallback: null,
    });
    expect(await chooseRunner({ REVIEW_BOSS_RUNNER: 'hc' }, noHc)).toEqual({
      kind: 'hc',
      fallback: null,
    });
  });

  it('rejects any other REVIEW_BOSS_RUNNER', async () => {
    await expect(chooseRunner({ REVIEW_BOSS_RUNNER: 'tmux' }, hcUp)).rejects.toThrow(
      'REVIEW_BOSS_RUNNER must be cli or hc',
    );
  });
});
