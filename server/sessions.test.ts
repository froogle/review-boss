import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from './app';
import { openDb } from './db';
import type { PrSummary } from './github';
import type { Session } from './session';
import { type FakeGitHub, fakeGitHub, fakePr } from './testing/fakeGitHub';
import {
  createSessionAndWait,
  type FixtureRepo,
  makeFixtureRepo,
  runGit,
  settleSession,
  testAppDir,
} from './testing/fixtures';

let tmp: string;
let home: string;
let root: string;
let fixture: FixtureRepo;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-sessions-'));
  home = join(tmp, 'home');
  root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
  fixture = await makeFixtureRepo(tmp, join(root, 'widgets'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const prGitHub = () =>
  fakeGitHub({ prs: [fakePr({ additions: 12, deletions: 3, changedFiles: 2 })] });

async function openApp(github: FakeGitHub = prGitHub()) {
  const app = buildApp({
    appDir: testAppDir,
    home,
    roots: [root],
    github,
    now: () => new Date('2026-11-28T12:00:00.000Z'),
  });
  const res = await app.inject({
    method: 'POST',
    url: '/api/repos/open',
    payload: { path: fixture.path },
  });
  expect(res.statusCode).toBe(200);
  return { app, github };
}

// How each filter becomes gh flags is the adapter's job (github.test.ts); the route validates
// the query and hands GitHub the filters.
describe('GET /api/prs', () => {
  const listPrs = async (query: string) => {
    const { app, github } = await openApp();
    const res = await app.inject({
      method: 'GET',
      url: `/api/prs?repo=${encodeURIComponent(fixture.path)}${query}`,
    });
    await app.close();
    return { res, lists: github.calls.filter((c) => c.op === 'openPrs').map((c) => c.args) };
  };

  it('lists open PRs for the repo from GitHub', async () => {
    const { res, lists } = await listPrs('');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      {
        number: 7,
        title: 'Add feature',
        author: 'octocat',
        additions: 12,
        deletions: 3,
        changedFiles: 2,
        isDraft: false,
      },
    ]);
    expect(lists).toEqual([[fixture.path, {}]]);
  });

  it('passes the chips and search text as filters', async () => {
    const { res, lists } = await listPrs(
      '&mine=true&assigned=true&requested=true&draft=draft&reviewed=no&q=octocat',
    );
    expect(res.statusCode).toBe(200);
    expect(lists).toEqual([
      [
        fixture.path,
        {
          mine: true,
          assigned: true,
          requested: true,
          draft: 'draft',
          reviewed: 'no',
          q: 'octocat',
        },
      ],
    ]);
  });

  it('passes search text through as text, whatever it looks like', async () => {
    const { lists } = await listPrs(`&q=${encodeURIComponent('--repo evil/x')}`);
    expect(lists).toEqual([[fixture.path, { q: '--repo evil/x' }]]);
  });

  it.each(['draft=maybe', 'mine=--repo', 'reviewed=evil', `q=${'x'.repeat(201)}`])(
    '400s on invalid filter %s',
    async (q) => {
      const { res, lists } = await listPrs(`&${q}`);
      expect(res.statusCode).toBe(400);
      expect(lists).toEqual([]);
    },
  );

  it('ignores unknown query keys', async () => {
    const { res, lists } = await listPrs('&flag=--web');
    expect(res.statusCode).toBe(200);
    expect(lists).toEqual([[fixture.path, {}]]);
  });

  it('reports each PR as draft or not', async () => {
    const { res } = await listPrs('');
    expect(res.json<PrSummary[]>()[0]?.isDraft).toBe(false);
  });

  it('404s for a repo that has not been opened', async () => {
    const { app, github } = await openApp();
    const res = await app.inject({
      method: 'GET',
      url: `/api/prs?repo=${encodeURIComponent('/nope')}`,
    });
    expect(res.statusCode).toBe(404);
    expect(github.calls.filter((c) => c.op === 'openPrs')).toEqual([]);
    await app.close();
  });
});

type App = ReturnType<typeof buildApp>;

async function createSession(app: App, pr: string | number) {
  return app.inject({ method: 'POST', url: '/api/sessions', payload: { repo: fixture.path, pr } });
}

