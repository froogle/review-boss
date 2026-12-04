import type { FastifyInstance } from 'fastify';

import { findRepo, type PrFilters } from '../github';
import { listRepos, openRepo } from '../repos';
import {
  getSettings,
  type Settings,
  SettingsError,
  type SettingsResponse,
  updateSettings,
} from '../settings';
import { readVersion } from '../version';
import type { RouteContext } from './context';

// Settings, the repos under the scan roots, and a repo's open PRs: everything before a session.
export function registerRepoRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { db, github, now } = ctx;

  // Repo discovery reads the saved roots/depth on every request, so a settings change applies at once.
  const settings = () => getSettings(db, ctx.roots);
  const withVersion = async (s: Settings): Promise<SettingsResponse> => ({
    ...s,
    version: await readVersion(ctx.appDir),
  });
  app.get('/api/settings', () => withVersion(settings()));
  app.put<{ Body: Record<string, unknown> }>(
    '/api/settings',
    { schema: { body: { type: 'object' } } },
    async (req, reply) => {
      try {
        return await withVersion(await updateSettings(db, ctx.roots, req.body));
      } catch (e) {
        if (e instanceof SettingsError)
          return reply.code(400).send({ field: e.field ?? undefined, error: e.message });
        throw e;
      }
    },
  );

  app.get('/api/repos', () => {
    const { roots, scanDepth } = settings();
    return listRepos(db, roots, scanDepth);
  });

  app.post<{ Body: { path: string } }>(
    '/api/repos/open',
    {
      schema: {
        body: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } },
      },
    },
    async (req, reply) => {
      const { roots, scanDepth } = settings();
      if (!(await openRepo(db, roots, req.body.path, now(), scanDepth))) {
        return reply.code(404).send({ error: 'Not a repo under the configured roots' });
      }
      return { ok: true };
    },
  );

  app.get<{ Querystring: { repo: string } & PrFilters }>(
    '/api/prs',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['repo'],
          properties: {
            repo: { type: 'string' },
            mine: { type: 'boolean' },
            requested: { type: 'boolean' },
            assigned: { type: 'boolean' },
            draft: { enum: ['draft', 'ready'] },
            reviewed: { enum: ['yes', 'no'] },
            q: { type: 'string', maxLength: 200 },
          },
        },
      },
    },
    async (req, reply) => {
      const { repo: path, mine, requested, assigned, draft, reviewed, q } = req.query;
      const repo = findRepo(db, path);
      if (!repo) return reply.code(404).send({ error: 'Repo not opened' });
      return github.openPrs(repo, { mine, requested, assigned, draft, reviewed, q });
    },
  );
}
