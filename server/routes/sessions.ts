import type { FastifyInstance } from 'fastify';

import { listDrafts } from '../drafts';
import { findRepo } from '../github';
import { listPostedReviews } from '../posting';
import { BadPrRef, parsePrRef } from '../prSessions';
import { RebaseConflict } from '../rebase';
import { getSession, listOpenSessions } from '../sessions';
import { idParam, openSession, prOnly, type RouteContext, startRebase } from './context';

// Creating, listing, closing and rebasing review sessions (spec §3, §11).
export function registerSessionRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { db, github, agentRuns, sessions } = ctx;
  const pr = prOnly(db);

  app.post<{ Body: { repo: string; pr: string | number } }>(
    '/api/sessions',
    {
      schema: {
        body: {
          type: 'object',
          required: ['repo', 'pr'],
          properties: { repo: { type: 'string' }, pr: { type: ['string', 'integer'] } },
        },
      },
    },
    async (req, reply) => {
      const repo = findRepo(db, req.body.repo);
      if (!repo) return reply.code(404).send({ error: 'Repo not opened' });
      try {
        return await sessions.create(repo, {
          kind: 'pr',
          prNumber: parsePrRef(req.body.pr, await github.slug(repo)),
        });
      } catch (e) {
        if (e instanceof BadPrRef) return reply.code(400).send({ error: e.message });
        throw e;
      }
    },
  );

  app.get('/api/sessions', () => listOpenSessions(db));

  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id',
    { schema: idParam },
    async (req, reply) => {
      return (
        (await getSession(db, req.params.id)) ?? reply.code(404).send({ error: 'No such session' })
      );
    },
  );

  // What closing would lose, for the confirm (#39): accepted drafts not yet sent (a PR session
  // with no posted review; a local session always, since exports aren't recorded) and the
  // agents that would be cancelled.
  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/close-check',
    { schema: idParam },
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such session' });
      const sent = session.kind === 'pr' && listPostedReviews(db, session.id).length > 0;
      const accepted = listDrafts(db, session.id).filter((d) => d.state === 'accepted').length;
      const running = agentRuns
        .latest(session.id)
        .filter((r) => r.status === 'queued' || r.status === 'working');
      return { unsentDrafts: sent ? 0 : accepted, runningAgents: running.map((r) => r.name) };
    },
  );

  app.post<{ Params: { id: number } }>(
    '/api/sessions/:id/close',
    { schema: idParam },
    async (req, reply) => {
      return (
        (await sessions.close(req.params.id)) ?? reply.code(404).send({ error: 'No such session' })
      );
    },
  );

  // Read-only check for new commits on the PR (spec §11); never changes the session.
  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/remote-head',
    { schema: idParam, preHandler: pr },
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      const repo = session && findRepo(db, session.repo);
      if (!session || !repo) return reply.code(404).send({ error: 'No such session' });
      const { headSha } = await github.pr(repo, session.prNumber);
      return { headSha, changed: headSha !== session.headSha };
    },
  );

  // Rebase onto the PR's new commits (spec §11), only when the user asks. Runs in the background;
  // poll GET /api/sessions/:id for `rebase` progress.
  app.post<{ Params: { id: number } }>(
    '/api/sessions/:id/rebase',
    { schema: idParam, preHandler: pr },
    async (req, reply) => {
      const session = await openSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such open session' });
      return startRebase(sessions, session, reply);
    },
  );

  app.delete<{ Params: { id: number } }>(
    '/api/sessions/:id/rebase',
    { schema: idParam },
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such session' });
      try {
        sessions.dismissRebase(session);
      } catch (e) {
        if (e instanceof RebaseConflict) return reply.code(409).send({ error: e.message });
        throw e;
      }
      return reply.code(204).send();
    },
  );
}
