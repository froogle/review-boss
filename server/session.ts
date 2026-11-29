// The review session record: the shape stored in the `sessions` table and served by the API,
// and the pure helpers around it. Kept apart from the session store (sessions.ts) so the modules
// the store uses (rebase, local sessions, agent runs) can name a session without importing it.

// One step of creating a session's workspace, shown as progress in the UI.
export interface SessionStep {
  label: string;
  status: 'pending' | 'active' | 'done' | 'failed';
  startedAt: string | null;
  finishedAt: string | null;
}

// A review session: one PR checked out as a detached git worktree under
// `<home>/worktrees/<repo>-<pr>/` (spec §3.3). Agents and the diff view work
// against `worktreePath`, diffing `baseSha..headSha`.
// Created in the background: status is 'creating' (title/SHAs still empty) until every step is
// done ('open'), or 'failed' with `error` and the failed step.
export interface Session {
  id: number;
  kind: 'pr' | 'local'; // local = a snapshot of the user's own working tree (#32); prNumber is 0
  repo: string; // local repo path
  prNumber: number;
  title: string;
  baseSha: string; // merge-base of the PR head and its base branch (what GitHub diffs against)
  headSha: string;
  worktreePath: string;
  status: 'creating' | 'failed' | 'open' | 'closed';
  createdAt: string;
  closedAt: string | null;
  steps: SessionStep[];
  error: string | null;
  worktreeOk: boolean; // open and the worktree is a usable checkout (has its .git)
  rebase: RebaseState | null; // latest rebase onto new PR commits (#18), or Refresh snapshot (local)
  baseRef: string | null; // local only: the branch/commit the user picked as the base
  prUrl: string | null; // the PR on GitHub; null for local sessions or before the repo's slug is known
}

// What a review is of, for prompts: "pull request #7" or "the local changes".
export const reviewSubject = (s: Pick<Session, 'kind' | 'prNumber'>): string =>
  s.kind === 'local' ? 'the local changes' : `pull request #${s.prNumber}`;

// Rebasing a session onto the PR's new head (spec §11), started by the user from the
// "PR has new commits" banner, or a local session's Refresh snapshot (#32). Stored as JSON in
// the session's `rebase` column.
export interface RebaseState {
  status: 'running' | 'done' | 'failed';
  fromHead: string;
  steps: SessionStep[];
  error: string | null;
  result: RebaseResult | null; // set when done
}

export interface RebaseResult {
  toHead: string;
  reanchored: number; // drafts moved onto the new head
  flagged: number; // drafts whose lines no longer match; left at their old anchor (Draft.stale)
  changedFiles: string[]; // files that differ between the old and new head
  rerun: { key: string; name: string }[]; // finished agents that reviewed the old content
}

// Runs one step: marks it active, then done (or leaves it active when `work` throws).
export type Step = <T>(work: () => Promise<T>) => Promise<T>;

// Works out what a session should be at: the first steps of creating a session and of a rebase.
export interface HeadResolver {
  labels: readonly string[];
  resolve(step: Step): Promise<{ title: string; baseSha: string; headSha: string }>;
}
