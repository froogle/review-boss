import { errorMessage } from '../../shared/errors';
import type { AgentSpec, Usage } from '../agents/runner';
import { listChangedFiles } from '../diff';
import {
  type BaseMap,
  baseMapPrompt,
  baseMapSpec,
  findBaseMap,
  renderBaseMap,
  saveBaseMap,
  withBaseCheckout,
} from './architectureMap';
import type { Cartographer } from './cartographer';
import { applyAgentConfig } from './config';
import type { Diagram, DiagramOutput } from './diagram';
import type { Brief } from './plan';
import { NO_USAGE, type RunDriver } from './runDriver';
import { saveSessionDiagram } from './sessionDiagram';

// A Cartographer run (spec §7): the base map, cached per repo + base SHA and built only when none
// is reusable or on Regenerate map, then the change-centric slice on top of it. `step` says which.
export async function runCartographer(
  run: RunDriver,
  agent: Cartographer,
  brief: Brief<DiagramOutput>,
  regenerateBaseMap: boolean,
): Promise<void> {
  const found = await baseMap(
    run,
    applyAgentConfig(baseMapSpec(agent), brief.config),
    regenerateBaseMap,
  );
  if (!found) return;
  run.update(`step = 'slice'`);
  const r = await run.runAgent(
    brief.spec,
    `${brief.prompt}\n\n${renderBaseMap(found.base, run.session)}`,
    { prior: found.usage, diff: brief.diff },
  );
  if (!r) return;
  if ('error' in r) {
    run.fail(r.error);
    return;
  }
  saveDiagram(run, r.output, r.model);
  run.finish();
}

// The base map to draw the slice on, with what building it cost (nothing when cached).
// undefined = the run is over or the server is stopping.
async function baseMap(
  run: RunDriver,
  spec: AgentSpec<DiagramOutput>,
  regenerate: boolean,
): Promise<{ base: BaseMap; usage: Usage } | undefined> {
  let base: BaseMap | undefined;
  try {
    if (!regenerate) base = await findBaseMap(run.deps, run.session);
  } catch (e) {
    run.fail(`Could not read the cached base map: ${errorMessage(e)}`);
    return undefined;
  }
  if (run.isStopped()) return undefined;
  return base ? { base, usage: NO_USAGE } : buildBaseMap(run, spec);
}

// Runs the base-map agent in a temporary checkout of the base commit and caches its map.
async function buildBaseMap(
  run: RunDriver,
  spec: AgentSpec<DiagramOutput>,
): Promise<{ base: BaseMap; usage: Usage } | undefined> {
  const { db, exec, home, now } = run.deps;
  const { session } = run;
  run.update(`step = 'base-map'`);
  let prompt: string;
  try {
    const changed = await listChangedFiles({
      exec,
      cwd: session.repo,
      baseSha: session.baseSha,
      headSha: session.headSha,
    });
    prompt = baseMapPrompt(
      session,
      changed.map((f) => f.path),
    );
  } catch (e) {
    run.fail(`Could not list the PR's files: ${errorMessage(e)}`);
    return undefined;
  }
  if (run.isStopped()) return undefined;
  let r;
  try {
    r = await withBaseCheckout(exec, home, session, String(run.id), (cwd) =>
      run.runAgent(spec, prompt, { cwd, name: 'base-map' }),
    );
  } catch (e) {
    run.fail(`Could not check out the base commit: ${errorMessage(e)}`);
    return undefined;
  }
  if (!r) return undefined;
  if ('error' in r) {
    run.fail(`Base architecture map failed: ${r.error}`);
    return undefined;
  }
  saveBaseMap(db, session, r.output, now().toISOString());
  const base = await findBaseMap(run.deps, session);
  if (!base) {
    run.fail('Could not read back the saved base map');
    return undefined;
  }
  return { base, usage: r.usage };
}

function saveDiagram(run: RunDriver, graph: Diagram, model: string | null) {
  if (run.isStopped()) return;
  const { id, session } = run;
  const { db, now } = run.deps;
  db.transaction(() => {
    db.prepare(`UPDATE agent_runs SET raw_result = ?, model = COALESCE(?, model) WHERE id = ?`).run(
      JSON.stringify(graph),
      model,
      id,
    );
    saveSessionDiagram(db, session.id, id, graph, now().toISOString());
  })();
}
