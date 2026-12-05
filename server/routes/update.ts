import type { FastifyInstance } from 'fastify';

import { RELEASE_VERSION } from '../../shared/version';
import { ApplyFetchFailed, ApplyRefused, type Launcher, type UpdateCheck } from '../update';

const VERSION_BODY = {
  type: 'object',
  required: ['version'],
  properties: { version: { type: 'string', pattern: RELEASE_VERSION.source } },
} as const;

// Whether a newer review-boss release is available, skipping one, and applying one (spec #3,
// API contract). The bodies are JSON only: a cross-site "simple" form post can't apply an update.
export function registerUpdateRoutes(
  app: FastifyInstance,
  update: UpdateCheck,
  launcher: Launcher | undefined,
): void {
  app.get('/api/update', () => update.status());
  // Returns the new status, so the banner can hide without asking again.
  app.post<{ Body: { version: string } }>(
    '/api/update/skip',
    {
      schema: { body: VERSION_BODY },
    },
    (req) => {
      update.skip(req.body.version);
      return update.status();
    },
  );

  // 202, and only once the reply has gone does the server ask the launcher to restart onto the
  // tag (it stops gracefully and exits 75; the launcher applies the update).
  let restartOnto: string | null = null;
  app.post<{ Body: { version: string } }>(
    '/api/update/apply',
    {
      schema: { body: VERSION_BODY },
      onResponse: (_req, reply, done) => {
        if (restartOnto !== null && reply.statusCode === 202) launcher?.requestRestart(restartOnto);
        done();
      },
    },
    async (req, reply) => {
      try {
        restartOnto = await update.prepareApply(req.body.version);
      } catch (e) {
        if (e instanceof ApplyRefused) return reply.code(409).send({ reason: e.message });
        if (e instanceof ApplyFetchFailed) return reply.code(502).send({ error: e.message });
        throw e;
      }
      return reply.code(202).send({ version: req.body.version, log: update.updateLog() });
    },
  );
}
