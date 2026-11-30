import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { openDb } from './db';
import type { Exec } from './exec';
import { ghGitHub, GhPostError, type RepoRow, type ReviewPayload, withSlugCache } from './github';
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

// Review comments in the shape of GitHub's pulls/<n>/comments: a thread's first comment, and a
// reply by a deleted user on an outdated line.
const ghComment = {
  id: 1,
  path: 'feature.ts',
  line: 4,
  start_line: 2,
  side: 'RIGHT',
  original_line: 4,
  user: { login: 'octocat' },
  body: 'Is this needed?',
  created_at: '2026-11-27T10:00:00Z',
  html_url: 'https://github.com/acme/widgets/pull/7#discussion_r1',
};
const ghReply = {
  ...ghComment,
  id: 2,
  in_reply_to_id: 1,
  line: null,
  start_line: null,
  user: null,
  body: 'Yes.',
  html_url: 'https://github.com/acme/widgets/pull/7#discussion_r2',
};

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

  it('reads every page of review comments', async () => {
    const { exec, calls } = stubExec(() => [[ghComment], [ghReply]]);
    expect(await ghGitHub(exec, tmp).reviewComments(repo(), 7)).toEqual([ghComment, ghReply]);
    expect(calls[0]?.args).toEqual([
      'api',
      '--paginate',
      '--slurp',
      'repos/acme/widgets/pulls/7/comments',
    ]);
  });

  it('rejects a review comment with a mistyped field', async () => {
    const { exec } = stubExec(() => [[{ ...ghComment, side: 'BOTH' }]]);
    await expect(ghGitHub(exec, tmp).reviewComments(repo(), 7)).rejects.toThrow(
      'Unexpected output from gh: side is not LEFT or RIGHT',
    );
  });

  describe('posting a review', () => {
    // A gh that answers `gh api graphql --input <file>` by the operation named at the start of
    // the file's query, and records each operation with its variables.
    function stubGraphql(answer: (op: string) => unknown) {
      const ops: { op: string; variables: unknown }[] = [];
      const { exec, calls } = stubExec((args) => {
        expect(args.slice(0, 3)).toEqual(['api', 'graphql', '--input']);
        const request = parseJson(readFileSync(args[3] ?? '', 'utf8'));
        if (!isJsonObject(request) || typeof request['query'] !== 'string')
          throw new Error('not a GraphQL request');
        const op = /^(?:query|mutation) (\w+)/.exec(request['query'])?.[1] ?? '?';
        ops.push({ op, variables: request['variables'] });
        return answer(op);
      });
      return { exec, calls, ops, names: () => ops.map((o) => o.op) };
    }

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
    // How gh fails when GitHub answers a GraphQL request with errors: the body on stdout, exit 1.
    const graphqlFailure = (...messages: string[]) =>
      Object.assign(new Error('Command failed: gh api graphql'), {
        stdout: JSON.stringify({
          data: null,
          errors: messages.map((message) => ({ type: 'UNPROCESSABLE', message })),
        }),
        stderr: `gh: ${messages.join('\n')}\n`,
      });

    const review = (threads: ReviewPayload['threads'] = []): ReviewPayload => ({
      commitSha: 'abc123',
      event: 'REQUEST_CHANGES',
      body: 'Needs work',
      threads,
    });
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
      args[0] === 'repo' ? { owner: { login: 'acme' }, name: 'widgets' } : [[]],
    );
    const gh = withSlugCache(db, ghGitHub(exec, home));

    await gh.reviewComments(row, 7);
    await gh.reviewComments(row, 7);

    expect(calls.map((c) => c.args[0])).toEqual(['repo', 'api', 'api']);
    expect(db.prepare('SELECT owner, name FROM repos').get()).toEqual({
      owner: 'acme',
      name: 'widgets',
    });
    db.close();
  });
});
