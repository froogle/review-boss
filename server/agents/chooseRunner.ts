import { errorCode, errorMessage } from '../../shared/errors';
import type { Exec } from '../exec';
import { isJsonObject, type JsonObject, parseJsonObject, stringOrEmpty } from '../json';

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
    let fallback: string | null;
    try {
      fallback = claudeCheckFallback(
        await run(['exec', '--json', '--timeout', '10', 'env', 'claude', '--version']),
      );
    } catch (e) {
      fallback =
        e === timedOut
          ? 'hc terminals did not start claude in time'
          : `hc exec failed (${hcExecProblem(e)}); is hc up to date?`;
    }
    return { kind: fallback === null ? 'hc' : 'cli', fallback };
  } finally {
    clearTimeout(timer);
  }
}

const cannot = (problem: string) => `hc terminals cannot start claude (${problem})`;

// The fallback reason the output of `hc exec --json ... claude --version` gives, or null when
// claude started. hc exits 0 whatever the program did: the result is in the JSON (stdout and
// stderr in base64), or an `error` object when hc itself could not run it. Only a failure of
// claude itself points at claude's PATH.
function claudeCheckFallback(output: string): string | null {
  const result = objectOrUndefined(output);
  const error = hcError(result);
  if (error !== undefined) return cannot(error);
  if (result?.['code'] === undefined) return cannot('no result from hc exec');
  if (result['timed_out'] === true) return cannot('claude --version timed out');
  if (result['code'] === 0) return null;
  const stderr = Buffer.from(stringOrEmpty(result['stderr']), 'base64').toString();
  const signal = result['signal'];
  let problem = stderr.split('\n', 1)[0] ?? '';
  if (problem === '')
    problem =
      typeof signal === 'string'
        ? `killed by ${signal}`
        : `exit code ${JSON.stringify(result['code'])}`;
  return `${cannot(problem)}; is claude on the hc server's PATH?`;
}

// What went wrong when `hc exec` itself failed (execFile rejected): hc's `error` message on its
// stdout, else the first non-empty line of its stderr, else the error's own first line.
function hcExecProblem(e: unknown): string {
  const failed = isJsonObject(e) ? e : {};
  const stderrLine = stringOrEmpty(failed['stderr'])
    .split('\n')
    .find((line) => line.trim() !== '');
  return (
    hcError(objectOrUndefined(stringOrEmpty(failed['stdout']))) ??
    stderrLine ??
    errorMessage(e).split('\n', 1)[0] ??
    ''
  );
}

// hc's message when it reports `{"error":{"message":...}}`, else undefined.
function hcError(result: JsonObject | undefined): string | undefined {
  const error = result?.['error'];
  if (!isJsonObject(error)) return undefined;
  return typeof error['message'] === 'string' ? error['message'] : 'hc exec reported an error';
}

// Untrusted text that should hold a JSON object; anything else, invalid JSON included, is undefined.
function objectOrUndefined(text: string): JsonObject | undefined {
  try {
    return parseJsonObject(text);
  } catch {
    return undefined;
  }
}
