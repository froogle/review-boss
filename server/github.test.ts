import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { openDb } from './db';
import type { Exec } from './exec';
import {
  ghGitHub,
  GhPostError,
  ReplyUnconfirmed,
  type RepoRow,
  type ReviewPayload,
  withSlugCache,
} from './github';
import { isJsonObject, parseJson } from './json';

// The gh adapter's contract: which `gh` commands each operation runs and how it reads their
// output. Everything else in the server is tested against FakeGitHub.

const repo = (): RepoRow => ({ id: 1, path: '/dev/widgets', owner: 'acme', name: 'widgets' });

function stubExec(answer: (args: string[]) => unknown) {
  const calls: { args: string[]; cwd: string | undefined }[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    expect(cmd).toBe('gh');
    calls.push({ args, cwd: opts?.cwd });
    const out = answer(args);
    if (out instanceof Error) throw out;
    return { stdout: JSON.stringify(out), stderr: '' };
  };
  return { exec, calls };
}

const ghPr = {
  number: 7,
  title: 'Add feature',
  author: { login: 'octocat' },
  additions: 12,
  deletions: 3,
  changedFiles: 2,
  isDraft: false,
};

// A gh that answers `gh api graphql --input <file>` by the operation named at the start of
// the file's query, and records each operation with its variables.
function stubGraphql(answer: (op: string, variables: unknown) => unknown) {
  const ops: { op: string; variables: unknown }[] = [];
  const { exec, calls } = stubExec((args) => {
    expect(args.slice(0, 3)).toEqual(['api', 'graphql', '--input']);
    const request = parseJson(readFileSync(args[3] ?? '', 'utf8'));
    if (!isJsonObject(request) || typeof request['query'] !== 'string')
      throw new Error('not a GraphQL request');
    const op = /^(?:query|mutation) (\w+)/.exec(request['query'])?.[1] ?? '?';
    ops.push({ op, variables: request['variables'] });
    return answer(op, request['variables']);
  });
  return { exec, calls, ops, names: () => ops.map((o) => o.op) };
}

// How gh fails when GitHub answers a GraphQL request with errors: the body on stdout, exit 1.
const graphqlFailure = (...messages: string[]) =>
  Object.assign(new Error('Command failed: gh api graphql'), {
    stdout: JSON.stringify({
      data: null,
      errors: messages.map((message) => ({ type: 'UNPROCESSABLE', message })),
    }),
    stderr: `gh: ${messages.join('\n')}\n`,
  });

