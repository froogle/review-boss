import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';

import { exec } from '../exec';
import type { Session } from '../session';

const git = (cwd: string, ...args: string[]) =>
  exec(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      cwd,
    },
  ).then((r) => r.stdout.trim());

export interface FixtureRepo {
  path: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
}

export interface FixtureOptions {
  // Extra files committed on main before the PR branches.
  baseFiles?: Record<string, string | Buffer>;
  // Makes the PR's changes in the seed checkout (on the feature branch); defaults to adding feature.ts.
  // Changes are committed with `git add -A`.
  pr?: (seed: string) => void | Promise<void>;
}

// A local clone (`path`) of a bare "origin" with a PR published as refs/pull/<n>/head,
// like GitHub does. main moves on after the PR branched, so base_sha (merge-base) differs
// from the main tip.
export async function makeFixtureRepo(
  dir: string,
  path: string,
  // eslint-disable-next-line unicorn/prefer-options-parameter -- ~25 server tests call it positionally (dir, path, prNumber, opts).
  prNumber = 7,
  opts: FixtureOptions = {},
): Promise<FixtureRepo> {
  const origin = join(dir, 'origin.git');
  const seed = join(dir, 'seed');
  mkdirSync(seed, { recursive: true });
  await git(dir, 'init', '--bare', '-b', 'main', origin);
  await git(seed, 'init', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), 'hello\n');
  const baseFiles = Object.entries(opts.baseFiles ?? {});
  for (const [file, content] of baseFiles) {
    mkdirSync(dirname(join(seed, file)), { recursive: true });
    writeFileSync(join(seed, file), content);
  }
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-m', 'initial');
  const baseSha = await git(seed, 'rev-parse', 'HEAD');

  await git(seed, 'checkout', '-b', 'feature');
  if (opts.pr) await opts.pr(seed);
  else writeFileSync(join(seed, 'feature.ts'), 'export const x = 1;\n');
  await git(seed, 'add', '-A');
  await git(seed, 'commit', '-m', 'feature');
  const headSha = await git(seed, 'rev-parse', 'HEAD');

  await git(seed, 'checkout', 'main');
  writeFileSync(join(seed, 'later.md'), 'later\n');
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-m', 'main moves on');

  await git(seed, 'push', origin, 'main', `feature:refs/pull/${prNumber}/head`);
  await git(dir, 'clone', origin, path);
  return { path, prNumber, baseSha, headSha };
}

export const runGit = git;

// `appDir` for tests that don't look at the version: this review-boss checkout.
export const testAppDir = fileURLToPath(new URL('../..', import.meta.url));

// The part of a Fastify app (or `buildApp`'s result) the helpers below use.
type Injector = Pick<FastifyInstance, 'inject'>;

// Polls GET /api/sessions/:id until creation has finished (status open or failed).
export async function settleSession(app: Injector, id: number): Promise<Session> {
  for (let i = 0; i < 500; i++) {
    const s = (await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json<Session>();
    if (s.status !== 'creating') return s;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`session ${id} still creating`);
}

// POST /api/sessions, then wait for the background creation to finish.
export async function createSessionAndWait(
  app: Injector,
  repo: string,
  pr: string | number,
): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/sessions', payload: { repo, pr } });
  if (res.statusCode !== 200) throw new Error(`POST /api/sessions -> ${res.statusCode}`);
  return settleSession(app, res.json<Session>().id);
}
