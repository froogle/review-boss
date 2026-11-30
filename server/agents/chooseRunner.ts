import { errorCode, errorMessage } from '../../shared/errors';
import type { Exec } from '../exec';
import { isJsonObject, type JsonObject, parseJsonObject } from '../json';

// Which AgentRunner backend main.ts builds (spec §6.8, ADR 0002). REVIEW_BOSS_RUNNER=cli|hc decides;
// unset, it is hc when `hc` is on PATH, its server answers and its terminals can start claude, else
// the CLI. `fallback` says why the CLI was picked instead of hc (logged, and shown in the UI via
// GET /api/runner).

export interface RunnerChoice {
  kind: 'hc' | 'cli';
  fallback: string | null;
}

export async function chooseRunner(
  env: Record<string, string | undefined>,
  exec: Exec,
  timeoutMs = 3000,
): Promise<RunnerChoice> {
  const asked = env['REVIEW_BOSS_RUNNER'];
  if (asked === 'cli' || asked === 'hc') return { kind: asked, fallback: null };
  if (asked !== undefined && asked !== '')
    throw new Error(`REVIEW_BOSS_RUNNER must be cli or hc, not "${asked}"`);

  // One budget for both probes.
  const timedOut = new Error('timeout');
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>(
    (_, reject) => (timer = setTimeout(() => reject(timedOut), timeoutMs)),
  );
  const run = async (args: string[]) => (await Promise.race([exec('hc', args), timeout])).stdout;
  try {
    try {
      const answered = Boolean(parseJsonObject(await run(['server', 'status', '--json']))?.['pid']);
      if (!answered) return { kind: 'cli', fallback: 'the hc server did not respond' };
    } catch (e) {
      const fallback =
        errorCode(e) === 'ENOENT' ? 'hc is not on PATH' : 'the hc server did not respond';
      return { kind: 'cli', fallback };
    }
    // The same lookup a run does (`env ... claude`), in the hc core's environment; no terminal.
    let problem: string | null;
    try {
      problem = claudeProblem(
        await run(['exec', '--json', '--timeout', '10', 'env', 'claude', '--version']),
      );
    } catch (e) {
      if (e === timedOut)
        return { kind: 'cli', fallback: 'hc terminals did not start claude in time' };
      problem = `hc exec failed: ${errorMessage(e).split('\n', 1)[0] ?? ''}`;
    }
    if (problem === null) return { kind: 'hc', fallback: null };
    return {
      kind: 'cli',
      fallback: `hc terminals cannot start claude (${problem}); is claude on the hc server's PATH?`,
    };
  } finally {
    clearTimeout(timer);
  }
}

// Why the output of `hc exec --json ... claude --version` shows claude cannot start, or null when
// it started. hc exits 0 whatever the program did: the result is in the JSON (stdout and stderr in
// base64), or an `error` object when hc itself could not run it.
function claudeProblem(output: string): string | null {
  let result: JsonObject | undefined;
  try {
    result = parseJsonObject(output);
  } catch {
    result = undefined;
  }
  if (result === undefined) return 'no result from hc exec';
  const error = result['error'];
  if (isJsonObject(error))
    return typeof error['message'] === 'string' ? error['message'] : 'hc exec reported an error';
  if (result['code'] === 0) return null;
  if (result['timed_out'] === true) return 'claude --version timed out';
  const stderr = typeof result['stderr'] === 'string' ? result['stderr'] : '';
  const firstLine = Buffer.from(stderr, 'base64').toString().split('\n', 1)[0] ?? '';
  if (firstLine !== '') return firstLine;
  const signal = result['signal'];
  return typeof signal === 'string' ? `killed by ${signal}` : `exit code ${String(result['code'])}`;
}
