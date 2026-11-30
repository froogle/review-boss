import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { openDb } from './db';
import type { Exec } from './exec';
import { ghGitHub, GhPostError, type RepoRow, withSlugCache } from './github';
import { parseJson } from './json';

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

  it('posts a review from a temp file it removes afterwards', async () => {
    const dir = join(tmp, 'post');
    let payload: unknown;
    const { exec, calls } = stubExec((args) => {
      const input = args[args.indexOf('--input') + 1];
      if (input === undefined) throw new Error('gh api was not given --input');
      payload = parseJson(readFileSync(input, 'utf8'));
      return { id: 55, html_url: 'https://github.com/acme/widgets/pull/7#pullrequestreview-55' };
    });
    const review = {
      commit_id: 'h',
      event: 'COMMENT',
      body: 'Hi',
      comments: [{ path: 'a.ts', line: 1, body: 'x' }],
    };
    expect(await ghGitHub(exec, dir).postReview(repo(), 7, review)).toEqual({
      id: 55,
      url: 'https://github.com/acme/widgets/pull/7#pullrequestreview-55',
    });
    expect(payload).toEqual(review);
    expect(calls[0]?.args.slice(0, 4)).toEqual([
      'api',
      '--method',
      'POST',
      'repos/acme/widgets/pulls/7/reviews',
    ]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("turns gh's refusal into a GhPostError with gh's message, and still removes the file", async () => {
    const dir = join(tmp, 'refused');
    const { exec } = stubExec(() =>
      Object.assign(new Error('exit 1'), { stderr: 'HTTP 422: Line could not be resolved\n' }),
    );
    const post = ghGitHub(exec, dir).postReview(repo(), 7, {
      commit_id: 'h',
      event: 'COMMENT',
      body: '',
      comments: [],
    });
    await expect(post).rejects.toThrow(GhPostError);
    await expect(post).rejects.toThrow('HTTP 422: Line could not be resolved');
    expect(existsSync(dir) && readdirSync(dir)).toEqual([]);
  });

  it("puts GitHub's error message and errors[] from gh's stdout into the GhPostError", async () => {
    const githubError = {
      message: 'Unprocessable Entity',
      errors: ['Review Can not approve your own pull request', { message: 'Second problem' }],
      documentation_url: 'https://docs.github.com/rest/pulls/reviews',
      status: '422',
    };
    const { exec } = stubExec(() =>
      Object.assign(new Error('exit 1'), {
        stdout: JSON.stringify(githubError),
        stderr: 'gh: Unprocessable Entity (HTTP 422)\n',
      }),
    );
    const post = ghGitHub(exec, join(tmp, 'json-error')).postReview(repo(), 7, {
      commit_id: 'h',
      event: 'APPROVE',
      body: '',
      comments: [],
    });
    await expect(post).rejects.toThrow(
      'Unprocessable Entity: Review Can not approve your own pull request; Second problem',
    );
  });

  it('shows an errors[] entry without a message as its JSON', async () => {
    const entry = { resource: 'PullRequestReview', field: 'event', code: 'invalid' };
    const { exec } = stubExec(() =>
      Object.assign(new Error('exit 1'), {
        stdout: JSON.stringify({ message: 'Validation Failed', errors: [entry] }),
        stderr: 'gh: Validation Failed (HTTP 422)\n',
      }),
    );
    const post = ghGitHub(exec, join(tmp, 'json-entry')).postReview(repo(), 7, {
      commit_id: 'h',
      event: 'COMMENT',
      body: '',
      comments: [],
    });
    await expect(post).rejects.toThrow(`Validation Failed: ${JSON.stringify(entry)}`);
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
