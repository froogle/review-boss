import { describe, expect, it } from 'vitest';

import type { Exec } from '../exec';
import { chooseRunner } from './chooseRunner';

const status = { core: { id: 'c1' }, pid: 17_030, version: '0.1.19' };
const b64 = (text: string) => Buffer.from(text).toString('base64');
// What `hc exec --json` prints: the program's result, with stdout and stderr in base64.
const execResult = (fields: object) =>
  JSON.stringify({
    code: 0,
    ms: 20,
    signal: null,
    stderr: '',
    stdout: b64('2.1.332 (Claude Code)\n'),
    timed_out: false,
    truncated: false,
    ...fields,
  });
// An hc whose server answers, and whose `hc exec ... env claude --version` gives `claudeCheck`.
const hcWith =
  (claudeCheck: () => Promise<string>): Exec =>
  async (cmd, args) => {
    const line = args.join(' ');
    if (cmd === 'hc' && line === 'server status --json')
      return { stdout: JSON.stringify(status), stderr: '' };
    if (cmd === 'hc' && line === 'exec --json --timeout 10 env claude --version')
      return { stdout: await claudeCheck(), stderr: '' };
    throw new Error(`unexpected ${cmd} ${line}`);
  };
const hcUp = hcWith(async () => execResult({}));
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

  it('falls back to the CLI when an hc terminal cannot start claude, saying why', async () => {
    const missing = hcWith(async () =>
      execResult({ code: 127, stdout: '', stderr: b64('claude: not found\nsecond line\n') }),
    );
    expect(await chooseRunner({}, missing)).toEqual({
      kind: 'cli',
      fallback:
        "hc terminals cannot start claude (claude: not found); is claude on the hc server's PATH?",
    });
  });

  const onPath = "; is claude on the hc server's PATH?";
  it.each([
    [
      'killed by a signal',
      async () => execResult({ code: null, signal: 'SIGKILL' }),
      `hc terminals cannot start claude (killed by SIGKILL)${onPath}`,
    ],
    [
      'timed out in hc',
      async () => execResult({ code: null, signal: 'SIGKILL', timed_out: true }),
      'hc terminals cannot start claude (claude --version timed out)',
    ],
    [
      'timed out in hc, with code 0',
      async () => execResult({ code: 0, timed_out: true }),
      'hc terminals cannot start claude (claude --version timed out)',
    ],
    [
      'an hc error',
      async () =>
        JSON.stringify({ error: { kind: 'spawn_failed', message: 'cannot start claude' } }),
      'hc terminals cannot start claude (cannot start claude)',
    ],
    [
      'unreadable output',
      async () => 'not json',
      'hc terminals cannot start claude (no result from hc exec)',
    ],
    [
      'a result without a code',
      async () => '{}',
      'hc terminals cannot start claude (no result from hc exec)',
    ],
  ])('falls back to the CLI when the claude check shows %s', async (_, claudeCheck, fallback) => {
    expect(await chooseRunner({}, hcWith(claudeCheck))).toEqual({ kind: 'cli', fallback });
  });

  // How Node's execFile rejects when hc exits non-zero: the message repeats the whole command.
  const commandFailed = (stdout: string, stderr: string) =>
    Object.assign(
      new Error(`Command failed: hc exec --json --timeout 10 env claude --version\n${stderr}`),
      { code: 1, stdout, stderr },
    );
  it.each([
    [
      "hc's error object on stdout",
      commandFailed(
        JSON.stringify({ error: { kind: 'spawn_failed', message: 'cannot start claude: gone' } }),
        'ignored\n',
      ),
      'cannot start claude: gone',
    ],
    [
      "the first line of hc's stderr",
      commandFailed('', "\nerror: unrecognized subcommand 'exec'\nusage: hc ...\n"),
      "error: unrecognized subcommand 'exec'",
    ],
    ['the error message otherwise', new Error('spawn hc EACCES\nmore'), 'spawn hc EACCES'],
  ])('when hc exec fails, the reason names %s and points at hc', async (_, error, problem) => {
    const failing = hcWith(() => Promise.reject(error));
    expect(await chooseRunner({}, failing)).toEqual({
      kind: 'cli',
      fallback: `hc exec failed (${problem}); is hc up to date?`,
    });
  });

  it('falls back to the CLI when the claude check does not finish within the same budget', async () => {
    const slow = hcWith(() => new Promise(() => {}));
    expect(await chooseRunner({}, slow, 10)).toEqual({
      kind: 'cli',
      fallback: 'hc terminals did not start claude in time',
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
