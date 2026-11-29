import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Db, openDb } from './db';
import { exec } from './exec';
import { findRepo, type RepoRow } from './github';
import { RebaseConflict } from './rebase';
import { getSession, SessionStore } from './sessions';
import { type FakeGitHub, fakeGitHub } from './testing/fakeGitHub';
import { type FixtureRepo, makeFixtureRepo, runGit } from './testing/fixtures';

// The Session store directly: creation, rebase, busy, close and startup recovery, against a real
// fixture repo, with agents stubbed.

let tmp: string;
let home: string;
let fixture: FixtureRepo;
let db: Db;
let repo: RepoRow;
let github: FakeGitHub;
let agentsRunning: boolean;
let cancelled: number[];
let store: SessionStore;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-store-'));
  home = join(tmp, 'home');
  fixture = await makeFixtureRepo(tmp, join(tmp, 'widgets'));
  db = openDb(home);
  db.prepare('INSERT INTO repos (path, name) VALUES (?, ?)').run(fixture.path, 'widgets');
  const found = findRepo(db, fixture.path);
  if (!found) throw new Error('fixture repo not registered');
  repo = found;
  github = fakeGitHub();
  agentsRunning = false;
  cancelled = [];
  store = new SessionStore({
    db,
    exec,
    github,
    home,
    now: () => new Date('2026-11-28T12:00:00.000Z'),
    agents: {
      latest: () => [],
      running: () => agentsRunning,
      cancelSession: (id) => {
        cancelled.push(id);
      },
    },
  });
});