describe('ghGitHub', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'review-boss-github-'));

  it('asks gh for the slug only when the row has none', async () => {
    const { exec, calls } = stubExec(() => ({ owner: { login: 'acme' }, name: 'widgets' }));
    const gh = ghGitHub(exec, tmp);
    expect(await gh.slug(repo())).toBe('acme/widgets');
    expect(calls).toEqual([]);
    expect(await gh.slug({ ...repo(), owner: null, name: null })).toBe('acme/widgets');
    expect(calls).toEqual([
      { args: ['repo', 'view', '--json', 'owner,name'], cwd: '/dev/widgets' },
    ]);
  });

  it('rejects gh output that is not the shape it asked for', async () => {
    const answers: unknown[] = [
      [ghPr],
      { ...ghPr, title: 7 },
      { ...ghPr, additions: '12' },
      { ...ghPr, isDraft: 'no' },
    ];
    for (const answer of answers) {
      const { exec } = stubExec(() => answer);
      await expect(ghGitHub(exec, tmp).pr(repo(), 7)).rejects.toThrow(/^Unexpected output from gh/);
    }
    const { exec } = stubExec(() => ({ prs: [ghPr] }));
    await expect(ghGitHub(exec, tmp).openPrs(repo(), {})).rejects.toThrow(
      'Unexpected output from gh: expected an array',
    );
  });

  it('views a PR with every field the review uses', async () => {
    const { exec, calls } = stubExec(() => ({
      ...ghPr,
      baseRefName: 'main',
      headRefOid: 'f'.repeat(40),
      body: null,
      closingIssuesReferences: [
        { number: 3, url: 'https://github.com/acme/widgets/issues/3', extra: 1 },
      ],
    }));
    const pr = await ghGitHub(exec, tmp).pr(repo(), 7);
    expect(pr).toEqual({
      number: 7,
      title: 'Add feature',
      author: 'octocat',
      additions: 12,
      deletions: 3,
      changedFiles: 2,
      isDraft: false,
      baseRefName: 'main',
      headSha: 'f'.repeat(40),
      body: '',
      closingIssues: [{ number: 3, url: 'https://github.com/acme/widgets/issues/3' }],
    });
    expect(calls[0]?.args).toEqual([
      'pr',
      'view',
      '7',
      '--repo',
      'acme/widgets',
      '--json',
      'number,title,author,additions,deletions,changedFiles,isDraft,baseRefName,headRefOid,body,closingIssuesReferences',
    ]);
  });

  it('views an issue by URL', async () => {
    const { exec, calls } = stubExec(() => ({ title: 'Log in', body: 'With a password.' }));
    expect(
      await ghGitHub(exec, tmp).issue(repo(), 'https://github.com/acme/widgets/issues/3'),
    ).toEqual({ title: 'Log in', body: 'With a password.' });
    expect(calls[0]?.args).toEqual([
      'issue',
      'view',
      'https://github.com/acme/widgets/issues/3',
      '--json',
      'title,body',
    ]);
  });

  describe('review threads', () => {
    // GitHub's review threads in GraphQL's shape: a current thread with a reply by a deleted user,
    // and an outdated thread. Comment ids are beyond 2^53: they must stay text.
    // A published comment, unless `over` says otherwise.
    const ghThreadComment = (
      id: string,
      login: string | null,
      body: string,
      over: Record<string, unknown> = {},
    ) => ({
      fullDatabaseId: id,
      author: login === null ? null : { login },
      body,
      createdAt: '2026-11-27T10:00:00Z',
      publishedAt: '2026-11-27T10:00:00Z',
      state: 'SUBMITTED',
      url: `https://github.com/acme/widgets/pull/7#discussion_r${id}`,
      ...over,
    });
    const page = (nodes: unknown[], hasNextPage = false, endCursor: string | null = null) => ({
      pageInfo: { hasNextPage, endCursor },
      nodes,
    });
    const ghThread = (over: Record<string, unknown> = {}) => ({
      id: 'PRRT_1',
      isResolved: false,
      isOutdated: false,
      subjectType: 'LINE',
      path: 'feature.ts',
      line: 4,
      startLine: 2,
      originalLine: 4,
      originalStartLine: 2,
      diffSide: 'RIGHT',
      comments: page([
        ghThreadComment('9007199254740993', 'octocat', 'Is this needed?'),
        ghThreadComment('9007199254740995', null, 'Yes.'),
      ]),
      ...over,
    });
    const threadsPage = (threads: ReturnType<typeof page>) => ({
      data: { repository: { pullRequest: { reviewThreads: threads } } },
    });

    it('reads each thread with its node id, resolved state, lines and comments, ids as text', async () => {
      const outdated = ghThread({
        id: 'PRRT_2',
        isResolved: true,
        isOutdated: true,
        line: null,
        startLine: null,
        originalLine: 9,
        originalStartLine: null,
        diffSide: 'LEFT',
        comments: page([ghThreadComment('12', 'me', 'Old point')]),
      });
      const { exec, ops } = stubGraphql(() => threadsPage(page([ghThread(), outdated])));

      expect(await ghGitHub(exec, tmp).reviewThreads(repo(), 7)).toEqual([
        {
          nodeId: 'PRRT_1',
          resolved: false,
          outdated: false,
          fileLevel: false,
          path: 'feature.ts',
          line: 4,
          startLine: 2,
          originalLine: 4,
          originalStartLine: 2,
          side: 'RIGHT',
          comments: [
            {
              id: '9007199254740993',
              author: 'octocat',
              body: 'Is this needed?',
              createdAt: '2026-11-27T10:00:00Z',
              url: 'https://github.com/acme/widgets/pull/7#discussion_r9007199254740993',
            },
            {
              id: '9007199254740995',
              author: null,
              body: 'Yes.',
              createdAt: '2026-11-27T10:00:00Z',
              url: 'https://github.com/acme/widgets/pull/7#discussion_r9007199254740995',
            },
          ],
        },
        expect.objectContaining({
          nodeId: 'PRRT_2',
          resolved: true,
          outdated: true,
          line: null,
          startLine: null,
          originalLine: 9,
          originalStartLine: null,
          side: 'LEFT',
        }),
      ]);
      expect(ops).toEqual([
        {
          op: 'ReviewThreads',
          variables: { owner: 'acme', name: 'widgets', number: 7, after: null },
        },
      ]);
    });

    it('reads a comment on a whole file (no line at all)', async () => {
      const file = ghThread({
        subjectType: 'FILE',
        line: null,
        startLine: null,
        originalLine: null,
        originalStartLine: null,
      });
      const { exec } = stubGraphql(() => threadsPage(page([file])));
      const [thread] = await ghGitHub(exec, tmp).reviewThreads(repo(), 7);
      expect(thread).toMatchObject({
        fileLevel: true,
        outdated: false,
        line: null,
        originalLine: null,
      });
    });

    it('reads every page of threads, and a PR with none', async () => {
      const { exec, ops } = stubGraphql((_, variables) =>
        threadsPage(
          isJsonObject(variables) && variables['after'] === 'c1'
            ? page([ghThread({ id: 'PRRT_2' })])
            : page([ghThread()], true, 'c1'),
        ),
      );
      const threads = await ghGitHub(exec, tmp).reviewThreads(repo(), 7);
      expect(threads.map((t) => t.nodeId)).toEqual(['PRRT_1', 'PRRT_2']);
      expect(ops.map((o) => isJsonObject(o.variables) && o.variables['after'])).toEqual([
        null,
        'c1',
      ]);

      // An empty page has no end cursor.
      const empty = stubGraphql(() => threadsPage(page([])));
      expect(await ghGitHub(empty.exec, tmp).reviewThreads(repo(), 7)).toEqual([]);
    });

    it('reads every page of a long thread, so its newest comment is there', async () => {
      const long = ghThread({
        comments: page([ghThreadComment('1', 'me', 'First')], true, 'k1'),
      });
      const { exec, ops } = stubGraphql((op, variables) => {
        if (op === 'ReviewThreads') return threadsPage(page([long]));
        const after = isJsonObject(variables) ? variables['after'] : null;
        const comments =
          after === 'k1'
            ? page([ghThreadComment('2', 'octocat', 'Second')], true, 'k2')
            : page([ghThreadComment('3', 'octocat', 'Newest')]);
        return { data: { node: { comments } } };
      });
      const [thread] = await ghGitHub(exec, tmp).reviewThreads(repo(), 7);
      expect(thread?.comments.map((c) => c.body)).toEqual(['First', 'Second', 'Newest']);
      expect(ops.slice(1)).toEqual([
        { op: 'ThreadComments', variables: { id: 'PRRT_1', after: 'k1' } },
        { op: 'ThreadComments', variables: { id: 'PRRT_1', after: 'k2' } },
      ]);
    });

    it('rejects a thread with a mistyped field or a comment without an id', async () => {
      const side = stubGraphql(() => threadsPage(page([ghThread({ diffSide: 'BOTH' })])));
      await expect(ghGitHub(side.exec, tmp).reviewThreads(repo(), 7)).rejects.toThrow(
        'Unexpected output from gh: diffSide is not LEFT or RIGHT',
      );
      const noId = stubGraphql(() =>
        threadsPage(
          page([
            ghThread({
              comments: page([{ ...ghThreadComment('1', 'me', 'x'), fullDatabaseId: null }]),
            }),
          ]),
        ),
      );
      await expect(ghGitHub(noId.exec, tmp).reviewThreads(repo(), 7)).rejects.toThrow(
        'Unexpected output from gh: fullDatabaseId is not text',
      );
    });

    it('orders comments by when they were published: a reply added to a pending review comes when it was submitted', async () => {
      const thread = ghThread({
        comments: page([
          ghThreadComment('1', 'me', 'Rename', {
            createdAt: '2026-11-27T10:00:00Z',
            publishedAt: '2026-11-27T10:00:00Z',
          }),
          // Added to octocat's pending review at 10:01, submitted at 10:05.
          ghThreadComment('2', 'octocat', 'No', {
            createdAt: '2026-11-27T10:01:00Z',
            publishedAt: '2026-11-27T10:05:00Z',
          }),
          ghThreadComment('3', 'me', 'Please', {
            createdAt: '2026-11-27T10:02:00Z',
            publishedAt: '2026-11-27T10:02:00Z',
          }),
        ]),
      });
      const { exec } = stubGraphql(() => threadsPage(page([thread])));
      const [read] = await ghGitHub(exec, tmp).reviewThreads(repo(), 7);
      expect(read?.comments.map((c) => [c.id, c.createdAt])).toEqual([
        ['1', '2026-11-27T10:00:00Z'],
        ['3', '2026-11-27T10:02:00Z'],
        ['2', '2026-11-27T10:05:00Z'],
      ]);
    });

    it('leaves out pending comments (not yet published), and a thread with nothing else', async () => {
      const pending = { state: 'PENDING', publishedAt: null };
      const { exec } = stubGraphql(() =>
        threadsPage(
          page([
            ghThread({
              comments: page([
                ghThreadComment('1', 'me', 'Rename'),
                ghThreadComment('2', 'octocat', 'No'),
                ghThreadComment('3', 'me', 'Draft reply', pending),
              ]),
            }),
            ghThread({
              id: 'PRRT_2',
              comments: page([ghThreadComment('4', 'me', 'Unsent', pending)]),
            }),
          ]),
        ),
      );
      const threads = await ghGitHub(exec, tmp).reviewThreads(repo(), 7);
      expect(threads.map((t) => [t.nodeId, t.comments.map((c) => c.id)])).toEqual([
        ['PRRT_1', ['1', '2']],
      ]);
    });

    it('leaves out a pending comment on a later page of a thread', async () => {
      const pending = { state: 'PENDING', publishedAt: null };
      const long = ghThread({ comments: page([ghThreadComment('1', 'me', 'First')], true, 'k1') });
      const later = page([
        ghThreadComment('2', 'octocat', 'Second'),
        ghThreadComment('3', 'me', 'Draft reply', pending),
      ]);
      const { exec } = stubGraphql((op) =>
        op === 'ReviewThreads'
          ? threadsPage(page([long]))
          : { data: { node: { comments: later } } },
      );
      const [thread] = await ghGitHub(exec, tmp).reviewThreads(repo(), 7);
      expect(thread?.comments.map((c) => c.id)).toEqual(['1', '2']);
    });

    it("fails with GitHub's message when the query fails", async () => {
      const { exec } = stubGraphql(() => graphqlFailure('Could not resolve to a PullRequest'));
      await expect(ghGitHub(exec, tmp).reviewThreads(repo(), 7)).rejects.toThrow(
        'Could not resolve to a PullRequest',
      );
    });
  });
  describe('posting a review', () => {
    // GitHub's answers to a post that goes through; each new thread's comment gets the next id.
    // Ids are beyond 2^53, where a JS number would round them: they must stay text throughout.
    function github() {
      let comment = 9_007_199_254_741_001n;
      return (op: string): unknown => {
        if (op === 'PullRequestId')
          return { data: { repository: { pullRequest: { id: 'PR_7' } } } };
        if (op === 'CreateReview')
          return { data: { addPullRequestReview: { pullRequestReview: { id: 'PRR_1' } } } };
        if (op === 'AddThread') {
          const nodes = [{ fullDatabaseId: String(comment++) }];
          return { data: { addPullRequestReviewThread: { thread: { comments: { nodes } } } } };
        }
        if (op === 'AddReply') {
          const reply = { comment: { fullDatabaseId: String(comment++) } };
          return { data: { addPullRequestReviewThreadReply: reply } };
        }
        if (op === 'SubmitReview') {
          const pullRequestReview = {
            fullDatabaseId: '9007199254740993',
            url: 'https://github.com/acme/widgets/pull/7#pullrequestreview-9007199254740993',
          };
          return { data: { submitPullRequestReview: { pullRequestReview } } };
        }
        if (op === 'DeleteReview')
          return { data: { deletePullRequestReview: { clientMutationId: null } } };
        throw new Error(`unexpected operation ${op}`);
      };
    }
    // GitHub's answers, except that `failing` fails with `error`.
    const failAt = (failing: string, error: Error) => {
      const answer = github();
      return (op: string) => (op === failing ? error : answer(op));
    };
    const review = (
      threads: ReviewPayload['threads'] = [],
      replies: ReviewPayload['replies'] = [],
    ): ReviewPayload => ({
      commitSha: 'abc123',
      event: 'REQUEST_CHANGES',
      body: 'Needs work',
      threads,
      replies,
    });
    // Follow-ups: replies in existing threads, each by its thread's node id.
    const replies = [
      { threadNodeId: 'PRRT_1', body: 'Fair point, ignore this.' },
      { threadNodeId: 'PRRT_2', body: '@notes.md "still" needed\n\n`x`' },
    ];
    const threads = [
      { path: 'a.ts', startLine: 4, line: 4, body: 'One line' },
      // User text goes in the request file as it is: gh never reads it as @file or a number.
      { path: 'src/b.ts', startLine: 2, line: 5, body: '@notes.md "quoted" 123' },
    ];
    const post = (exec: Exec, dir: string, payload = review(threads)) =>
      ghGitHub(exec, join(tmp, dir)).postReview(repo(), 7, payload);
    const removed = (dir: string) =>
      expect(existsSync(join(tmp, dir)) && readdirSync(join(tmp, dir))).toEqual([]);

    it('creates a pending review, adds each thread, then submits it, and returns their ids', async () => {
      const { exec, calls, ops } = stubGraphql(github());

      const posted = await post(exec, 'graphql-post');

      expect(ops).toEqual([
        { op: 'PullRequestId', variables: { owner: 'acme', name: 'widgets', number: 7 } },
        // no event: the review stays pending until it is submitted
        {
          op: 'CreateReview',
          variables: { input: { pullRequestId: 'PR_7', commitOID: 'abc123' } },
        },
        {
          op: 'AddThread',
          variables: {
            input: {
              pullRequestReviewId: 'PRR_1',
              path: 'a.ts',
              line: 4,
              side: 'RIGHT',
              body: 'One line',
            },
          },
        },
        {
          op: 'AddThread',
          variables: {
            input: {
              pullRequestReviewId: 'PRR_1',
              path: 'src/b.ts',
              line: 5,
              side: 'RIGHT',
              startLine: 2,
              startSide: 'RIGHT',
              body: '@notes.md "quoted" 123',
            },
          },
        },
        {
          op: 'SubmitReview',
          variables: {
            input: { pullRequestReviewId: 'PRR_1', event: 'REQUEST_CHANGES', body: 'Needs work' },
          },
        },
      ]);
      expect(posted).toEqual({
        id: '9007199254740993',
        url: 'https://github.com/acme/widgets/pull/7#pullrequestreview-9007199254740993',
        comments: [{ id: '9007199254741001' }, { id: '9007199254741002' }],
        replies: [],
      });
      expect(calls.every((c) => c.cwd === '/dev/widgets')).toBe(true);
      removed('graphql-post');
    });

    it('submits a review without inline comments straight after creating it', async () => {
      const { exec, names } = stubGraphql(github());
      expect((await post(exec, 'no-threads', review())).comments).toEqual([]);
      expect(names()).toEqual(['PullRequestId', 'CreateReview', 'SubmitReview']);
    });

    it("deletes the pending review when a thread fails, with GitHub's message", async () => {
      const { exec, ops, names } = stubGraphql(
        failAt('AddThread', graphqlFailure('Line could not be resolved', 'Path is invalid')),
      );

      const posting = post(exec, 'thread-fails');

      await expect(posting).rejects.toThrow(GhPostError);
      await expect(posting).rejects.toThrow(/^Line could not be resolved; Path is invalid$/);
      expect(names()).toEqual(['PullRequestId', 'CreateReview', 'AddThread', 'DeleteReview']);
      expect(ops.at(-1)?.variables).toEqual({ input: { pullRequestReviewId: 'PRR_1' } });
      removed('thread-fails');
    });

    it("deletes the pending review when the submit fails, with GitHub's message", async () => {
      const { exec, names } = stubGraphql(
        failAt('SubmitReview', graphqlFailure('Can not approve your own pull request')),
      );

      await expect(post(exec, 'submit-fails')).rejects.toThrow(
        /^Can not approve your own pull request$/,
      );
      expect(names().slice(-2)).toEqual(['SubmitReview', 'DeleteReview']);
    });

    it('adds each reply to its thread after the new threads, then submits, and returns both sets of ids', async () => {
      const { exec, ops } = stubGraphql(github());

      const posted = await post(exec, 'replies', review(threads.slice(0, 1), replies));

      expect(ops.map((o) => o.op)).toEqual([
        'PullRequestId',
        'CreateReview',
        'AddThread',
        'AddReply',
        'AddReply',
        'SubmitReview',
      ]);
      expect(ops.filter((o) => o.op === 'AddReply').map((o) => o.variables)).toEqual([
        {
          input: {
            pullRequestReviewId: 'PRR_1',
            pullRequestReviewThreadId: 'PRRT_1',
            body: 'Fair point, ignore this.',
          },
        },
        {
          input: {
            pullRequestReviewId: 'PRR_1',
            pullRequestReviewThreadId: 'PRRT_2',
            body: '@notes.md "still" needed\n\n`x`',
          },
        },
      ]);
      expect(posted.comments).toEqual([{ id: '9007199254741001' }]);
      expect(posted.replies).toEqual([{ id: '9007199254741002' }, { id: '9007199254741003' }]);
      removed('replies');
    });

    it('posts a review of replies only', async () => {
      const { exec, names } = stubGraphql(github());
      const posted = await post(exec, 'replies-only', review([], replies.slice(0, 1)));
      expect(names()).toEqual(['PullRequestId', 'CreateReview', 'AddReply', 'SubmitReview']);
      expect(posted).toMatchObject({ comments: [], replies: [{ id: '9007199254741001' }] });
    });

    it("deletes the pending review when a reply fails, with GitHub's message, and never submits", async () => {
      const answer = github();
      let n = 0;
      const { exec, ops, names } = stubGraphql((op) =>
        op === 'AddReply' && ++n === 2 ? graphqlFailure('Could not resolve to a node') : answer(op),
      );

      await expect(post(exec, 'reply-fails', review(threads, replies))).rejects.toThrow(
        /^Could not resolve to a node$/,
      );
      expect(names()).toEqual([
        'PullRequestId',
        'CreateReview',
        'AddThread',
        'AddThread',
        'AddReply',
        'AddReply',
        'DeleteReview',
      ]);
      expect(ops.at(-1)?.variables).toEqual({ input: { pullRequestReviewId: 'PRR_1' } });
    });

    it("deletes the pending review when a reply's id can't be read", async () => {
      const answer = github();
      const { exec, names } = stubGraphql((op) =>
        op === 'AddReply'
          ? { data: { addPullRequestReviewThreadReply: { comment: {} } } }
          : answer(op),
      );

      await expect(post(exec, 'reply-unreadable', review([], replies))).rejects.toThrow(
        GhPostError,
      );
      expect(names()).toEqual(['PullRequestId', 'CreateReview', 'AddReply', 'DeleteReview']);
    });

    it('deletes a review of replies only when GitHub refuses its submit (an empty summary, say)', async () => {
      const { exec, names } = stubGraphql(
        failAt('SubmitReview', graphqlFailure('Body can not be blank')),
      );
      const blank = { ...review([], replies.slice(0, 1)), event: 'COMMENT', body: '' };

      await expect(post(exec, 'replies-blank', blank)).rejects.toThrow(/^Body can not be blank$/);
      expect(names()).toEqual([
        'PullRequestId',
        'CreateReview',
        'AddReply',
        'SubmitReview',
        'DeleteReview',
      ]);
    });

    it("deletes nothing when the review can't be created (the user's own pending review stays)", async () => {
      const { exec, names } = stubGraphql(
        failAt(
          'CreateReview',
          graphqlFailure('User can only have one pending review per pull request'),
        ),
      );

      await expect(post(exec, 'create-fails')).rejects.toThrow(
        /^User can only have one pending review per pull request$/,
      );
      expect(names()).toEqual(['PullRequestId', 'CreateReview']);
    });

    it('says the review may still be on GitHub when deleting it fails too', async () => {
      const answer = failAt('SubmitReview', graphqlFailure('Something went wrong'));
      const { exec } = stubGraphql((op) =>
        op === 'DeleteReview' ? graphqlFailure('Can not delete a submitted review') : answer(op),
      );

      await expect(post(exec, 'delete-fails')).rejects.toThrow(
        'Something went wrong (the review could not be removed and may still be on GitHub, pending or submitted: Can not delete a submitted review)',
      );
    });

    it("says a pending review may be left when the created review's id can't be read", async () => {
      const answer = github();
      const { exec, names } = stubGraphql((op) =>
        op === 'CreateReview' ? { data: { addPullRequestReview: null } } : answer(op),
      );

      await expect(post(exec, 'create-unreadable')).rejects.toThrow(
        /^Unexpected output from gh: .* \(a pending review may have been left on GitHub\)$/,
      );
      expect(names()).toEqual(['PullRequestId', 'CreateReview']);
    });

    it("falls back to gh's stderr, then to the error, when stdout has no GitHub error", async () => {
      const stderrOnly = Object.assign(new Error('exit 1'), {
        stdout: '',
        stderr: 'error connecting to api.github.com\n',
      });
      const { exec } = stubGraphql(failAt('AddThread', stderrOnly));
      await expect(post(exec, 'stderr-only')).rejects.toThrow(
        /^error connecting to api.github.com$/,
      );

      const { exec: timedOut } = stubGraphql(
        failAt('PullRequestId', new Error('gh api timed out after 600 s')),
      );
      await expect(post(timedOut, 'timed-out')).rejects.toThrow(/^gh api timed out after 600 s$/);
      removed('stderr-only');
      removed('timed-out');
    });

    it("reads GitHub's REST-style error (message and errors[]) from stdout too", async () => {
      // e.g. an auth failure on the GraphQL endpoint answers in this shape
      const entry = { resource: 'PullRequestReview', field: 'event', code: 'invalid' };
      const restError = Object.assign(new Error('exit 1'), {
        stdout: JSON.stringify({
          message: 'Validation Failed',
          errors: ['First problem', { message: 'Second problem' }, entry],
          documentation_url: 'https://docs.github.com/graphql',
        }),
        stderr: 'gh: Validation Failed (HTTP 422)\n',
      });
      const { exec } = stubGraphql(failAt('PullRequestId', restError));

      await expect(post(exec, 'rest-error')).rejects.toThrow(
        `Validation Failed: First problem; Second problem; ${JSON.stringify(entry)}`,
      );
    });
  });

  describe('replyToThread', () => {
    const replied = (state: unknown = 'SUBMITTED') => ({
      data: {
        addPullRequestReviewThreadReply: {
          comment: {
            fullDatabaseId: '9007199254741001',
            url: 'https://github.com/acme/widgets/pull/7#discussion_r9007199254741001',
            state,
          },
        },
      },
    });
    const reply = (exec: Exec, dir: string) =>
      ghGitHub(exec, join(tmp, dir)).replyToThread(repo(), 'PRRT_1', '@notes.md "quoted" 123');
    const removed = (dir: string) =>
      expect(existsSync(join(tmp, dir)) && readdirSync(join(tmp, dir))).toEqual([]);

    it('replies in the thread with no review, through the request file, and reads back the id and url', async () => {
      const { exec, calls, ops } = stubGraphql(() => replied());

      expect(await reply(exec, 'reply')).toEqual({
        id: '9007199254741001',
        url: 'https://github.com/acme/widgets/pull/7#discussion_r9007199254741001',
        pending: false,
      });
      expect(ops).toEqual([
        {
          op: 'ReplyToThread',
          variables: {
            input: { pullRequestReviewThreadId: 'PRRT_1', body: '@notes.md "quoted" 123' },
          },
        },
      ]);
      expect(calls.map((c) => c.cwd)).toEqual(['/dev/widgets']);
      removed('reply');
    });

    it("says so when GitHub put the reply into the viewer's pending review", async () => {
      const { exec } = stubGraphql(() => replied('PENDING'));
      expect((await reply(exec, 'reply-pending')).pending).toBe(true);
    });

    it("reports GitHub's refusal with its message, else gh's stderr", async () => {
      const refused = reply(
        stubGraphql(() => graphqlFailure('Could not resolve to a node', 'Something else')).exec,
        'reply-refused',
      );
      await expect(refused).rejects.toThrow(GhPostError);
      await expect(refused).rejects.toThrow(/^Could not resolve to a node; Something else$/);

      const stderrOnly = Object.assign(new Error('exit 1'), {
        stdout: '',
        stderr: 'error connecting to api.github.com\n',
      });
      const offline = reply(stubGraphql(() => stderrOnly).exec, 'reply-offline');
      await expect(offline).rejects.toThrow(GhPostError);
      await expect(offline).rejects.toThrow(/^error connecting to api.github.com$/);
      removed('reply-refused');
      removed('reply-offline');
    });

    // Once gh has run without failing (or was cut off), GitHub may have posted the reply: the
    // caller must not offer to send it again as if it had been refused.
    it('reports a reply it cannot confirm when gh ran but its answer cannot be read', async () => {
      const unreadable: unknown[] = [
        { data: { addPullRequestReviewThreadReply: { comment: null } } },
        replied(null), // no state: not taken as published
        { data: null },
      ];
      for (const [i, answer] of unreadable.entries()) {
        const replying = reply(stubExec(() => answer).exec, `reply-unreadable-${i}`);
        await expect(replying).rejects.toThrow(ReplyUnconfirmed);
        await expect(replying).rejects.toThrow(/^Unexpected output from gh: /);
      }
      const notJson: Exec = async () => ({ stdout: 'Bad gateway', stderr: '' });
      await expect(reply(notJson, 'reply-not-json')).rejects.toThrow(ReplyUnconfirmed);

      const timedOut = reply(
        stubGraphql(() => new Error('gh api timed out after 600 s')).exec,
        'reply-timed-out',
      );
      await expect(timedOut).rejects.toThrow(ReplyUnconfirmed);
      await expect(timedOut).rejects.toThrow(/^gh api timed out after 600 s$/);
    });
  });

  describe('resolveThread', () => {
    const resolvedAnswer = (thread: unknown) => ({
      data: { resolveReviewThread: { thread } },
    });
    const resolve = (exec: Exec, dir: string) =>
      ghGitHub(exec, join(tmp, dir)).resolveThread(repo(), 'PRRT_1');
    const removed = (dir: string) =>
      expect(existsSync(join(tmp, dir)) && readdirSync(join(tmp, dir))).toEqual([]);

    it('resolves the thread through the request file', async () => {
      const { exec, calls, ops } = stubGraphql(() => resolvedAnswer({ isResolved: true }));

      await resolve(exec, 'resolve');
      expect(ops).toEqual([{ op: 'ResolveThread', variables: { input: { threadId: 'PRRT_1' } } }]);
      expect(calls.map((c) => c.cwd)).toEqual(['/dev/widgets']);
      removed('resolve');
    });

    it("reports GitHub's refusal with its message, else gh's stderr", async () => {
      const refused = resolve(
        stubGraphql(() => graphqlFailure('Resource not accessible by integration', 'Other')).exec,
        'resolve-refused',
      );
      await expect(refused).rejects.toThrow(GhPostError);
      await expect(refused).rejects.toThrow(/^Resource not accessible by integration; Other$/);

      const stderrOnly = Object.assign(new Error('exit 1'), {
        stdout: '',
        stderr: 'error connecting to api.github.com\n',
      });
      const offline = resolve(stubGraphql(() => stderrOnly).exec, 'resolve-offline');
      await expect(offline).rejects.toThrow(GhPostError);
      await expect(offline).rejects.toThrow(/^error connecting to api.github.com$/);
      removed('resolve-refused');
      removed('resolve-offline');
    });

    // Resolving again is harmless (ADR 0005), so an answer that doesn't show the thread resolved
    // is a failure the user can retry, not a may-have-happened.
    it('fails when the answer does not show the thread resolved', async () => {
      const unconfirmed: unknown[] = [
        resolvedAnswer(null),
        resolvedAnswer({ isResolved: false }),
        resolvedAnswer({}),
        { data: null },
      ];
      for (const [i, answer] of unconfirmed.entries()) {
        const resolving = resolve(stubExec(() => answer).exec, `resolve-unconfirmed-${i}`);
        await expect(resolving).rejects.toThrow(GhPostError);
      }
      const timedOut = resolve(
        stubGraphql(() => new Error('gh api timed out after 600 s')).exec,
        'resolve-timed-out',
      );
      await expect(timedOut).rejects.toThrow(GhPostError);
      await expect(timedOut).rejects.toThrow(/^gh api timed out after 600 s$/);
    });
  });

  it("learns the viewer's login from gh api user", async () => {
    const { exec, calls } = stubExec(() => ({ login: 'me', id: 1 }));
    expect(await ghGitHub(exec, tmp).viewer(repo())).toBe('me');
    expect(calls).toEqual([{ args: ['api', 'user'], cwd: '/dev/widgets' }]);
  });

  describe('open PRs', () => {
    const listArgs = async (filters: Parameters<ReturnType<typeof ghGitHub>['openPrs']>[1]) => {
      const { exec, calls } = stubExec(() => [ghPr]);
      const prs = await ghGitHub(exec, tmp).openPrs(repo(), filters);
      const call = calls[0];
      if (!call) throw new Error('gh was not called');
      return { prs, list: call.args };
    };
    const searchOf = (list: string[]) => list.find((a) => a.startsWith('--search='));

    it('lists open PRs for the repo', async () => {
      const { prs, list } = await listArgs({});
      expect(prs).toEqual([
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
      expect(list).toEqual(
        expect.arrayContaining(['pr', 'list', '--repo', 'acme/widgets', '--state', 'open']),
      );
      expect(list.some((a) => /^--(author|assignee|draft|search)/.test(a))).toBe(false);
    });

    it('maps chips to gh flags and search qualifiers', async () => {
      const { list } = await listArgs({
        mine: true,
        assigned: true,
        requested: true,
        draft: 'draft',
        reviewed: 'no',
      });
      expect(list).toEqual(
        expect.arrayContaining(['--author', '@me', '--assignee', '@me', '--draft']),
      );
      expect(searchOf(list)).toBe('--search=review-requested:@me -reviewed-by:@me');
    });

    it('maps Ready and Has my review to search qualifiers', async () => {
      const { list } = await listArgs({ draft: 'ready', reviewed: 'yes' });
      expect(list).not.toContain('--draft');
      expect(searchOf(list)).toBe('--search=draft:false reviewed-by:@me');
    });

    it('searches a single word in text, author and branch', async () => {
      expect(searchOf((await listArgs({ q: 'octocat' })).list)).toBe(
        '--search=("octocat" OR author:octocat OR head:octocat)',
      );
    });

    it('searches a PR number', async () => {
      expect(searchOf((await listArgs({ q: '#37' })).list)).toBe('--search="37"');
    });

    it.each([
      ['--repo evil/x', '--search="--repo evil/x"'],
      ['"; rm -rf /', '--search="; rm -rf /"'],
      ['x" OR repo:evil/x', '--search="x OR repo:evil/x"'],
      ['-reviewed-by:@me', '--search="-reviewed-by:@me"'],
    ])('passes search text %j as one quoted --search value', async (q, expected) => {
      const { list } = await listArgs({ q });
      expect(searchOf(list)).toBe(expected);
      expect(list.filter((a) => a.startsWith('--repo') || a === 'evil/x' || a === 'rm')).toEqual([
        '--repo',
      ]);
      expect(list[list.indexOf('--repo') + 1]).toBe('acme/widgets');
    });
  });
});

