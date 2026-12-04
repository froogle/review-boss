import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from './app';
import { openDb } from './db';
import type { GhReviewThread } from './github';
import { getReviewThreads, type ReviewThread } from './reviewThreads';
import { fakeComment, fakeGitHub, fakePr, fakeThread } from './testing/fakeGitHub';
import { createSessionAndWait, makeFixtureRepo, testAppDir } from './testing/fixtures';

let tmp: string;
let home: string;
let root: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-threads-'));
  home = join(tmp, 'home');
  root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const comment = (id: string, author: string | null, body: string, minute = 0) =>
  fakeComment(id, author, body, minute);

async function openSession(threads: GhReviewThread[]) {
  const fixture = await makeFixtureRepo(tmp, join(root, 'widgets'));
  const github = fakeGitHub({ prs: [fakePr({ additions: 1, changedFiles: 1 })] });
  github.threads.set(7, threads);
  const app = buildApp({ appDir: testAppDir, home, roots: [root], github });
  await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
  const session = await createSessionAndWait(app, fixture.path, 7);
  return { app, github, id: session.id };
}

const fetchThreads = async (app: Awaited<ReturnType<typeof openSession>>['app'], id: number) =>
  (await app.inject({ method: 'GET', url: `/api/sessions/${id}/review-threads` })).json<
    ReviewThread[]
  >();

describe('GET /api/sessions/:id/review-threads', () => {
  it('fetches the PR review threads from GitHub, with their comments', async () => {
    const { app, github, id } = await openSession([
      fakeThread('PRRT_a', [
        comment('10', 'alice', 'Why export?'),
        comment('11', 'bob', 'So tests can see it', 1),
      ]),
      fakeThread('PRRT_b', [comment('20', 'alice', 'Typo')], {
        path: 'README.md',
        line: 3,
        startLine: 2,
        side: 'LEFT',
        resolved: true,
      }),
    ]);

    const res = await app.inject({ method: 'GET', url: `/api/sessions/${id}/review-threads` });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      {
        id: '10',
        nodeId: 'PRRT_a',
        resolved: false,
        fileLevel: false,
        path: 'feature.ts',
        line: 1,
        startLine: null,
        side: 'RIGHT',
        outdated: false,
        comments: [
          {
            id: '10',
            author: 'alice',
            body: 'Why export?',
            createdAt: '2026-11-27T10:00:00Z',
            url: 'https://github.com/acme/widgets/pull/7#discussion_r10',
          },
          {
            id: '11',
            author: 'bob',
            body: 'So tests can see it',
            createdAt: '2026-11-27T10:01:00Z',
            url: 'https://github.com/acme/widgets/pull/7#discussion_r11',
          },
        ],
      },
      {
        id: '20',
        nodeId: 'PRRT_b',
        resolved: true,
        fileLevel: false,
        path: 'README.md',
        line: 3,
        startLine: 2,
        side: 'LEFT',
        outdated: false,
        comments: [
          {
            id: '20',
            author: 'alice',
            body: 'Typo',
            createdAt: '2026-11-27T10:00:00Z',
            url: 'https://github.com/acme/widgets/pull/7#discussion_r20',
          },
        ],
      },
    ]);
    expect(github.calls.filter((c) => c.op === 'reviewThreads')).toEqual([
      { op: 'reviewThreads', args: [expect.any(String), 7] },
    ]);
    await app.close();
  });

  it('keeps comment ids beyond 2^53 exact, and names a deleted author ghost', async () => {
    const { app, id } = await openSession([
      fakeThread('PRRT_a', [
        comment('9007199254740993', 'alice', 'Root'),
        comment('9007199254740995', null, 'Gone', 1),
      ]),
    ]);
    const [thread] = await fetchThreads(app, id);
    expect(thread?.id).toBe('9007199254740993');
    expect(thread?.comments.map((c) => [c.id, c.author])).toEqual([
      ['9007199254740993', 'alice'],
      ['9007199254740995', 'ghost'],
    ]);
    await app.close();
  });

  it('marks threads GitHub calls outdated, keeping the original lines', async () => {
    const { app, id } = await openSession([
      fakeThread('PRRT_a', [comment('30', 'alice', 'x')], {
        outdated: true,
        line: null,
        startLine: null,
        originalLine: 5,
        originalStartLine: 4,
      }),
    ]);
    const [thread] = await fetchThreads(app, id);
    expect(thread).toMatchObject({ id: '30', line: 5, startLine: 4, outdated: true });
    await app.close();
  });

  it('keeps a comment on a whole file, at line 1 marked file-level', async () => {
    const { app, id } = await openSession([
      fakeThread('PRRT_a', [comment('40', 'alice', 'Split this file')], {
        fileLevel: true,
        line: null,
        originalLine: null,
      }),
    ]);
    const [thread] = await fetchThreads(app, id);
    expect(thread).toMatchObject({ id: '40', line: 1, fileLevel: true, outdated: false });
    await app.close();
  });

  it('404s for an unknown session', async () => {
    const { app } = await openSession([]);
    const res = await app.inject({ method: 'GET', url: '/api/sessions/999/review-threads' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('getReviewThreads (agent context)', () => {
  it('returns the threads as last fetched for the session', async () => {
    const { app, github, id } = await openSession([
      fakeThread('PRRT_a', [comment('10', 'alice', 'x'), comment('11', 'bob', 'y', 1)]),
    ]);
    await fetchThreads(app, id);
    github.threads.set(7, [fakeThread('PRRT_a', [comment('10', 'alice', 'edited')])]); // reply deleted, root edited
    await fetchThreads(app, id);

    const db = openDb(home);
    const threads = getReviewThreads(db, id);
    db.close();

    expect(threads).toHaveLength(1);
    expect(threads.map((t) => t.comments.map((c) => c.body))).toEqual([['edited']]);
    await app.close();
  });

  it('is empty before anything has been fetched', async () => {
    const { app, id } = await openSession([fakeThread('PRRT_a', [comment('10', 'alice', 'x')])]);
    const db = openDb(home);
    expect(getReviewThreads(db, id)).toEqual([]);
    db.close();
    await app.close();
  });
});
