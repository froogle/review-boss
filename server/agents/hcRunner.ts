import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { errorMessage } from '../../shared/errors';
import { readStoredJson } from '../json';
import { restoreTrust, trustLedger } from './claudeTrust';
import { claudePaths } from './hcClaude';
import { type HcRunnerContext, type HcRunnerOptions, HcTerminalRun, type RunRecord } from './hcRun';
import { endOrphan } from './hcTerminal';
import { createRunner } from './runLifecycle';
import type { AgentRunner } from './runner';
import { SessionLog } from './sessionLog';

// The hc (herdr-core) AgentRunner backend (spec §6.8): each run is an interactive `claude` in an
// hc terminal the user can attach to. Same isolation as ADR 0001, minus the -p only flags:
// no stream, so status comes from `hc events` and the result from a findings.json the agent
// writes into a per-run dir under REVIEW_BOSS_HOME (the only file it may write). One run is
// hcRun.ts, the claude it starts hcClaude.ts. See docs/adr/0002-hc-runner.md.

// A run's cleanup goes on after its last event: its terminal ended, folder trust given back,
// session log and run dir deleted. `settled` waits for the launches and cleanups under way and
// leaves running runs alone; `close` (server shutdown) cancels what is still running, then waits
// the same way.
export function createHcRunner(
  opts: HcRunnerOptions,
): AgentRunner & { settled(): Promise<void>; close(): Promise<void> } {
  const cleanups = new Set<Promise<void>>();
  const track = (p: Promise<void>) => {
    cleanups.add(p);
    void p.finally(() => cleanups.delete(p));
  };
  const settled = async () => {
    await Promise.all(cleanups);
  };
  const paths = claudePaths(opts);
  const ctx: HcRunnerContext = {
    opts,
    paths,
    trust: trustLedger(opts.exec, paths.configFile),
    track,
  };
  const runner = createRunner((spec, input, run) => {
    track(
      new HcTerminalRun(ctx, spec, input, run)
        .start()
        .catch((e: unknown) => run.fail(errorMessage(e))),
    );
  });
  return {
    start: (spec, input) => runner.start(spec, input),
    cancel: (handle) => {
      runner.cancel(handle);
    },
    settled,
    async close() {
      runner.cancelAll();
      await settled();
    },
  };
}

// At startup, before any run: every run dir left in runsDir belongs to a run that died with the
// server. Give back its folder trust, delete claude's session log, end its terminal (only if it
// still carries this run's labels) and delete the dir.
export async function recoverHcRuns(opts: HcRunnerOptions): Promise<void> {
  const paths = claudePaths(opts);
  let ids: string[];
  try {
    ids = await readdir(opts.runsDir);
  } catch {
    return; // no runs dir yet
  }
  for (const id of ids) {
    const runDir = join(opts.runsDir, id);
    let rec: RunRecord | null = null;
    try {
      rec = readStoredJson<RunRecord | null>(await readFile(join(runDir, 'run.json'), 'utf8'));
    } catch {
      // no run.json (the run died before writing it) or a torn write: nothing to give back
    }
    if (rec) {
      await endOrphan(opts.exec, rec.name, id); // first: a killed claude writes ~/.claude.json on exit
      if (rec.trust) await restoreTrust(paths.configFile, rec.trust);
      await new SessionLog(paths.projectsDir, rec.sessionId, []).remove();
    }
    await rm(runDir, { recursive: true, force: true });
  }
}