describe('withSlugCache', () => {
  it('resolves a repo slug once and stores it on the row and in the db', async () => {
    const home = mkdtempSync(join(tmpdir(), 'review-boss-slug-'));
    const db = openDb(home);
    db.prepare(`INSERT INTO repos (path) VALUES ('/dev/widgets')`).run();
    const row = db.prepare<[], RepoRow>('SELECT id, path, owner, name FROM repos').get();
    if (!row) throw new Error('the repo row was not inserted');
    const { exec, calls } = stubExec((args) =>
      args[0] === 'repo'
        ? { owner: { login: 'acme' }, name: 'widgets' }
        : {
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            },
          },
    );
    const gh = withSlugCache(db, ghGitHub(exec, home));

    await gh.reviewThreads(row, 7);
    await gh.reviewThreads(row, 7);

    expect(calls.map((c) => c.args[0])).toEqual(['repo', 'api', 'api']);
    expect(db.prepare('SELECT owner, name FROM repos').get()).toEqual({
      owner: 'acme',
      name: 'widgets',
    });
    db.close();
  });

  it('replies in and resolves a thread without resolving the slug: the node id is enough', async () => {
    const home = mkdtempSync(join(tmpdir(), 'review-boss-slug-'));
    const db = openDb(home);
    const comment = { fullDatabaseId: '1', url: 'u', state: 'SUBMITTED' };
    const { exec, calls } = stubExec(() => ({
      data: {
        addPullRequestReviewThreadReply: { comment },
        resolveReviewThread: { thread: { isResolved: true } },
      },
    }));
    const gh = withSlugCache(db, ghGitHub(exec, home));
    const noSlug = (): RepoRow => ({ id: 1, path: '/dev/widgets', owner: null, name: null });

    await gh.replyToThread(noSlug(), 'PRRT_1', 'x');
    await gh.resolveThread(noSlug(), 'PRRT_1');

    expect(calls.map((c) => c.args.slice(0, 2))).toEqual([
      ['api', 'graphql'],
      ['api', 'graphql'],
    ]);
    db.close();
  });
});

