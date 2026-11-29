import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';

import { type AppOptions, buildApp } from './app';

export interface StartOptions extends AppOptions {
  /** Bind address (spec §2: 0.0.0.0 by default, set by main.ts). */
  host: string;
  port: number;
  webDir: string;
}

export async function startServer(
  opts: StartOptions,
): Promise<{ app: FastifyInstance; port: number }> {
  const app = buildApp(opts);
  await app.register(fastifyStatic, { root: opts.webDir });
  await app.listen({ host: opts.host, port: opts.port });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;
  return { app, port };
}
