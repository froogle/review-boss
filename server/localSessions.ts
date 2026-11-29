import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { Draft } from './drafts';
import type { Exec } from './exec';
import { pathExists } from './files';
import { fenced } from './posting';
import type { HeadResolver, Session } from './session';

// Local sessions (#32): review the user's own work — unpushed commits plus staged, unstaged and
// untracked (non-ignored) changes — against a base they pick. The user's checkout is never
// touched: the working tree is snapshotted into a commit object through a throwaway index, and
// the review worktree is made from that commit exactly like a PR session's.

export class BadBase extends Error {}

// git revision suffixes that peel a ref to its commit or tree.
const COMMIT = '^{commit}';
const TREE = '^{tree}';

const gitIn =
  (exec: Exec, cwd: string) =>
  async (...args: string[]) =>
    (await exec('git', args, { cwd })).stdout.trim();

// A commit of the working tree as it is now (parent HEAD), via a temp copy of the index:
// `git add -A` into the copy (so .gitignore applies), write-tree, commit-tree. Only new objects
// are written; HEAD, branches, the real index, files and the stash stay as they were.
async function snapshotWorkingTree(exec: Exec, repoPath: string, tmpDir: string): Promise<string> {
  const git = gitIn(exec, repoPath);
  const head = await git('rev-parse', '--verify', 'HEAD');
  await mkdir(tmpDir, { recursive: true });
  const tempIndex = join(tmpDir, `snapshot-index-${randomUUID()}`);
  // `env` sets GIT_INDEX_FILE for git only (Exec has no env option, and there's no git flag for it).
  const withIndex = (...args: string[]) =>
    exec('env', [`GIT_INDEX_FILE=${tempIndex}`, 'git', ...args], { cwd: repoPath });
  try {
    const index = resolve(repoPath, await git('rev-parse', '--git-path', 'index'));
    if (await pathExists(index))
      await copyFile(index, tempIndex); // keeps git's stat cache: no rehash of every file
    else await withIndex('read-tree', head);
    await withIndex('add', '-A');
    const tree = (await withIndex('write-tree')).stdout.trim();
    return await git(
      '-c',
      'user.name=review-boss',
      '-c',
      'user.email=review-boss@localhost',
      '-c',
      'commit.gpgsign=false',
      'commit-tree',
      tree,
      '-p',
      head,
      '-m',
      'review-boss snapshot of the working tree',
    );
  } finally {
    await rm(tempIndex, { force: true });
  }
}

// origin's default branch (origin/HEAD), else the first of origin/main, origin/master, main, master.
async function defaultBaseRef(exec: Exec, repoPath: string): Promise<string | null> {
  const git = gitIn(exec, repoPath);
  try {
    return await git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD');
  } catch {
    // no origin/HEAD
  }
  for (const ref of ['origin/main', 'origin/master', 'main', 'master']) {
    if (await isCommit(exec, repoPath, ref)) return ref;
  }
  return null;
}

const isCommit = (exec: Exec, repoPath: string, ref: string) =>
  gitIn(exec, repoPath)('rev-parse', '--verify', '--quiet', `${ref}${COMMIT}`).then(
    () => true,
    () => false,
  );

export interface LocalBases {
  defaultBase: string | null;
  branch: string | null; // the user's current branch (null when detached)
  branches: string[]; // local and remote-tracking branches, for the base picker
}

export async function localBases(exec: Exec, repoPath: string): Promise<LocalBases> {
  const git = gitIn(exec, repoPath);
  const refs = await git('for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes');
  return {
    defaultBase: await defaultBaseRef(exec, repoPath),
    branch: await currentBranch(exec, repoPath),
    branches: refs.split('\n').filter((r) => r !== '' && !r.endsWith('/HEAD') && r !== 'origin'),
  };
}

const currentBranch = (exec: Exec, repoPath: string) =>
  gitIn(exec, repoPath)('symbolic-ref', '--short', '--quiet', 'HEAD').then(
    (b) => b || null,
    () => null,
  );

// Snapshot the working tree, then the merge-base of the snapshot with `baseRef` (what a PR onto
// that branch would diff against; for an ancestor commit, the commit itself). With `previous`
// (Refresh snapshot), a snapshot of the same tree reuses that commit, so nothing moves.
export function localResolver(
  exec: Exec,
  repoPath: string,
  baseRef: string,
  tmpDir: string,
  previous?: string,
): HeadResolver {
  return {
    labels: ['Snapshotting working tree', 'Computing merge-base'],
    async resolve(step) {
      const headSha = await step(async () => {
        const fresh = await snapshotWorkingTree(exec, repoPath, tmpDir);
        if (previous === undefined) return fresh;
        const tree = (sha: string) => gitIn(exec, repoPath)('rev-parse', `${sha}${TREE}`);
        return (await tree(previous)) === (await tree(fresh)) ? previous : fresh;
      });
      const baseSha = await step(() =>
        gitIn(exec, repoPath)('merge-base', headSha, `${baseRef}${COMMIT}`),
      );
      const branch = await currentBranch(exec, repoPath);
      return { title: `Local changes on ${branch ?? 'detached HEAD'}`, baseSha, headSha };
    },
  };
}

// The base a local session diffs against: `base`, defaulting to origin's default branch.
// 400-worthy BadBase when it isn't a commit.
export async function localBaseRef(exec: Exec, repoPath: string, base?: string): Promise<string> {
  const given = base?.trim() ?? '';
  const baseRef = given === '' ? await defaultBaseRef(exec, repoPath) : given;
  if (baseRef === null)
    throw new BadBase('No default branch found (origin/HEAD, main or master): pick a base');
  if (baseRef.startsWith('-') || !(await isCommit(exec, repoPath, baseRef))) {
    throw new BadBase(`Not a branch or commit in this repo: ${baseRef}`);
  }
  return baseRef;
}

// Export review (local mode's stand-in for posting): the accepted drafts that are still on the
// snapshot, as Markdown with `path:line` headings, and an empty summary for the user to fill in.
export function exportMarkdown(
  session: Session,
  drafts: Draft[],
): { markdown: string; comments: number } {
  const kept = drafts.filter((d) => d.state === 'accepted' && !d.stale);
  const comments = kept.map((d) => {
    const where = d.endLine > d.line ? `${d.file}:${d.line}-${d.endLine}` : `${d.file}:${d.line}`;
    const fix = d.suggestedFix === null ? '' : `\n\nSuggested fix:\n\n${fenced(d.suggestedFix)}`;
    return `### \`${where}\`\n\n${d.body}${fix}\n`;
  });
  const markdown = `# Review: ${session.title}

Base: \`${session.baseRef}\` (${session.baseSha.slice(0, 7)}), snapshot ${session.headSha.slice(0, 7)}

## Summary



## Comments

${comments.join('\n') || '(none)\n'}`;
  return { markdown, comments: kept.length };
}
