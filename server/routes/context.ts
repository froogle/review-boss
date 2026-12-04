import type { ServerResponse } from 'node:http';

import type { FastifyReply, FastifyRequest } from 'fastify';

import { errorMessage } from '../../shared/errors';
import type { AgentTerminals } from '../agents/openTerminal';
import type { AgentRunner } from '../agents/runner';
import type { Db } from '../db';
import type { DiffRange } from '../diff';
import type { Exec } from '../exec';
import type { GitHub } from '../github';
import { RebaseConflict } from '../rebase';
import type { AgentRuns } from '../review/agentRuns';
import type { Session } from '../session';
import { getSession, type SessionStore } from '../sessions';

// What every route module gets from the composition root (app.ts `buildApp`), built once per app.
export interface RouteContext {
  db: Db;
  exec: Exec;
  github: GitHub;
  now: () => Date;
  // Every agent (reviewers, Cartographer, consolidation, explain, expand) starts through this
  // runner: it holds the shared concurrency cap.
  runner: AgentRunner;
  agentRuns: AgentRuns;
  sessions: SessionStore;
  roots: string[]; // default scan roots (REVIEW_BOSS_ROOTS); roots saved in settings win
  appDir: string; // the review-boss checkout this server runs from
  terminals: AgentTerminals | undefined; // only with the hc backend: "Open in terminal"
  runnerFallback: string | null; // why the CLI backend runs instead of the default hc
  // Closers of the open SSE streams, ended before the HTTP server closes.
  openStreams: Set<() => void>;
}

export const idParam = { params: { type: 'object', properties: { id: { type: 'integer' } } } };

// preHandler for the GitHub-only routes (`:id` = a session): a local session has no PR to
// fetch, rebase onto or post to.
export const prOnly =
  (db: Db) =>
  async (
    req: FastifyRequest<{ Params: { id: number } }>,
    reply: FastifyReply,
  ): Promise<FastifyReply | undefined> => {
    const session = await getSession(db, req.params.id);
    if (session?.kind === 'local')
      return reply.code(400).send({ error: 'Not available when reviewing local changes' });
  };

// Starts a rebase (a PR's new commits, a local session's Refresh snapshot): the session with
// `rebase.status = 'running'`, or 409 while the session is busy.
export async function startRebase(
  sessions: SessionStore,
  session: Session,
  reply: FastifyReply,
): Promise<Session | FastifyReply> {
  try {
    return await sessions.rebase(session);
  } catch (e) {
    if (e instanceof RebaseConflict) return reply.code(409).send({ error: e.message });
    throw e;
  }
}

export const openSession = async (db: Db, id: number): Promise<Session | undefined> => {
  const s = await getSession(db, id);
  return s?.status === 'open' ? s : undefined;
};

// Diffs run in the main repo (which holds the fetched objects), so they still work after close.
export const sessionRange = (exec: Exec, s: Session): DiffRange => ({
  exec,
  cwd: s.repo,
  baseSha: s.baseSha,
  headSha: s.headSha,
});

// The agent a long request waits on (consolidation, explain, expand) is cancelled when the
// client goes away, the session is closed or the app closes.
export function requestSignal(
  agentRuns: AgentRuns,
  res: ServerResponse,
  sessionId: number,
): AbortSignal {
  const gone = new AbortController();
  res.once('close', () => !res.writableFinished && gone.abort());
  return AbortSignal.any([gone.signal, agentRuns.sessionSignal(sessionId)]);
}

// Answers a long agent request (explain, node chat) as an NDJSON stream: `{step: 'waiting'}`,
// then `{step: 'queued' | 'working'}` as `run` reports them (runOnce's onStatus), then the object
// `run` returns, or `{error}` when it throws.
export async function streamAgentReply(
  reply: FastifyReply,
  run: (onStatus: (step: 'queued' | 'working') => void) => Promise<object>,
): Promise<void> {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' });
  const send = (o: object) => res.write(`${JSON.stringify(o)}\n`);
  try {
    send({ step: 'waiting' });
    send(await run((step) => send({ step })));
  } catch (e) {
    send({ error: errorMessage(e) });
  } finally {
    res.end();
  }
}
