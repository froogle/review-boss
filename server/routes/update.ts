import type { FastifyInstance } from 'fastify';

import type { UpdateCheck } from '../update';

// Whether a newer review-boss release is available (spec #3, API contract).
export function registerUpdateRoutes(app: FastifyInstance, update: UpdateCheck): void {
  app.get('/api/update', () => update.status());
}