const settle = (app: App, id: number) => settleSession(app, id);
const createAndWait = (app: App, pr: string | number) =>
  createSessionAndWait(app, fixture.path, pr);

const STEPS = [
  'Resolving PR',
  'Fetching PR head',
  'Fetching base branch',
  'Computing merge-base',
  'Creating worktree',
];

describe('POST /api/sessions', () => {
  it('returns at once in a creating state with every step pending', async () => {
    const { app } = await openApp();

    const res = await createSession(app, 7);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ prNumber: 7, status: 'creating', error: null });
    expect(res.json<Session>().steps.map((s) => s.label)).toEqual(STEPS);
    await app.close();
  });

  it('fetches the PR head, adds a worktree at that SHA, and stores base/head SHAs', async () => {
    const { app } = await openApp();

    const session = await createAndWait(app, 7);

    const worktree = join(home, 'worktrees', 'widgets-7');
    expect(session).toMatchObject({
      repo: fixture.path,
      prNumber: 7,
      title: 'Add feature',
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      worktreePath: worktree,
      status: 'open',
      createdAt: '2026-11-28T12:00:00.000Z',
      closedAt: null,
      error: null,
      worktreeOk: true,
    });
    expect(session.steps).toEqual(
      STEPS.map((label) => ({
        label,
        status: 'done',
        startedAt: '2026-11-28T12:00:00.000Z',
        finishedAt: '2026-11-28T12:00:00.000Z',
      })),
    );
    expect(await runGit(worktree, 'rev-parse', 'HEAD')).toBe(fixture.headSha);
    expect(existsSync(join(worktree, 'feature.ts'))).toBe(true);
    await app.close();
  });

  it.each([
    ['a PR URL', 'https://github.com/acme/widgets/pull/7'],
    ['a #number', '#7'],
    ['a number string', ' 7 '],
  ])('accepts %s', async (_label, pr) => {
    const { app } = await openApp();
    expect(await createAndWait(app, pr)).toMatchObject({ prNumber: 7, headSha: fixture.headSha });
    await app.close();
  });

  it.each([
    ['a URL for another repo', 'https://github.com/other/thing/pull/7'],
    ['garbage', 'not a pr'],
  ])('rejects %s', async (_label, pr) => {
    const { app } = await openApp();
    const res = await createSession(app, pr);
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('returns the existing open session instead of creating a second one for the same PR', async () => {
    const { app } = await openApp();
    const creating = (await createSession(app, 7)).json<Session>();
    expect((await createSession(app, 7)).json<Session>().id).toBe(creating.id);
    const first = await settle(app, creating.id);
    const second = await createSession(app, 7);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first);
    await app.close();
  });
});

describe('GET /api/sessions', () => {
  it('lists open sessions, which survive a restart and can be resumed by id', async () => {
    const { app } = await openApp();
    const created = await createAndWait(app, 7);
    await app.close();

    const restarted = buildApp({ appDir: testAppDir, home, roots: [root], github: prGitHub() });
    const list = await restarted.inject({ method: 'GET', url: '/api/sessions' });
    expect(list.json()).toEqual([created]);
    const one = await restarted.inject({ method: 'GET', url: `/api/sessions/${created.id}` });
    expect(one.json()).toEqual(created);
    expect((await restarted.inject({ method: 'GET', url: '/api/sessions/999' })).statusCode).toBe(
      404,
    );
    await restarted.close();
  });

  it('links a PR session to the PR on GitHub', async () => {
    const { app } = await openApp();
    const created = await createAndWait(app, 7);
    expect(created.prUrl).toBe('https://github.com/acme/widgets/pull/7');
    await app.close();
  });
});

describe('POST /api/sessions/:id/close', () => {
  it('removes the worktree and marks the session closed', async () => {
    const { app } = await openApp();
    const created = await createAndWait(app, 7);

    const res = await app.inject({ method: 'POST', url: `/api/sessions/${created.id}/close` });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: created.id,
      status: 'closed',
      closedAt: '2026-11-28T12:00:00.000Z',
    });
    expect(existsSync(created.worktreePath)).toBe(false);
    expect((await app.inject({ method: 'GET', url: '/api/sessions' })).json()).toEqual([]);

    // The same PR can be reviewed again in a fresh session.
    const again = await createAndWait(app, 7);
    expect(again).toMatchObject({ status: 'open', worktreePath: created.worktreePath });
    expect(again.id).not.toBe(created.id);
    await app.close();
  });
});

