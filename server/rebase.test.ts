import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCliRunner } from './agents/cliRunner';
import type { SpawnAgent } from './agents/spawn';
import { buildApp } from './app';
import { openDb } from './db';
import type { ChangedFile } from './diff';
import { addDraft as storeDraft, type DraftView } from './drafts';
import type { ReviewPreview } from './posting';
import type { AgentRun } from './review/storedRuns';
import type { RebaseState, Session } from './session';
import { fakeClaude, type FakeScript, loadTranscript, withResult } from './testing/fakeClaude';
import { fakeGitHub, fakePr } from './testing/fakeGitHub';
import {
  createSessionAndWait,
  type FixtureRepo,
  makeFixtureRepo,
  runGit,
  testAppDir,
} from './testing/fixtures';

let tmp: string;
let home: string;
let root: string;
let seed: string;
let fixture: FixtureRepo;

const lines = (n: number, f: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';
const v1 = lines(10, (i) => `export const a${i} = ${i};`);

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-rebase-'));
  home = join(tmp, 'home');
  root = join(tmp, 'develops');
  seed = join(tmp, 'seed');
  mkdirSync(root, { recursive: true });
  fixture = await makeFixtureRepo(tmp, join(root, 'widgets'), 7, {
    pr: (s) => writeFileSync(join(s, 'feature.ts'), v1),
  });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// Pushes a new commit onto the PR branch, like a contributor pushing after review started.
async function pushToPr(files: Record<string, string>) {
  await runGit(seed, 'checkout', 'feature');
  for (const [file, content] of Object.entries(files)) writeFileSync(join(seed, file), content);
  await runGit(seed, 'add', '-A');
  await runGit(seed, 'commit', '-m', 'more');
  await runGit(seed, 'push', '--force', join(tmp, 'origin.git'), 'feature:refs/pull/7/head');
  return runGit(seed, 'rev-parse', 'HEAD');
}

async function openSession(opts: { scripts?: FakeScript[] } = {}) {
  const spawn = fakeClaude(...(opts.scripts ?? [{ events: loadTranscript('security-sample') }]));
  // The Cartographer runs twice per run (#20): the base map, then the slice.
  const sample = loadTranscript('cartographer-sample');
  const baseGraph = {
    layers: [{ id: 'app', label: 'App' }],
    groups: [],
    nodes: [
      {
        id: 'app',
        label: 'App',
        kind: 'controller',
        layer: 'app',
        files: ['feature.ts'],
        changed: true,
      },
    ],
    edges: [],
  };
  const baseMap = fakeClaude({ events: withResult(sample, { structured_output: baseGraph }) });
  const cartographer = fakeClaude({ events: sample });
  const routed: SpawnAgent = (cmd, args, o) => {
    const system = args[args.indexOf('--append-system-prompt') + 1] ?? '';
    if (system.startsWith('You are building the base architecture map'))
      return baseMap(cmd, args, o);
    if (system.startsWith('You are the Cartographer')) return cartographer(cmd, args, o);
    return spawn(cmd, args, o);
  };
  const github = fakeGitHub({ prs: [fakePr({ additions: 10, changedFiles: 1 })] });
  const app = buildApp({
    appDir: testAppDir,
    home,
    roots: [root],
    github,
    runner: createCliRunner({ spawn: routed, userHome: '/home/user' }),
    now: () => new Date('2026-11-28T12:00:00.000Z'),
  });
  await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
  const session = await createSessionAndWait(app, fixture.path, 7);
  return { app, github, session };
}

type App = Awaited<ReturnType<typeof openSession>>['app'];

async function rebaseAndWait(app: App, id: number): Promise<Session & { rebase: RebaseState }> {
  const res = await app.inject({ method: 'POST', url: `/api/sessions/${id}/rebase` });
  expect(res.statusCode).toBe(200);
  expect(res.json<Session>().rebase?.status).toBe('running');
  for (let i = 0; i < 500; i++) {
    const s = (await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json<Session>();
    const { rebase } = s;
    if (!rebase) throw new Error('the session has no rebase');
    if (rebase.status !== 'running') return { ...s, rebase };
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('rebase never finished');
}

const addDraft = (app: App, id: number, file: string, line: number, body: string) =>
  app
    .inject({ method: 'POST', url: `/api/sessions/${id}/drafts`, payload: { file, line, body } })
    .then((r) => r.json<DraftView>());

const drafts = (app: App, id: number) =>
  app
    .inject({ method: 'GET', url: `/api/sessions/${id}/drafts` })
    .then((r) => r.json<DraftView[]>());

describe('POST /api/sessions/:id/rebase', () => {
  it('moves the worktree and the session to the new PR head, with the merge-base recomputed', async () => {
    const { app, session } = await openSession();
    const newHead = await pushToPr({ 'feature.ts': v1 + 'export const b = 2;\n' });

    const after = await rebaseAndWait(app, session.id);

    expect(after.rebase.status).toBe('done');
    expect(after.headSha).toBe(newHead);
    expect(after.baseSha).toBe(fixture.baseSha);
    expect(after.worktreeOk).toBe(true);
    expect(after.rebase.steps.map((s) => s.status).every((s) => s === 'done')).toBe(true);
    expect(await runGit(session.worktreePath, 'rev-parse', 'HEAD')).toBe(newHead);
    expect(readFileSync(join(session.worktreePath, 'feature.ts'), 'utf8')).toContain(
      'export const b = 2;',
    );
    const files = (
      await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/files` })
    ).json<ChangedFile[]>();
    expect(files[0]?.additions).toBe(11);
    await app.close();
  });

  it('re-anchors drafts whose lines still match and flags the rest', async () => {
    const { app, session } = await openSession();
    const shifted = await addDraft(app, session.id, 'feature.ts', 3, 'about a3');
    const edited = await addDraft(app, session.id, 'feature.ts', 8, 'about a8');
    const outside = await addDraft(app, session.id, 'README.md', 1, 'about hello');
    expect(outside.onDiff).toBe(false);
    // Two lines prepended (a3 moves to line 5), a8 rewritten, README now touched by the PR.
    const v2 = '// header\n// more\n' + v1.replace('a8 = 8', 'a8 = 80');
    const newHead = await pushToPr({ 'feature.ts': v2, 'README.md': 'hello\nworld\n' });

    const after = await rebaseAndWait(app, session.id);

    expect(after.rebase.result).toMatchObject({ reanchored: 2, flagged: 1 });
    const byId = new Map((await drafts(app, session.id)).map((d) => [d.id, d]));
    expect(byId.get(shifted.id)).toMatchObject({
      line: 5,
      endLine: 5,
      anchoredSha: newHead,
      onDiff: true,
      stale: false,
    });
    expect(byId.get(outside.id)).toMatchObject({
      line: 1,
      anchoredSha: newHead,
      onDiff: true,
      stale: false,
    });
    expect(byId.get(edited.id)).toMatchObject({
      line: 8,
      body: 'about a8',
      anchoredSha: fixture.headSha,
      stale: true,
    });
    await app.close();
  });

  it('neither moves nor flags a follow-up (#23): it is not tied to a diff line', async () => {
    const { app, session } = await openSession();
    const edited = await addDraft(app, session.id, 'feature.ts', 8, 'about a8');
    const db = openDb(home);
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO agent_runs (session_id, agent_key, model, status, started_at) VALUES (?, 'follow-up', 'sonnet', 'done', '')`,
      )
      .run(session.id);
    const followUp = storeDraft(db, {
      sessionId: session.id,
      origin: 'agent',
      agentRunId: Number(lastInsertRowid),
      state: 'suggested',
      file: 'feature.ts',
      line: 8,
      endLine: 8,
      body: 'Still stands.',
      suggestedFix: null,
      anchoredSha: fixture.headSha,
      onDiff: false,
      followUp: { threadNodeId: 'PRRT_1', commentId: '102' },
    });
    db.close();
    await pushToPr({ 'feature.ts': v1.replace('a8 = 8', 'a8 = 80') });

    const after = await rebaseAndWait(app, session.id);

    expect(after.rebase.result).toMatchObject({ reanchored: 0, flagged: 1 });
    const byId = new Map((await drafts(app, session.id)).map((d) => [d.id, d]));
    expect(byId.get(edited.id)?.stale).toBe(true);
    expect(byId.get(followUp.id)).toMatchObject({
      line: 8,
      anchoredSha: fixture.headSha,
      stale: false,
    });
    await app.close();
  });

  it('does not post flagged drafts', async () => {
    const { app, session } = await openSession();
    await addDraft(app, session.id, 'feature.ts', 8, 'about a8');
    await pushToPr({ 'feature.ts': v1.replace('a8 = 8', 'a8 = 80') });
    await rebaseAndWait(app, session.id);

    const preview = (
      await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/post-preview` })
    ).json<ReviewPreview>();

    expect(preview.comments).toEqual([]);
    expect(preview.body).toBe('');
    await app.close();
  });

  it('offers re-runs for finished agents when files changed, and none when nothing did', async () => {
    const clean = withResult(loadTranscript('security-sample'), {
      structured_output: { summary: 'Fine.', findings: [], rulesUsed: [] },
    });
    const { app, session } = await openSession({ scripts: [{ events: clean }] });
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/review` });
    for (let i = 0; i < 300; i++) {
      const runs = (
        await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/agents` })
      ).json<AgentRun[]>();
      if (runs.length > 1 && runs.every((r) => r.status === 'done')) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const unchanged = await rebaseAndWait(app, session.id);
    expect(unchanged.rebase.result).toMatchObject({ changedFiles: [], rerun: [] });

    await pushToPr({ 'feature.ts': v1 + 'export const b = 2;\n', 'extra.ts': 'x\n' });
    const after = await rebaseAndWait(app, session.id);
    expect(after.rebase.result?.changedFiles).toEqual(['extra.ts', 'feature.ts']);
    expect(after.rebase.result?.rerun.map((a) => a.key)).toEqual([
      'security',
      'performance',
      'standards',
      'domain',
      'cartographer',
    ]);
    expect(after.rebase.result?.rerun[0]).toEqual({ key: 'security', name: 'Security' });
    await app.close();
  });

  it("offers only the Cartographer when the new commits change no file of the PR's diff (main merged in)", async () => {
    const clean = withResult(loadTranscript('security-sample'), {
      structured_output: { summary: 'Fine.', findings: [], rulesUsed: [] },
    });
    const { app, session } = await openSession({ scripts: [{ events: clean }] });
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/review` });
    for (let i = 0; i < 300; i++) {
      const runs = (
        await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/agents` })
      ).json<AgentRun[]>();
      if (runs.length > 1 && runs.every((r) => r.status === 'done')) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    // Merging main into the PR brings in main's later.md; the PR's own diff (feature.ts) is unchanged.
    await runGit(seed, 'checkout', 'feature');
    await runGit(seed, 'merge', '--no-edit', 'main');
    await runGit(seed, 'push', '--force', join(tmp, 'origin.git'), 'feature:refs/pull/7/head');
    const after = await rebaseAndWait(app, session.id);
    expect(after.rebase.result?.changedFiles).toEqual(['later.md']);
    expect(after.rebase.result?.rerun.map((a) => a.key)).toEqual(['cartographer']);
    await app.close();
  });

  it('leaves the session usable at its old head when a step fails', async () => {
    const { app, github, session } = await openSession();
    const draft = await addDraft(app, session.id, 'feature.ts', 3, 'about a3');
    await pushToPr({ 'feature.ts': 'changed\n' + v1 });
    github.fail.pr = new Error('gh: could not resolve PR');

    const after = await rebaseAndWait(app, session.id);

    expect(after.rebase.status).toBe('failed');
    expect(after.rebase.error).toContain('could not resolve PR');
    expect(after.rebase.steps[0]).toMatchObject({ label: 'Resolving PR', status: 'failed' });
    expect(after).toMatchObject({ status: 'open', headSha: fixture.headSha, worktreeOk: true });
    expect(await runGit(session.worktreePath, 'rev-parse', 'HEAD')).toBe(fixture.headSha);
    expect((await drafts(app, session.id))[0]).toMatchObject({
      id: draft.id,
      line: 3,
      stale: false,
    });
    await app.close();
  });

  it('can be dismissed once finished', async () => {
    const { app, session } = await openSession();
    await rebaseAndWait(app, session.id);

    const res = await app.inject({ method: 'DELETE', url: `/api/sessions/${session.id}/rebase` });

    expect(res.statusCode).toBe(204);
    expect(
      (await app.inject({ method: 'GET', url: `/api/sessions/${session.id}` })).json<Session>()
        .rebase,
    ).toBeNull();
    await app.close();
  });

  it('refuses while agents are running', async () => {
    const { app, session } = await openSession({
      scripts: [{ events: loadTranscript('security-sample').slice(0, 1), hang: true }],
    });
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/review` });

    const res = await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/rebase` });

    expect(res.statusCode).toBe(409);
    await app.close();
  });
});
