import { errorCode } from '../../shared/errors';
import type { Exec } from '../exec';
import { parseJsonObject } from '../json';

// Which AgentRunner backend main.ts builds (spec §6.8, ADR 0002). REVIEW_BOSS_RUNNER=cli|hc decides;
// unset, it is hc when `hc` is on PATH and its server answers, else the CLI. `fallback` says why
// the CLI was picked instead of hc (logged, and shown in the UI via GET /api/runner).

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

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>(
    (_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)),
  );
  try {
    const { stdout } = await Promise.race([exec('hc', ['server', 'status', '--json']), timeout]);
    const answered = Boolean(parseJsonObject(stdout)?.['pid']);
    if (answered) return { kind: 'hc', fallback: null };
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return { kind: 'cli', fallback: 'hc is not on PATH' };
  } finally {
    clearTimeout(timer);
  }
  return { kind: 'cli', fallback: 'the hc server did not respond' };
}