afterEach(async () => {
  await store.settled();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const storedSession = async (id: number) => {
  const session = await getSession(db, id);
  if (!session) throw new Error(`no session ${id}`);
  return session;
};

const createPr = async () => {
  const { id } = await store.create(repo, { kind: 'pr', prNumber: 7 });
  await store.settled();
  return storedSession(id);
};

async function pushToPr() {
  const seed = join(tmp, 'seed');
  await runGit(seed, 'checkout', 'feature');
  writeFileSync(join(seed, 'more.ts'), 'export const y = 2;\n');
  await runGit(seed, 'add', '-A');
  await runGit(seed, 'commit', '-m', 'more');
  await runGit(seed, 'push', '--force', join(tmp, 'origin.git'), 'feature:refs/pull/7/head');
  return runGit(seed, 'rev-parse', 'HEAD');
}

describe('SessionStore', () => {
  it('creates a PR session step by step up to open at the PR head; the same PR again is the same session', async () => {
    const creating = await store.create(repo, { kind: 'pr', prNumber: 7 });
    expect(creating).toMatchObject({ kind: 'pr', status: 'creating' });
    expect(creating.steps.map((s) => s.status)).toEqual([
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    expect((await store.create(repo, { kind: 'pr', prNumber: 7 })).id).toBe(creating.id);

    await store.settled();
    const open = await storedSession(creating.id);
    expect(open).toMatchObject({
      status: 'open',
      title: 'Add feature',
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      worktreeOk: true,
    });
    expect(open.worktreePath).toBe(join(home, 'worktrees', 'widgets-7'));
    expect(open.steps.every((s) => s.status === 'done')).toBe(true);
  });

  it('creates a local session from a snapshot of the working tree, its worktree named by id', async () => {
    writeFileSync(join(fixture.path, 'wip.ts'), 'export const wip = 1;\n');
    const { id } = await store.create(repo, { kind: 'local', baseRef: 'origin/main' });
    await store.settled();

    const s = await storedSession(id);
    expect(s).toMatchObject({
      kind: 'local',
      status: 'open',
      baseRef: 'origin/main',
      worktreeOk: true,
    });
    expect(s.worktreePath).toBe(join(home, 'worktrees', `widgets-local-${id}`));
    expect(existsSync(join(s.worktreePath, 'wip.ts'))).toBe(true);
  });

  it('fails the session at the failing step and leaves no worktree', async () => {
    github.fail.pr = new Error('gh: HTTP 502');
    const s = await createPr();
    expect(s).toMatchObject({ status: 'failed', error: 'gh: HTTP 502' });
    expect(s.steps[0]).toMatchObject({ status: 'failed', finishedAt: '2026-11-28T12:00:00.000Z' });
    expect(existsSync(s.worktreePath)).toBe(false);
  });

  it("rebases to the PR's new head, busy 'rebasing' until it finishes", async () => {
    const s = await createPr();
    const newHead = await pushToPr();

    const running = await store.rebase(s);
    expect(running.rebase).toMatchObject({ status: 'running', fromHead: fixture.headSha });
    expect(store.busy(running)).toBe('rebasing');
    await expect(store.rebase(running)).rejects.toThrow(RebaseConflict);

    await store.settled();
    const after = await storedSession(s.id);
    expect(after).toMatchObject({
      headSha: newHead,
      rebase: { status: 'done', result: { toHead: newHead } },
    });
    expect(await runGit(s.worktreePath, 'rev-parse', 'HEAD')).toBe(newHead);
    expect(store.busy(after)).toBeNull();
  });

  it('starts one rebase when two requests hold the same pre-rebase session', async () => {
    const s = await createPr();
    await pushToPr();

    const [a, b] = await Promise.all([storedSession(s.id), storedSession(s.id)]);
    await store.rebase(a);
    expect(store.busy(b)).toBe('rebasing');
    await expect(store.rebase(b)).rejects.toThrow(RebaseConflict);
    expect(() => store.dismissRebase(b)).toThrow(RebaseConflict);
    await store.settled();
  });

  it("is busy 'agents' while any agent runs, and refuses to rebase then", async () => {
    const s = await createPr();
    agentsRunning = true;
    expect(store.busy(s)).toBe('agents');
    await expect(store.rebase(s)).rejects.toThrow('Wait for the running agents to finish');
  });

  it('recovers at startup: a creation fails and loses its worktree; a rebase fails and the worktree goes back to the old head', async () => {
    const pr = await createPr();
    const { id: localId } = await store.create(repo, { kind: 'local', baseRef: 'origin/main' });
    await store.settled();
    const local = await storedSession(localId);
    // As if the server died mid-way: the local session's last step, the PR's rebase first step.
    const creating = local.steps.map((st, i) =>
      i === local.steps.length - 1 ? { ...st, status: 'active', finishedAt: null } : st,
    );
    db.prepare(`UPDATE sessions SET status = 'creating', steps = ? WHERE id = ?`).run(
      JSON.stringify(creating),
      localId,
    );
    const rebase = {
      status: 'running',
      fromHead: pr.headSha,
      steps: [{ label: 'Resolving PR', status: 'active', startedAt: null, finishedAt: null }],
      error: null,
      result: null,
    };
    db.prepare('UPDATE sessions SET rebase = ? WHERE id = ?').run(JSON.stringify(rebase), pr.id);
    await runGit(pr.worktreePath, 'checkout', '--detach', fixture.baseSha);

    await store.recover();

    const failed = await storedSession(localId);
    expect(failed).toMatchObject({ status: 'failed', error: 'Interrupted by a server restart' });
    expect(failed.steps.at(-1)).toMatchObject({
      status: 'failed',
      finishedAt: '2026-11-28T12:00:00.000Z',
    });
    expect(existsSync(local.worktreePath)).toBe(false);
    expect((await storedSession(pr.id)).rebase).toMatchObject({
      status: 'failed',
      error: 'Interrupted by a server restart',
      steps: [{ status: 'failed' }],
    });
    expect(await runGit(pr.worktreePath, 'rev-parse', 'HEAD')).toBe(pr.headSha);
  });

  it('closes: cancels the agents, removes the worktree, marks it closed; closing again changes nothing', async () => {
    const s = await createPr();
    const closed = await store.close(s.id);
    expect(cancelled).toEqual([s.id]);
    expect(closed).toMatchObject({ status: 'closed', closedAt: '2026-11-28T12:00:00.000Z' });
    expect(existsSync(s.worktreePath)).toBe(false);
    expect(await store.close(s.id)).toMatchObject({ status: 'closed' });
  });
});
