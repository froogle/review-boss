import { join } from 'node:path';

import { errorMessage } from '../shared/errors';
import type { Db } from './db';
import type { Exec } from './exec';
import { pathExists } from './files';
import { findRepo, type GitHub, type RepoRow } from './github';
import { readStoredJson } from './json';
import { localResolver } from './localSessions';
import { prResolver } from './prSessions';
import { moveDrafts, planReanchor, RebaseConflict, rebaseResult } from './rebase';
import type { AgentRuns } from './review/agentRuns';
import type { HeadResolver, RebaseState, Session, SessionStep, Step } from './session';
import { checkout, removeWorktree } from './worktrees';

const newSteps = (labels: readonly string[]): SessionStep[] =>
  labels.map((label) => ({ label, status: 'pending', startedAt: null, finishedAt: null }));

const SELECT = `SELECT s.id, s.kind, s.base_ref AS baseRef, r.path AS repo, s.pr_number AS prNumber, s.title, s.base_sha AS baseSha,
  s.head_sha AS headSha, s.worktree_path AS worktreePath, s.status, s.created_at AS createdAt, s.closed_at AS closedAt,
  s.steps, s.error, s.rebase, r.owner AS repoOwner, r.name AS repoName
  FROM sessions s JOIN repos r ON r.id = s.repo_id`;

type Row = Omit<Session, 'steps' | 'worktreeOk' | 'rebase' | 'prUrl'> & {
  steps: string;
  rebase: string | null;
  repoOwner: string | null;
  repoName: string | null;
};

const toSession = async ({ repoOwner, repoName, ...row }: Row): Promise<Session> => ({
  ...row,
  steps: readStoredJson<SessionStep[]>(row.steps),
  rebase: row.rebase === null ? null : readStoredJson<RebaseState>(row.rebase),
  worktreeOk: row.status === 'open' && (await pathExists(join(row.worktreePath, '.git'))),
  prUrl:
    repoOwner !== null &&
    repoOwner !== '' &&
    repoName !== null &&
    repoName !== '' &&
    row.kind === 'pr' &&
    row.prNumber > 0
      ? `https://github.com/${repoOwner}/${repoName}/pull/${row.prNumber}`
      : null,
});

// The row is read at the call; only the worktree check is awaited.
export async function getSession(db: Db, id: number): Promise<Session | undefined> {
  const row = db.prepare<[number], Row>(`${SELECT} WHERE s.id = ?`).get(id);
  return row && toSession(row);
}

// Whether session `id` exists, for routes that need nothing else from it.
export function hasSession(db: Db, id: number): boolean {
  return (
    db.prepare<[number], { id: number }>('SELECT id FROM sessions WHERE id = ?').get(id) !==
    undefined
  );
}

// A session this store has just written: missing only if the database lost it.
async function savedSession(db: Db, id: number): Promise<Session> {
  const session = await getSession(db, id);
  if (!session) throw new Error(`Session ${id} not found`);
  return session;
}

export function listOpenSessions(db: Db): Promise<Session[]> {
  const rows = db
    .prepare<[], Row>(`${SELECT} WHERE s.status = 'open' ORDER BY s.created_at DESC, s.id DESC`)
    .all();
  return Promise.all(rows.map(toSession));
}

// What a new session reviews: a PR, or the user's working tree against a base ref (#32).
export type SessionTarget = { kind: 'pr'; prNumber: number } | { kind: 'local'; baseRef: string };

export interface SessionStoreDeps {
  db: Db;
  exec: Exec;
  github: GitHub;
  home: string;
  now: () => Date;
  agents: Pick<AgentRuns, 'latest' | 'running' | 'cancelSession'>;
}

// Owns every write to a session row: creating it, rebasing it (a PR's new commits, a local
// session's Refresh snapshot), closing it, and recovering what a restart interrupted. Creation
// and rebases run in the background; poll getSession for their steps.
export class SessionStore {
  private readonly pending = new Set<Promise<void>>();
  private readonly at = () => this.deps.now().toISOString();

  constructor(private readonly deps: SessionStoreDeps) {}

  private track(work: Promise<void>) {
    this.pending.add(work);
    // build() and runRebase() handle their own failures; settled() awaits `work` itself.
    void work.finally(() => this.pending.delete(work));
  }

  // The head resolver for the session's kind. `previous` (a rebase) lets a local snapshot of an
  // unchanged tree keep its commit.
  private resolver(
    repo: RepoRow,
    s: Pick<Session, 'kind' | 'prNumber' | 'baseRef'>,
    previous?: string,
  ): HeadResolver {
    const { exec, home } = this.deps;
    if (s.kind === 'pr') return prResolver(this.deps, repo, s.prNumber);
    if (s.baseRef === null) throw new Error('A local session needs a base ref');
    return localResolver(exec, repo.path, s.baseRef, join(home, 'tmp'), previous);
  }

