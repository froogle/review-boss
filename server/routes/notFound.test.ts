import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app';
import { testAppDir } from '../testing/fixtures';

// The HTTP contract for things that don't exist: every route answers a missing session, repo,
// run, diagram or draft with its own status and message, which the UI shows.

let tmp: string;
let app: FastifyInstance;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-routes-'));
  app = buildApp({ appDir: testAppDir, home: join(tmp, 'home'), roots: [tmp] });
});

afterEach(async () => {
  await app.close();
  rmSync(tmp, { recursive: true, force: true });
});

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const missing: [Method, string, object | undefined, number, string][] = [
  ['GET', '/api/sessions/99', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/close-check', undefined, 404, 'No such session'],
  ['POST', '/api/sessions/99/close', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/agents', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/files', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/size', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/config', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/diff?path=a.ts', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/file?path=a.ts', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/drafts', undefined, 404, 'No such session'],
  ['POST', '/api/sessions/99/drafts', { file: 'a.ts', line: 1, body: 'x' }, 404, 'No such session'],
  ['PATCH', '/api/sessions/99/drafts/1', { body: 'x' }, 404, 'No such draft'],
  ['DELETE', '/api/sessions/99/drafts/1', undefined, 404, 'No such draft'],
  ['GET', '/api/sessions/99/remote-head', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/review-threads', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/post-preview', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/posted-reviews', undefined, 404, 'No such session'],
  ['POST', '/api/sessions/99/review', undefined, 404, 'No such open session'],
  ['POST', '/api/sessions/99/rerun-all', undefined, 404, 'No such open session'],
  ['POST', '/api/sessions/99/rebase', undefined, 404, 'No such open session'],
  ['DELETE', '/api/sessions/99/rebase', undefined, 404, 'No such session'],
  ['POST', '/api/sessions/99/agents/security/run', undefined, 404, 'No such open session or agent'],
  [
    'POST',
    '/api/sessions/99/agents/security/terminal',
    undefined,
    404,
    'No such open session or agent, or no hc terminals',
  ],
  ['GET', '/api/sessions/99/runs/1/transcript', undefined, 404, 'No such run'],
  ['GET', '/api/sessions/99/diagram', undefined, 404, 'No diagram yet'],
  [
    'PUT',
    '/api/sessions/99/diagram/layout',
    { positions: {}, layers: {}, groups: {} },
    404,
    'No diagram yet',
  ],
  ['DELETE', '/api/sessions/99/diagram/layout', undefined, 404, 'No diagram yet'],
  [
    'POST',
    '/api/sessions/99/diagram/expand',
    { nodeId: 'n1' },
    404,
    'No such open session or diagram node',
  ],
  ['GET', '/api/sessions/99/diagram/chat', undefined, 404, 'No such session'],
  ['GET', '/api/sessions/99/diagram/chat/n1', undefined, 404, 'No such session'],
  ['DELETE', '/api/sessions/99/diagram/chat/n1', undefined, 404, 'No such open session'],
  [
    'POST',
    '/api/sessions/99/diagram/chat',
    { nodeId: 'n1', message: 'Why?' },
    404,
    'No such open session',
  ],
  ['GET', '/api/sessions/99/export', undefined, 404, 'No such local session'],
  ['POST', '/api/sessions/99/refresh-snapshot', undefined, 404, 'No such open local session'],
  [
    'GET',
    `/api/local-bases?repo=${encodeURIComponent('/nowhere')}`,
    undefined,
    404,
    'Repo not opened',
  ],
  ['POST', '/api/local-sessions', { repo: '/nowhere' }, 404, 'Repo not opened'],
  ['POST', '/api/sessions', { repo: '/nowhere', pr: 7 }, 404, 'Repo not opened'],
  ['GET', `/api/prs?repo=${encodeURIComponent('/nowhere')}`, undefined, 404, 'Repo not opened'],
  ['POST', '/api/repos/open', { path: '/nowhere' }, 404, 'Not a repo under the configured roots'],
];

describe('routes for things that do not exist', () => {
  it.each(missing)('%s %s answers %#', async (method, url, payload, status, error) => {
    const res = await app.inject({
      method,
      url,
      ...(payload && { payload }),
    });
    expect({ status: res.statusCode, body: res.json<unknown>() }).toEqual({
      status,
      body: { error },
    });
  });
});
