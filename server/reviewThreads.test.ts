import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from './app';
import { openDb } from './db';
import type { GhReviewComment } from './github';
import { getReviewThreads, type ReviewThread } from './reviewThreads';
import { fakeGitHub, fakePr } from './testing/fakeGitHub';
import { createSessionAndWait, makeFixtureRepo } from './testing/fixtures';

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

// A GitHub REST pull request review comment, trimmed to the fields we read.
const ghComment = (id: number, rest: Partial<GhReviewComment>): GhReviewComment => ({
  id,
  path: 'feature.ts',
  line: 1,
  start_line: null,
  side: 'RIGHT',
  original_line: 1,
  user: { login: 'alice' },
  body: `comment ${id}`,
  created_at: '2026-11-27T10:00:00Z',
  html_url: `https://github.com/acme/widgets/pull/7#discussion_r${id}`,
  ...rest,
});

async function openSession(comments: GhReviewComment[]) {
  const fixture = await makeFixtureRepo(tmp, join(root, 'widgets'));
  const github = fakeGitHub({ prs: [fakePr({ additions: 1, changedFiles: 1 })] });
  github.comments.set(7, comments);
  const app = buildApp({ home, roots: [root], github });
  await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
  const session = await createSessionAndWait(app, fixture.path, 7);
  return { app, github, id: session.id };
}

describe('GET /api/sessions/:id/review-threads', () => {
  it('fetches the PR review comments from GitHub, grouped into threads', async () => {
    const { app, github, id } = await openSession([
      ghComment(10, { line: 1, body: 'Why export?' }),
      ghComment(11, {
        in_reply_to_id: 10,
        user: { login: 'bob' },
        body: 'So tests can see it',
        created_at: '2026-11-27T11:00:00Z',
      }),
      ghComment(20, { path: 'README.md', line: 3, start_line: 2, side: 'LEFT', body: 'Typo' }),
    ]);

    const res = await app.inject({ method: 'GET', url: `/api/sessions/${id}/review-threads` });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      {
        id: 10,
        path: 'feature.ts',
        line: 1,
        startLine: null,
        side: 'RIGHT',
        outdated: false,
        comments: [
          {
            id: 10,
            author: 'alice',
            body: 'Why export?',
            createdAt: '2026-11-27T10:00:00Z',
            url: 'https://github.com/acme/widgets/pull/7#discussion_r10',
          },
          {
            id: 11,
            author: 'bob',
            body: 'So tests can see it',
            createdAt: '2026-11-27T11:00:00Z',
            url: 'https://github.com/acme/widgets/pull/7#discussion_r11',
          },
        ],
      },
      {
        id: 20,
        path: 'README.md',
        line: 3,
        startLine: 2,
        side: 'LEFT',
        outdated: false,
        comments: [
          {
            id: 20,
            author: 'alice',
            body: 'Typo',
            createdAt: '2026-11-27T10:00:00Z',
            url: 'https://github.com/acme/widgets/pull/7#discussion_r20',
          },
        ],
      },
    ]);
    expect(github.calls.filter((c) => c.op === 'reviewComments')).toEqual([
      { op: 'reviewComments', args: [expect.any(String), 7] },
    ]);
    await app.close();
  });

  it('marks threads whose line no longer exists in the diff as outdated, keeping the original line', async () => {
    const { app, id } = await openSession([ghComment(30, { line: null, original_line: 5 })]);

    const [thread] = (
      await app.inject({ method: 'GET', url: `/api/sessions/${id}/review-threads` })
    ).json<ReviewThread[]>();

    expect(thread).toMatchObject({ id: 30, line: 5, outdated: true });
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
      ghComment(10, {}),
      ghComment(11, { in_reply_to_id: 10 }),
    ]);
    await app.inject({ method: 'GET', url: `/api/sessions/${id}/review-threads` });
    github.comments.set(7, [ghComment(10, { body: 'edited' })]); // reply deleted on GitHub, root edited
    await app.inject({ method: 'GET', url: `/api/sessions/${id}/review-threads` });

    const db = openDb(home);
    const threads = getReviewThreads(db, id);
    db.close();

    expect(threads).toHaveLength(1);
    expect(threads.map((t) => t.comments.map((c) => c.body))).toEqual([['edited']]);
    await app.close();
  });

  it('is empty before anything has been fetched', async () => {
    const { app, id } = await openSession([ghComment(10, {})]);
    const db = openDb(home);
    expect(getReviewThreads(db, id)).toEqual([]);
    db.close();
    await app.close();
  });
});
