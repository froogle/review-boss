import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from './app';
import { openDb } from './db';
import { GhPostError, type GhReviewThread, ReplyUnconfirmed } from './github';
import { getReviewThreads, type ReviewThreadList, type ThreadReplyResult } from './reviewThreads';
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

const fetchList = async (app: Awaited<ReturnType<typeof openSession>>['app'], id: number) =>
  (
    await app.inject({ method: 'GET', url: `/api/sessions/${id}/review-threads` })
  ).json<ReviewThreadList>();
const fetchThreads = async (app: Awaited<ReturnType<typeof openSession>>['app'], id: number) =>
  (await fetchList(app, id)).threads;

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
    expect(res.json<ReviewThreadList>().threads).toEqual([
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

describe('threads to answer (#80), with the review threads', () => {
  // The viewer is 'me' (FakeGitHub's default).
  const toAnswer = async (threads: GhReviewThread[]) => {
    const { app, id } = await openSession(threads);
    const list = await fetchList(app, id);
    await app.close();
    return list;
  };
  const ids = (list: ReviewThreadList) => list.toAnswer.map((t) => t.nodeId);

  it('lists your threads, whoever spoke last', async () => {
    const list = await toAnswer([
      fakeThread('PRRT_alone', [comment('10', 'me', 'Rename this')]),
      fakeThread('PRRT_replied', [comment('20', 'me', 'Why?'), comment('21', 'bob', 'Because', 1)]),
      fakeThread('PRRT_last', [
        comment('30', 'me', 'Why?'),
        comment('31', 'bob', 'Because', 1),
        comment('32', 'me', 'OK', 2),
      ]),
      fakeThread('PRRT_theirs', [comment('40', 'bob', 'Note')]),
    ]);
    expect(ids(list)).toEqual(['PRRT_alone', 'PRRT_replied', 'PRRT_last']);
    expect(list.error).toBeNull();
    expect(list.threads).toHaveLength(4);
  });

  it("lists others' threads you commented in when someone spoke after your last comment", async () => {
    const list = await toAnswer([
      fakeThread('PRRT_turn', [
        comment('10', 'bob', 'Hmm'),
        comment('11', 'me', 'Agreed', 1),
        comment('12', 'carol', 'Disagree', 2),
      ]),
      fakeThread('PRRT_author_back', [
        comment('20', 'bob', 'Hmm'),
        comment('21', 'me', 'Why?', 1),
        comment('22', 'me', 'Ping', 2),
        comment('23', 'bob', 'Done', 3),
      ]),
      fakeThread('PRRT_never_spoke', [
        comment('30', 'bob', 'Hmm'),
        comment('31', 'carol', 'Yes', 1),
      ]),
    ]);
    expect(ids(list)).toEqual(['PRRT_turn', 'PRRT_author_back']);
  });

  it("leaves out others' threads where your comment is the newest", async () => {
    const list = await toAnswer([
      fakeThread('PRRT_mine_newest', [
        comment('10', 'bob', 'Hmm'),
        comment('11', 'carol', 'Yes', 1),
        comment('12', 'me', 'Fixed', 2),
      ]),
    ]);
    expect(ids(list)).toEqual([]);
  });

  it('leaves out resolved threads and threads with no node id', async () => {
    const { app, github, id } = await openSession([
      fakeThread('PRRT_resolved', [comment('10', 'me', 'x')], { resolved: true }),
      fakeThread('PRRT_old', [comment('20', 'me', 'y')]),
    ]);
    expect((await fetchList(app, id)).toAnswer.map((t) => t.nodeId)).toEqual(['PRRT_old']);
    // A thread stored before #23 has no node id; only the stored copy can have none.
    const db = openDb(home);
    db.prepare('UPDATE review_comments SET thread_node_id = NULL WHERE session_id = ?').run(id);
    db.close();
    github.fail.reviewThreads = new Error('GitHub is down');
    expect((await fetchList(app, id)).toAnswer).toEqual([]);
    await app.close();
  });

  it('includes outdated threads, marked outdated', async () => {
    const list = await toAnswer([
      fakeThread('PRRT_old', [comment('10', 'me', 'x')], { outdated: true, line: null }),
    ]);
    expect(list.toAnswer.map((t) => [t.nodeId, t.outdated])).toEqual([['PRRT_old', true]]);
  });

  it('uses the last stored threads when the sync fails, with the error', async () => {
    const { app, github, id } = await openSession([
      fakeThread('PRRT_a', [comment('10', 'me', 'x')]),
    ]);
    await fetchList(app, id);
    github.threads.set(7, []);
    github.fail.reviewThreads = new Error('GitHub is down');

    const res = await app.inject({ method: 'GET', url: `/api/sessions/${id}/review-threads` });

    expect(res.statusCode).toBe(200);
    const list = res.json<ReviewThreadList>();
    expect(list.threads.map((t) => t.nodeId)).toEqual(['PRRT_a']);
    expect(list.toAnswer.map((t) => t.nodeId)).toEqual(['PRRT_a']);
    expect(list.error).toBe('GitHub is down');
    await app.close();
  });

  it('returns the threads with none to answer and the error when the viewer fails', async () => {
    const { app, github, id } = await openSession([
      fakeThread('PRRT_a', [comment('10', 'me', 'x')]),
    ]);
    github.fail.viewer = new Error('gh is not logged in');

    const list = await fetchList(app, id);

    expect(list.threads.map((t) => t.nodeId)).toEqual(['PRRT_a']);
    expect(list.toAnswer).toEqual([]);
    expect(list.error).toBe('gh is not logged in');
    await app.close();
  });

  it('compares logins ignoring case', async () => {
    const list = await toAnswer([
      fakeThread('PRRT_mine', [comment('10', 'Me', 'x')]),
      fakeThread('PRRT_turn', [
        comment('20', 'bob', 'Hmm'),
        comment('21', 'ME', 'Hm', 1),
        comment('22', 'bob', '?', 2),
      ]),
      fakeThread('PRRT_newest', [comment('30', 'bob', 'Hmm'), comment('31', 'mE', 'ok', 1)]),
    ]);
    expect(ids(list)).toEqual(['PRRT_mine', 'PRRT_turn']);
  });
});

describe('POST /api/sessions/:id/threads/:nodeId/reply (#81)', () => {
  type App = Awaited<ReturnType<typeof openSession>>['app'];
  const replyTo = (app: App, id: number, nodeId: string, body: unknown) =>
    app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/threads/${nodeId}/reply`,
      payload: { body },
    });
  // The viewer's thread with a reply from bob: bob spoke last, so it has pushback.
  const pushedBack = () =>
    fakeThread('PRRT_1', [comment('10', 'me', 'Rename this'), comment('11', 'bob', 'Why?', 1)]);
  const replies = (github: Awaited<ReturnType<typeof openSession>>['github']) =>
    github.calls.filter((c) => c.op === 'replyToThread').map((c) => c.args);

  it('posts the reply as typed, fetches the threads again and returns the new list', async () => {
    const { app, github, id } = await openSession([pushedBack()]);
    await fetchList(app, id);

    const res = await replyTo(app, id, 'PRRT_1', '  Because `x` clashes.\n');

    expect(res.statusCode).toBe(200);
    expect(replies(github)).toEqual([[expect.any(String), 'PRRT_1', '  Because `x` clashes.\n']]);
    const result = res.json<ThreadReplyResult>();
    expect(result.warning).toBeNull();
    expect(result.error).toBeNull();
    const [thread] = result.toAnswer;
    expect(thread?.comments.map((c) => [c.author, c.body])).toEqual([
      ['me', 'Rename this'],
      ['bob', 'Why?'],
      ['me', '  Because `x` clashes.\n'],
    ]);
    expect(result.threads).toEqual(result.toAnswer);
    const db = openDb(home);
    expect(getReviewThreads(db, id)).toEqual(result.threads);
    db.close();
    await app.close();
  });

  it('refuses a blank reply, sending nothing to GitHub', async () => {
    const { app, github, id } = await openSession([pushedBack()]);
    await fetchList(app, id);
    for (const body of ['', ' \n\t ']) {
      const res = await replyTo(app, id, 'PRRT_1', body);
      expect([res.statusCode, res.json()]).toEqual([400, { error: 'The reply is empty' }]);
    }
    expect(replies(github)).toEqual([]);
    await app.close();
  });

  it('refuses a thread the session does not have, and an unknown session', async () => {
    const { app, github, id } = await openSession([pushedBack()]);
    await fetchList(app, id);

    const unknown = await replyTo(app, id, 'PRRT_other', 'Hi');
    expect([unknown.statusCode, unknown.json()]).toEqual([404, { error: 'No such thread' }]);
    const noSession = await replyTo(app, id + 1, 'PRRT_1', 'Hi');
    expect([noSession.statusCode, noSession.json()]).toEqual([404, { error: 'No such session' }]);
    expect(replies(github)).toEqual([]);
    await app.close();
  });

  it('replies in a stored resolved thread: GitHub decides', async () => {
    const { app, github, id } = await openSession([
      fakeThread('PRRT_done', [comment('10', 'me', 'x')], { resolved: true }),
    ]);
    await fetchList(app, id);
    expect((await replyTo(app, id, 'PRRT_done', 'One more thing')).statusCode).toBe(200);
    expect(replies(github)).toHaveLength(1);
    await app.close();
  });

  it("returns GitHub's message when GitHub refuses the reply", async () => {
    const { app, github, id } = await openSession([pushedBack()]);
    await fetchList(app, id);
    github.fail.replyToThread = new GhPostError('Could not resolve to a node');

    const res = await replyTo(app, id, 'PRRT_1', 'Hi');

    expect([res.statusCode, res.json()]).toEqual([
      502,
      { error: 'GitHub did not post the reply: Could not resolve to a node' },
    ]);
    await app.close();
  });

  it('reports success with the last stored threads and the error when the fetch after the reply fails', async () => {
    const { app, github, id } = await openSession([pushedBack()]);
    const before = await fetchList(app, id);
    github.fail.reviewThreads = new Error('GitHub is down');

    const res = await replyTo(app, id, 'PRRT_1', 'Hi');

    expect(res.statusCode).toBe(200);
    expect(res.json<ThreadReplyResult>()).toEqual({
      ...before,
      error: 'GitHub is down',
      warning: null,
    });
    await app.close();
  });

  it("warns when the reply went into the viewer's pending review", async () => {
    const { app, github, id } = await openSession([pushedBack()]);
    const before = await fetchList(app, id);
    github.replyPending = true;

    const res = await replyTo(app, id, 'PRRT_1', 'Hi');

    expect(res.statusCode).toBe(200);
    expect(res.json<ThreadReplyResult>()).toEqual({
      ...before,
      warning:
        'Your reply went into your pending review on GitHub. It will be published when you submit that review.',
    });
    await app.close();
  });

  it('warns, without refusing, when the reply may have been posted but GitHub gave no readable answer', async () => {
    const { app, github, id } = await openSession([pushedBack()]);
    const before = await fetchList(app, id);
    github.fail.replyToThread = new ReplyUnconfirmed('gh api timed out after 600 s');

    const res = await replyTo(app, id, 'PRRT_1', 'Hi');

    expect(res.statusCode).toBe(200);
    expect(res.json<ThreadReplyResult>()).toEqual({
      ...before,
      warning:
        "The reply may have been posted on GitHub, but GitHub's answer could not be read (gh api timed out after 600 s). Check the thread before sending it again.",
    });
    await app.close();
  });
});

describe('POST /api/sessions/:id/threads/:nodeId/resolve (#82)', () => {
  type App = Awaited<ReturnType<typeof openSession>>['app'];
  const resolve = (app: App, id: number, nodeId: string) =>
    app.inject({ method: 'POST', url: `/api/sessions/${id}/threads/${nodeId}/resolve` });
  const mine = () => fakeThread('PRRT_1', [comment('10', 'me', 'Rename this')]);
  const resolves = (github: Awaited<ReturnType<typeof openSession>>['github']) =>
    github.calls.filter((c) => c.op === 'resolveThread').map((c) => c.args);

  it('resolves the thread, fetches the threads again and returns the list without it', async () => {
    const { app, github, id } = await openSession([
      mine(),
      fakeThread('PRRT_2', [comment('20', 'me', 'And this')]),
    ]);
    await fetchList(app, id);

    const res = await resolve(app, id, 'PRRT_1');

    expect(res.statusCode).toBe(200);
    expect(resolves(github)).toEqual([[expect.any(String), 'PRRT_1']]);
    const result = res.json<ReviewThreadList>();
    expect(result.error).toBeNull();
    expect(result.toAnswer.map((t) => t.nodeId)).toEqual(['PRRT_2']);
    expect(result.threads.map((t) => [t.nodeId, t.resolved])).toEqual([
      ['PRRT_1', true],
      ['PRRT_2', false],
    ]);
    await app.close();
  });

  it('refuses a thread the session does not have, and an unknown session', async () => {
    const { app, github, id } = await openSession([mine()]);
    await fetchList(app, id);

    const unknown = await resolve(app, id, 'PRRT_other');
    expect([unknown.statusCode, unknown.json()]).toEqual([404, { error: 'No such thread' }]);
    const noSession = await resolve(app, id + 1, 'PRRT_1');
    expect([noSession.statusCode, noSession.json()]).toEqual([404, { error: 'No such session' }]);
    expect(resolves(github)).toEqual([]);
    await app.close();
  });

  it("returns GitHub's message when GitHub refuses to resolve", async () => {
    const { app, github, id } = await openSession([mine()]);
    await fetchList(app, id);
    github.fail.resolveThread = new GhPostError('Resource not accessible by integration');

    const res = await resolve(app, id, 'PRRT_1');

    expect([res.statusCode, res.json()]).toEqual([
      502,
      { error: 'GitHub did not resolve the thread: Resource not accessible by integration' },
    ]);
    await app.close();
  });

  it('reports success with the last stored threads and the error when the fetch after resolving fails', async () => {
    const { app, github, id } = await openSession([mine()]);
    const before = await fetchList(app, id);
    github.fail.reviewThreads = new Error('GitHub is down');

    const res = await resolve(app, id, 'PRRT_1');

    expect(res.statusCode).toBe(200);
    expect(res.json<ReviewThreadList>()).toEqual({ ...before, error: 'GitHub is down' });
    expect(resolves(github)).toHaveLength(1);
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
