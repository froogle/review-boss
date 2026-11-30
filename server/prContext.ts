import type { Db } from './db';
import type { Exec } from './exec';
import { findRepo, type GitHub } from './github';
import type { Session } from './session';

// What an agent is told about the PR it works on: the description and the diff of some paths.
// It is written by the PR author, so prompts put it inside `fenced`.

export const FENCE = 'untrusted-pr-content';
const MAX_DIFF_CHARS = 20_000;

export interface PrContext {
  description: string; // '(empty)', or why there is none
  diff: string; // base..head of the paths, capped; '' when they are unchanged or none are given
}

export async function prContext(
  { db, exec, github }: { db: Db; exec: Exec; github: GitHub },
  session: Session,
  paths: string[],
): Promise<PrContext> {
  let description =
    session.kind === 'local' ? '(none: a review of local changes)' : '(unavailable)';
  if (session.kind === 'pr')
    try {
      const repo = findRepo(db, session.repo);
      if (!repo) throw new Error(`${session.repo} is not a known repo`);
      const pr = await github.pr(repo, session.prNumber);
      description = pr.body || '(empty)';
    } catch {
      // The agent still works without the description.
    }

  // No paths is no diff: `git diff base head --` alone would be the whole PR.
  let diff =
    paths.length === 0
      ? ''
      : (
          await exec('git', ['diff', '-M', session.baseSha, session.headSha, '--', ...paths], {
            cwd: session.repo,
          })
        ).stdout;
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated)`;
  return { description, diff };
}

// PR-author text between the fence tags, renamed inside (in any case) so it can't open or close
// a fence.
const FENCE_IN_TEXT = new RegExp(FENCE, 'gi');
export const fenced = (untrusted: string): string =>
  `<${FENCE}>
${untrusted.replaceAll(FENCE_IN_TEXT, 'untrusted_pr_content')}
</${FENCE}>`;
