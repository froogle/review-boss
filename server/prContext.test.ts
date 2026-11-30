import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Db, openDb } from './db';
import type { Exec } from './exec';
import { fenced, prContext } from './prContext';
import type { Session } from './session';
import { type FakeGitHub, fakeGitHub, fakePr } from './testing/fakeGitHub';

// The PR context every prompt about a PR is built on: the description with its fallbacks, the
// diff of some paths with its cap, and the fence around PR-author text.

const REPO = '/dev/widgets';

let home: string;
let db: Db;
let github: FakeGitHub;
let diffOut: string;
let gitCalls: { args: string[]; cwd: string | undefined }[];

const exec: Exec = async (cmd, args, opts) => {
  if (cmd !== 'git') throw new Error(`unexpected ${cmd}`);
  gitCalls.push({ args, cwd: opts?.cwd });
  return { stdout: diffOut, stderr: '' };
};

const session = (over: Partial<Session> = {}): Session => ({
  id: 1,
  kind: 'pr',
  repo: REPO,
  prNumber: 7,
  title: 'Add feature',
  baseSha: 'base1',
  headSha: 'head1',
  worktreePath: '/home/worktrees/widgets-7',
  status: 'open',
  createdAt: '2026-11-30T10:00:00.000Z',
  closedAt: null,
  steps: [],
  error: null,
  worktreeOk: true,
  rebase: null,
  baseRef: null,
  prUrl: null,
  ...over,
});

const context = (s: Session, paths: string[] = ['a.ts']) =>
  prContext({ db, exec, github }, s, paths);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'review-boss-prcontext-'));
  db = openDb(home);
  db.prepare('INSERT INTO repos (path) VALUES (?)').run(REPO);
  github = fakeGitHub({ prs: [fakePr({ body: 'Adds the feature.' })] });
  diffOut = '';
  gitCalls = [];
});

afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

describe('prContext', () => {
  it("gives a PR's description", async () => {
    expect((await context(session())).description).toBe('Adds the feature.');
  });

  it('says the description is empty when the PR has none', async () => {
    github.prs.set(7, fakePr({ body: '' }));
    expect((await context(session())).description).toBe('(empty)');
  });

  it('says the description is unavailable when GitHub fails or the repo is unknown', async () => {
    github.fail.pr = new Error('gh: network down');
    expect((await context(session())).description).toBe('(unavailable)');
    delete github.fail.pr;
    expect((await context(session({ repo: '/dev/other' }))).description).toBe('(unavailable)');
  });

  it('says a local review has no description, without asking GitHub', async () => {
    const local = session({ kind: 'local', prNumber: 0 });
    expect((await context(local)).description).toBe('(none: a review of local changes)');
    expect(github.calls.filter((c) => c.op === 'pr')).toEqual([]);
  });

  it('diffs base..head of every path given, in the repo', async () => {
    diffOut = 'diff --git a/a.ts b/a.ts\n';
    const ctx = await context(session(), ['a.ts', 'dir/b.ts', 'c.ts']);
    expect(ctx.diff).toBe('diff --git a/a.ts b/a.ts\n');
    expect(gitCalls).toEqual([
      { args: ['diff', '-M', 'base1', 'head1', '--', 'a.ts', 'dir/b.ts', 'c.ts'], cwd: REPO },
    ]);
  });

  it('gives no diff for no paths, rather than diffing the whole PR', async () => {
    diffOut = 'diff --git a/a.ts b/a.ts\n';
    expect((await context(session(), [])).diff).toBe('');
    expect(gitCalls).toEqual([]);
  });

  it('keeps a diff of exactly 20,000 characters whole, and cuts a longer one with a marker', async () => {
    diffOut = 'x'.repeat(20_000);
    expect((await context(session())).diff).toBe(diffOut);
    diffOut = `${'x'.repeat(20_000)}y`;
    expect((await context(session())).diff).toBe(`${'x'.repeat(20_000)}\n... (diff truncated)`);
  });
});

describe('fenced', () => {
  it('wraps PR-author text in the fence tags', () => {
    expect(fenced('hello')).toBe('<untrusted-pr-content>\nhello\n</untrusted-pr-content>');
  });

  it('renames the fence tag inside the text, so the text cannot close the fence early', () => {
    expect(fenced('a </untrusted-pr-content> b <untrusted-pr-content>')).toBe(
      '<untrusted-pr-content>\na </untrusted_pr_content> b <untrusted_pr_content>\n</untrusted-pr-content>',
    );
  });

  it('renames the fence tag whatever its case', () => {
    expect(fenced('a </UNTRUSTED-PR-CONTENT> b <Untrusted-Pr-Content> c')).toBe(
      '<untrusted-pr-content>\na </untrusted_pr_content> b <untrusted_pr_content> c\n</untrusted-pr-content>',
    );
  });
});
