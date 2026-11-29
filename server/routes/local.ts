import type { FastifyInstance } from 'fastify';

import type { Db } from '../db';
import { listDrafts } from '../drafts';
import type { Exec } from '../exec';
import { findRepo } from '../github';
import { BadBase, exportMarkdown, localBaseRef, localBases } from '../localSessions';
import { getSession, type SessionStore } from '../sessions';
import { idParam, startRebase } from './context';

// Routes for local sessions (#32).
export function registerLocalRoutes(
  app: FastifyInstance,
  { db, exec, sessions }: { db: Db; exec: Exec; sessions: SessionStore },
): void {
  app.get<{ Querystring: { repo: string } }>(
    '/api/local-bases',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['repo'],
          properties: { repo: { type: 'string' } },
        },
      },
    },
    async (req, reply) => {
      const repo = findRepo(db, req.query.repo);
      if (!repo) return reply.code(404).send({ error: 'Repo not opened' });
      return localBases(exec, repo.path);
    },
  );

  app.post<{ Body: { repo: string; base?: string } }>(
    '/api/local-sessions',
    {
      schema: {
        body: {
          type: 'object',
          required: ['repo'],
          properties: { repo: { type: 'string' }, base: { type: 'string' } },
        },
      },
    },
    async (req, reply) => {
      const repo = findRepo(db, req.body.repo);
      if (!repo) return reply.code(404).send({ error: 'Repo not opened' });
      try {
        return await sessions.create(repo, {
          kind: 'local',
          baseRef: await localBaseRef(exec, repo.path, req.body.base),
        });
      } catch (e) {
        if (e instanceof BadBase) return reply.code(400).send({ error: e.message });
        throw e;
      }
    },
  );

  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/export',
    { schema: idParam },
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      if (session?.kind !== 'local')
        return reply.code(404).send({ error: 'No such local session' });
      return exportMarkdown(session, listDrafts(db, session.id));
    },
  );

  // Re-snapshot the working tree and move the session there, re-anchoring drafts like a rebase
  // (#18): progress in `session.rebase`, dismissed with DELETE /api/sessions/:id/rebase.
  app.post<{ Params: { id: number } }>(
    '/api/sessions/:id/refresh-snapshot',
    { schema: idParam },
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      if (session?.status !== 'open' || session.kind !== 'local') {
        return reply.code(404).send({ error: 'No such open local session' });
      }
      return startRebase(sessions, session, reply);
    },
  );
}
