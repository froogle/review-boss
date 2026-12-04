import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';

import { limitConcurrency, MAX_CONCURRENT_AGENTS } from './agents/limit';
import type { AgentTerminals } from './agents/openTerminal';
import { type AgentEvent, type AgentRunner, EventQueue } from './agents/runner';
import { openDb } from './db';
import { type Exec, exec as realExec } from './exec';
import { ghGitHub, type GitHub, withSlugCache } from './github';
import { AgentRuns } from './review/agentRuns';
import { BUILT_IN_AGENTS } from './review/plan';
import { registerAgentRoutes } from './routes/agents';
import { registerCodeRoutes } from './routes/code';
import type { RouteContext } from './routes/context';
import { registerDiagramRoutes } from './routes/diagram';
import { registerDraftRoutes } from './routes/drafts';
import { registerLocalRoutes } from './routes/local';
import { registerPostingRoutes } from './routes/posting';
import { registerRepoRoutes } from './routes/repos';
import { registerSessionRoutes } from './routes/sessions';
import { registerUpdateRoutes } from './routes/update';
import { SessionStore } from './sessions';
import { type Launcher, UpdateCheck } from './update';

export interface AppOptions {
  home: string;
  roots: string[]; // default scan roots (REVIEW_BOSS_ROOTS); roots saved in settings win
  appDir: string; // the review-boss checkout this server runs from; its package.json has the version
  now?: () => Date;
  exec?: Exec;
  github?: GitHub; // default: the gh CLI; tests pass a FakeGitHub
  runner?: AgentRunner; // built in main.ts (CLI or hc backend); tests pass one over a fake claude
  terminals?: AgentTerminals; // only with the hc backend: "Open in terminal"
  runnerFallback?: string | null; // why the CLI backend runs instead of the default hc (chooseRunner)
  // Run the update check once the app is ready (main.ts). Off by default, so tests never reach
  // GitHub unless they ask GET /api/update with a FakeGitHub.
  checkUpdatesOnStart?: boolean;
  // Started by bin/review-boss (main.ts, REVIEW_BOSS_LAUNCHER=1): Update & restart can be offered.
  launcher?: Launcher;
}

// Used when no runner is configured: every run fails straight away.
const noRunner: AgentRunner = {
  start: () => {
    const events = new EventQueue<AgentEvent<never>>();
    events.push({ type: 'status', status: 'error', error: 'No agent runner configured' });
    events.end();
    return { events };
  },
  cancel: () => {
    // Nothing to cancel: every run has already ended.
  },
};

const agentName = (key: string) => BUILT_IN_AGENTS.find((a) => a.key === key)?.name ?? key;

export function buildApp(opts: AppOptions): FastifyInstance {
  const now = opts.now ?? (() => new Date());
  const exec = opts.exec ?? realExec;
  // `pr` in POST /api/sessions is a number or a URL/`#7` string: a deliberate union type, which
  // ajv's strict mode otherwise warns about at startup.
  const app = Fastify({ ajv: { customOptions: { allowUnionTypes: true } } });
  const db = openDb(opts.home);
  const github = withSlugCache(db, opts.github ?? ghGitHub(exec, join(opts.home, 'tmp')));
  // Every agent (reviewers, Cartographer, consolidation) must start through this one runner: it holds the shared cap.
  const runner = limitConcurrency(opts.runner ?? noRunner, MAX_CONCURRENT_AGENTS);
  const agentRuns = new AgentRuns({
    db,
    exec,
    github,
    home: opts.home,
    runner,
    now,
    names: agentName,
  });
  const openStreams = new Set<() => void>();
  const sessions = new SessionStore({ db, exec, github, home: opts.home, now, agents: agentRuns });
  app.addHook('onReady', () => sessions.recover());
  const update = new UpdateCheck({
    github,
    appDir: opts.appDir,
    home: opts.home,
    now,
    db,
    exec,
    launcher: opts.launcher,
    agentsRunning: () => agentRuns.anyRunning(),
  });
  app.addHook('onReady', () => update.loadResult());
  if (opts.checkUpdatesOnStart === true)
    app.addHook('onReady', (done) => {
      update.start();
      done();
    });
  // Before the HTTP server closes: it waits for open streams and requests waiting on agents.
  app.addHook('preClose', (done) => {
    for (const close of openStreams) close();
    agentRuns.stopAll();
    done();
  });
  app.addHook('onClose', async () => {
    await sessions.settled();
    db.close();
  });

  const ctx: RouteContext = {
    db,
    exec,
    github,
    now,
    runner,
    agentRuns,
    sessions,
    roots: opts.roots,
    appDir: opts.appDir,
    terminals: opts.terminals,
    runnerFallback: opts.runnerFallback ?? null,
    openStreams,
  };
  registerRepoRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerLocalRoutes(app, ctx);
  registerAgentRoutes(app, ctx);
  registerDiagramRoutes(app, ctx);
  registerCodeRoutes(app, ctx);
  registerDraftRoutes(app, ctx);
  registerPostingRoutes(app, ctx);
  registerUpdateRoutes(app, update, opts.launcher);

  return app;
}