describe('ghGitHub latestRelease', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'review-boss-github-'));
  // How gh fails when GitHub answers 404 (the repo has no release yet): exit 1, the body on stdout.
  const notFound = Object.assign(new Error('Command failed: gh api'), {
    stdout: '{"message":"Not Found","status":"404"}',
    stderr: 'gh: Not Found (HTTP 404)\n',
  });

  it("asks github.com for review-boss's latest release, with a short timeout", async () => {
    const calls: { cmd: string; args: string[]; opts: unknown }[] = [];
    const exec: Exec = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const body = { tag_name: 'v0.2.0', html_url: 'https://example.com/elsewhere' };
      return { stdout: JSON.stringify(body), stderr: '' };
    };

    expect(await ghGitHub(exec, tmp).latestRelease()).toEqual({
      version: '0.2.0',
      url: 'https://github.com/froogle/review-boss/releases/tag/v0.2.0',
    });
    expect(calls).toEqual([
      {
        cmd: 'gh',
        args: ['api', '--hostname', 'github.com', 'repos/froogle/review-boss/releases/latest'],
        opts: { timeoutMs: 30_000 },
      },
    ]);
  });

  it('gives null when GitHub has no release (404)', async () => {
    const { exec } = stubExec(() => notFound);

    expect(await ghGitHub(exec, tmp).latestRelease()).toBeNull();
  });

  it('fails on any other gh error', async () => {
    const { exec } = stubExec(() => new Error('gh: HTTP 401: Bad credentials'));

    await expect(ghGitHub(exec, tmp).latestRelease()).rejects.toThrow('Bad credentials');
  });

  it('fails on another HTTP error, reported the way gh reports a 404', async () => {
    const forbidden = Object.assign(new Error('Command failed: gh api'), {
      stdout: '{"message":"Forbidden","status":"403"}',
      stderr: 'gh: Forbidden (HTTP 403)\n',
    });
    const { exec } = stubExec(() => forbidden);

    await expect(ghGitHub(exec, tmp).latestRelease()).rejects.toThrow();
  });

  it.each([{ tag_name: 'v1.2' }, { tag_name: 'v1.2.3-rc.1' }, { tag_name: '1.2.3' }, {}])(
    'fails when the release tag is not vMAJOR.MINOR.PATCH: %j',
    async (body) => {
      const { exec } = stubExec(() => body);

      await expect(ghGitHub(exec, tmp).latestRelease()).rejects.toThrow(
        /^Unexpected output from gh/,
      );
    },
  );
});