describe('session creation failures', () => {
  it('reports the failing step and its error, and a retry creates a new session', async () => {
    const { app, github } = await openApp();
    github.fail.pr = new Error('gh: HTTP 502');

    const failed = await createAndWait(app, 7);

    expect(failed).toMatchObject({ status: 'failed', error: 'gh: HTTP 502', worktreeOk: false });
    expect(failed.steps.map((s: { status: string }) => s.status)).toEqual([
      'failed',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    expect((await app.inject({ method: 'GET', url: '/api/sessions' })).json()).toEqual([]);

    delete github.fail.pr;
    const retried = await createAndWait(app, 7);
    expect(retried).toMatchObject({ status: 'open', headSha: fixture.headSha });
    expect(retried.id).not.toBe(failed.id);
    await app.close();
  });

  it('fails at "Fetching PR head" when the PR ref is missing on the remote', async () => {
    const { app, github } = await openApp();
    github.prs.set(99, fakePr({ number: 99 }));
    const failed = await createAndWait(app, 99);
    expect(failed.status).toBe('failed');
    expect(failed.steps.find((s) => s.status === 'failed')?.label).toBe('Fetching PR head');
    expect(failed.error).toContain('refs/pull/99/head');
    await app.close();
  });

  it('cleans up the worktree path when "Creating worktree" fails, so a retry succeeds', async () => {
    const { app } = await openApp();
    const worktree = join(home, 'worktrees', 'widgets-7');
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, 'leftover.txt'), 'x');

    const failed = await createAndWait(app, 7);

    expect(failed.status).toBe('failed');
    expect(failed.steps.at(-1)).toMatchObject({ label: 'Creating worktree', status: 'failed' });
    expect(existsSync(worktree)).toBe(false);
    expect(await createAndWait(app, 7)).toMatchObject({ status: 'open', worktreeOk: true });
    await app.close();
  });
});

describe('interrupted creation', () => {
  it('marks a session still creating at startup as failed and removes its half-made worktree', async () => {
    const { app } = await openApp();
    const created = await createAndWait(app, 7);
    await app.close();
    // Simulate the server dying during `git worktree add`: row still creating, checkout without .git.
    const db = openDb(home);
    const steps = created.steps.map((s: object, i: number) =>
      i === 4 ? { ...s, status: 'active', finishedAt: null } : s,
    );
    db.prepare(`UPDATE sessions SET status = 'creating', steps = ? WHERE id = ?`).run(
      JSON.stringify(steps),
      created.id,
    );
    db.close();
    rmSync(join(created.worktreePath, '.git'));

    const restarted = buildApp({ appDir: testAppDir, home, roots: [root], github: prGitHub() });
    const s = (
      await restarted.inject({ method: 'GET', url: `/api/sessions/${created.id}` })
    ).json<Session>();

    expect(s).toMatchObject({ status: 'failed', error: 'Interrupted by a server restart' });
    expect(s.steps.at(-1)).toMatchObject({ label: 'Creating worktree', status: 'failed' });
    expect(existsSync(created.worktreePath)).toBe(false);
    expect(await runGit(fixture.path, 'worktree', 'list', '--porcelain')).not.toContain(
      created.worktreePath,
    );
    expect(await createAndWait(restarted, 7)).toMatchObject({ status: 'open', worktreeOk: true });
    await restarted.close();
  });

  it('flags an open session whose worktree is broken, and closing it cleans up so the PR can be recreated', async () => {
    const { app } = await openApp();
    const created = await createAndWait(app, 7);
    rmSync(join(created.worktreePath, '.git'));

    const s = (
      await app.inject({ method: 'GET', url: `/api/sessions/${created.id}` })
    ).json<unknown>();
    expect(s).toMatchObject({ status: 'open', worktreeOk: false });

    const closed = await app.inject({ method: 'POST', url: `/api/sessions/${created.id}/close` });
    expect(closed.statusCode).toBe(200);
    expect(existsSync(created.worktreePath)).toBe(false);
    expect(await createAndWait(app, 7)).toMatchObject({ status: 'open', worktreeOk: true });
    await app.close();
  });
});
