import { rm } from 'node:fs/promises';

import type { Exec } from './exec';
import { pathExists } from './files';

// A session's worktree (under <home>/worktrees/): moving it to a commit and removing it.

// Moves a worktree to `sha`, detached, discarding what is in it.
export const checkout = (exec: Exec, worktree: string, sha: string): ReturnType<Exec> =>
  exec('git', ['checkout', '--detach', '--force', sha], { cwd: worktree });

// Removes a (possibly half-made) worktree: `git worktree remove --force`, falling back to deleting
// the directory when git doesn't consider it a worktree, then prunes git's stale entries.
export async function removeWorktree(
  exec: Exec,
  repoPath: string,
  worktreePath: string,
): Promise<void> {
  if (await pathExists(worktreePath)) {
    try {
      await exec('git', ['worktree', 'remove', '--force', worktreePath], { cwd: repoPath });
    } catch {
      await rm(worktreePath, { recursive: true, force: true });
    }
  }
  await exec('git', ['worktree', 'prune'], { cwd: repoPath });
}