  // Runs `steps` one at a time, calling `save` after each change. A step that throws stays
  // active until `fail()` marks it failed.
  private stepper(steps: SessionStep[], save: () => void) {
    let i = 0;
    const current = () => {
      const s = steps[i];
      if (!s) throw new Error(`Step ${i + 1} of ${steps.length} does not exist`);
      return s;
    };
    const step: Step = async (work) => {
      steps[i] = { ...current(), status: 'active', startedAt: this.at() };
      save();
      const result = await work();
      steps[i] = { ...current(), status: 'done', finishedAt: this.at() };
      save();
      i++;
      return result;
    };
    // After the last step there is no step left to mark: the error is still recorded.
    const fail = () => {
      const s = steps[i];
      if (!s) return;
      steps[i] = { ...s, status: 'failed', finishedAt: this.at() };
      save();
    };
    return { step, fail };
  }

  // A 'creating' session's steps: the resolver's, then the worktree, detached at the head.
  private async build(
    session: Session,
    steps: SessionStep[],
    resolver: HeadResolver,
  ): Promise<void> {
    const { db, exec } = this.deps;
    const { id, repo, worktreePath } = session;
    const { step, fail } = this.stepper(steps, () =>
      db.prepare('UPDATE sessions SET steps = ? WHERE id = ?').run(JSON.stringify(steps), id),
    );
    try {
      const { title, baseSha, headSha } = await resolver.resolve(step);
      db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, id);
      await step(() =>
        exec('git', ['worktree', 'add', '--detach', worktreePath, headSha], { cwd: repo }),
      );
      const { changes } = db
        .prepare(
          `UPDATE sessions SET base_sha = ?, head_sha = ?, status = 'open' WHERE id = ? AND status = 'creating'`,
        )
        .run(baseSha, headSha, id);
      // Closed while it was being built (#39): the worktree it just made goes too.
      if (changes === 0) await removeWorktree(exec, repo, worktreePath);
    } catch (e) {
      // Clean up before reporting failure, so a retry never trips over a half-made worktree.
      await removeWorktree(exec, repo, worktreePath).catch(() => {
        // Best effort: the failure below is what the user needs to see.
      });
      fail();
      db.prepare(
        `UPDATE sessions SET status = 'failed', error = ? WHERE id = ? AND status = 'creating'`,
      ).run(errorMessage(e), id);
    }
  }

  // Everything is worked out before anything changes, so a failed step leaves the session (DB
  // and worktree) at its old head.
  private async runRebase(
    session: Session,
    repo: RepoRow,
    resolver: HeadResolver,
    state: RebaseState,
  ): Promise<void> {
    const { db, exec } = this.deps;
    const { step, fail } = this.stepper(state.steps, () => this.saveRebase(session.id, state));
    let moved = false;
    try {
      const { title, baseSha, headSha } = await resolver.resolve(step);
      const plan = await step(() => planReanchor(db, exec, repo.path, session, baseSha, headSha));
      await step(() => checkout(exec, session.worktreePath, headSha));
      moved = true;
      const result = rebaseResult(plan, headSha, this.deps.agents.latest(session.id));
      db.transaction(() => {
        moveDrafts(db, plan.moves, headSha);
        db.prepare('UPDATE sessions SET title = ?, base_sha = ?, head_sha = ? WHERE id = ?').run(
          title,
          baseSha,
          headSha,
          session.id,
        );
        this.saveRebase(session.id, { ...state, status: 'done', result });
      })();
    } catch (e) {
      if (moved)
        await checkout(exec, session.worktreePath, session.headSha).catch(() => {
          // Best effort: the rebase is reported failed either way.
        });
      Object.assign(state, { status: 'failed', error: errorMessage(e) });
      fail();
    }
  }

  private saveRebase(id: number, state: RebaseState) {
    this.deps.db
      .prepare('UPDATE sessions SET rebase = ? WHERE id = ?')
      .run(JSON.stringify(state), id);
  }

  // Read from the row, not the caller's snapshot: getSession awaits after reading the row, so two
  // requests can hold the same pre-rebase snapshot.
  private rebaseRunning(id: number): boolean {
    return (
      this.deps.db
        .prepare<[number], { id: number }>(
          `SELECT id FROM sessions WHERE id = ? AND json_extract(rebase, '$.status') = 'running'`,
        )
        .get(id) !== undefined
    );
  }

  // Returns the session already creating/open for this PR if there is one. Otherwise inserts a
  // 'creating' session and builds its worktree in the background.
  async create(repo: RepoRow, target: SessionTarget): Promise<Session> {
    const { db } = this.deps;
    const s = target.kind === 'pr' ? { ...target, baseRef: null } : { ...target, prNumber: 0 };
    if (s.kind === 'pr') {
      const existing = db
        .prepare<[number, number], { id: number }>(
          `SELECT id FROM sessions WHERE repo_id = ? AND pr_number = ? AND kind = 'pr' AND status IN ('creating', 'open')`,
        )
        .get(repo.id, s.prNumber);
      if (existing) return savedSession(db, existing.id);
    }
    const resolver = this.resolver(repo, s);
    const steps = newSteps([...resolver.labels, 'Creating worktree']);
    const id = db.transaction(() => {
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO sessions (repo_id, kind, pr_number, base_ref, title, base_sha, head_sha, worktree_path, status, created_at, steps)
           VALUES (?, ?, ?, ?, '', '', '', '', 'creating', ?, ?)`,
        )
        .run(repo.id, s.kind, s.prNumber, s.baseRef, this.at(), JSON.stringify(steps));
      const newId = Number(lastInsertRowid);
      const name = s.kind === 'pr' ? `${repo.name}-${s.prNumber}` : `${repo.name}-local-${newId}`;
      db.prepare('UPDATE sessions SET worktree_path = ? WHERE id = ?').run(
        join(this.deps.home, 'worktrees', name),
        newId,
      );
      return newId;
    })();
    const session = await savedSession(db, id);
    this.track(this.build(session, steps, resolver));
    return session;
  }

  // Moves an open session to its new head in the background, re-anchoring its drafts, and
  // returns it with `rebase.status = 'running'`. Throws RebaseConflict while it is busy.
  async rebase(session: Session): Promise<Session> {
    const busy = this.busy(session);
    if (busy === 'rebasing') throw new RebaseConflict('A rebase is already running');
    if (busy === 'agents') throw new RebaseConflict('Wait for the running agents to finish');
    const repo = findRepo(this.deps.db, session.repo);
    if (!repo) throw new Error(`${session.repo} is not a known repo`);
    const resolver = this.resolver(repo, session, session.headSha);
    const state: RebaseState = {
      status: 'running',
      fromHead: session.headSha,
      steps: newSteps([...resolver.labels, 'Re-anchoring drafts', 'Moving worktree']),
      error: null,
      result: null,
    };
    this.saveRebase(session.id, state);
    this.track(this.runRebase(session, repo, resolver, state));
    return savedSession(this.deps.db, session.id);
  }

  dismissRebase(session: Session): void {
    if (this.rebaseRunning(session.id)) throw new RebaseConflict('A rebase is running');
    this.deps.db.prepare('UPDATE sessions SET rebase = NULL WHERE id = ?').run(session.id);
  }

  // What the session is doing that blocks a rebase or a re-run of everything.
  busy(session: Session): 'rebasing' | 'agents' | null {
    if (this.rebaseRunning(session.id)) return 'rebasing';
    return this.deps.agents.running(session.id) ? 'agents' : null;
  }

  // Cancels the session's agents (they run in the worktree), removes the worktree (forced: it may
  // hold untracked files) and marks the session closed. Closing a closed session is a no-op.
  async close(id: number): Promise<Session | undefined> {
    const { db, exec } = this.deps;
    this.deps.agents.cancelSession(id);
    const session = await getSession(db, id);
    if (!session || session.status === 'closed') return session;
    await removeWorktree(exec, session.repo, session.worktreePath);
    db.prepare(`UPDATE sessions SET status = 'closed', closed_at = ? WHERE id = ?`).run(
      this.at(),
      id,
    );
    return getSession(db, id);
  }

  // At startup. A session still 'creating' fails (at the step that was running) and its half-made
  // worktree goes. A rebase still 'running' fails; the DB still has the old head, so the worktree
  // is put back there too.
  async recover(): Promise<void> {
    const { db, exec } = this.deps;
    const error = 'Interrupted by a server restart';
    const where = (sql: string) =>
      Promise.all(db.prepare<[], Row>(`${SELECT} WHERE ${sql}`).all().map(toSession));
    const failActive = (steps: SessionStep[]) =>
      steps.map((st) =>
        st.status === 'active' ? { ...st, status: 'failed' as const, finishedAt: this.at() } : st,
      );
    const creating = await where(`s.status = 'creating'`);
    for (const s of creating) {
      db.prepare(`UPDATE sessions SET status = 'failed', error = ?, steps = ? WHERE id = ?`).run(
        error,
        JSON.stringify(failActive(s.steps)),
        s.id,
      );
      await removeWorktree(exec, s.repo, s.worktreePath).catch(() => {
        // Best effort: the session is already marked failed, and a retry makes its own worktree.
      });
    }
    const rebasing = await where(`json_extract(s.rebase, '$.status') = 'running'`);
    for (const s of rebasing) {
      const { rebase } = s;
      if (!rebase) continue; // the query only matches sessions with a rebase
      this.saveRebase(s.id, {
        ...rebase,
        status: 'failed',
        steps: failActive(rebase.steps),
        error,
      });
      await checkout(exec, s.worktreePath, s.headSha).catch(() => {
        // Best effort: the worktree stays where the interrupted rebase left it.
      });
    }
  }

  // Resolves once the background creations and rebases have finished (app close, tests).
  async settled(): Promise<void> {
    await Promise.all(this.pending);
  }
}
