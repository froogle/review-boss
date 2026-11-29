import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

// All external commands (git, gh, claude, xdg-open, ...) go through an Exec.
// Modules take one as a dependency so tests can pass a stub instead.
export type Exec = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

// A one-shot command that runs longer than this is hung (a stalled fetch, a `gh` waiting on the
// network): it is killed and the call fails, rather than holding its request forever. Generous,
// so that a slow but working `git fetch` of a large PR still finishes.
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

const execFileAsync = promisify(execFile);

export const exec: Exec = async (cmd, args, opts = {}) => {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    return await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      maxBuffer: 64 * 1024 * 1024,
      timeout,
      killSignal: 'SIGKILL',
    });
  } catch (error) {
    if (error instanceof Error && 'killed' in error && error.killed === true) {
      throw new Error(`${cmd} ${args[0] ?? ''} timed out after ${timeout / 1000} s`.trim(), {
        cause: error,
      });
    }
    throw error;
  }
};

// Starts a command that outlives the request (a terminal window) and resolves once it started.
export type SpawnDetached = (cmd: string, args: string[]) => Promise<void>;

export const spawnDetached: SpawnDetached = (cmd, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
