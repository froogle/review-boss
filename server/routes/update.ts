import type { FastifyInstance } from 'fastify';

import type { UpdateCheck } from '../update';

// Whether a newer review-boss release is available (spec #3, API contract).
export function registerUpdateRoutes(app: FastifyInstance, update: UpdateCheck): void {
  app.get('/api/update', () => update.status());
  // Returns the new status, so the banner can hide without asking again.
  app.post<{ Body: { version: string } }>(
    '/api/update/skip',
    {
      schema: {
        body: {
          type: 'object',
          required: ['version'],
          properties: { version: { type: 'string', pattern: '^[0-9]+\\.[0-9]+\\.[0-9]+$' } },
        },
      },
    },
    (req) => {
      update.skip(req.body.version);
      return update.status();
    },
  );
}
