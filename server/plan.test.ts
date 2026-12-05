import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from './app';
import { type Db, openDb } from './db';
import { type Exec, exec as realExec } from './exec';
import { ConfigError } from './review/config';
import { FOLLOW_UP } from './review/followUp';
import { reviewPlan } from './review/plan';
import type { AgentRun } from './review/storedRuns';
import { getSession } from './sessions';
import { type FakeGitHub, fakeGitHub, fakePr } from './testing/fakeGitHub';
import { createSessionAndWait, makeFixtureRepo, testAppDir } from './testing/fixtures';

// The Review plan: a session's agents, repo config and review context, resolved once.

let tmp: string;
let home: string;
let root: string;
// What the last openSession opened, closed after each test.
let openedDb: Db | undefined;
let openedApp: ReturnType<typeof buildApp> | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-plan-'));
  home = join(tmp, 'home');
  root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
});

afterEach(async () => {
  await openedApp?.close();
  openedApp = undefined;
  openedDb?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const EXTRA = { '.pr-review/reviewers/a11y.md': '# Accessibility\n\nCheck labels.\n' };

// An open PR session over a fixture repo; `exec` counts every git call made after it opened.
async function openSession(baseFiles: Record<string, string> = EXTRA) {
  const github = fakeGitHub({
    prs: [fakePr({ title: 'Change', closingIssues: [{ number: 3, url: 'https://x/issues/3' }] })],
  });
  github.issues.set('https://x/issues/3', { title: 'Bug', body: 'It breaks' });
  const fixture = await makeFixtureRepo(tmp, join(root, 'widgets'), 7, { baseFiles });
  const app = buildApp({ appDir: testAppDir, home, roots: [root], github });
  openedApp = app;
  await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
  const { id } = await createSessionAndWait(app, fixture.path, 7);
  const db = openDb(home);
  openedDb = db;
  const gitCalls: string[][] = [];
  const exec: Exec = (cmd, args, o) => {
    gitCalls.push(args);
    return realExec(cmd, args, o);
  };
  const session = await getSession(db, id);
  if (!session) throw new Error(`no session ${id}`);
  return { app, db, github, exec, gitCalls, session };
}

const ops = (calls: FakeGitHub['calls'], op: string) => calls.filter((c) => c.op === op).length;

describe('reviewPlan', () => {
  it('lists the built-in reviewers, the extra reviewers, then the Cartographer, each found by key', async () => {
    const { db, github, exec, session } = await openSession();
    const plan = await reviewPlan({ db, exec, github }, session);
    expect(plan.agents.map((a) => a.key)).toEqual([
      'security',
      'performance',
      'standards',
      'domain',
      'a11y',
      'cartographer',
    ]);
    expect(plan.agent('a11y')?.name).toBe('Accessibility');
    expect(plan.agent('cartographer')?.name).toBe('Cartographer');
    expect(plan.agent('nope')).toBeUndefined();
  });

  it('parses the config with the extra reviewers as known keys, and reports files that are not reviewers', async () => {
    const { db, github, exec, session } = await openSession({
      ...EXTRA,
      '.pr-review/reviewers/security.md': 'Shadowing a built-in.\n',
      '.pr-review/config.json': JSON.stringify({ reviewers: { a11y: { model: 'haiku' } } }),
    });
    const plan = await reviewPlan({ db, exec, github }, session);
    expect(plan.config).toEqual({
      ok: true,
      config: expect.objectContaining({ reviewers: { a11y: { model: 'haiku' } } }) as unknown,
    });
    expect(plan.reviewerErrors).toEqual([
      '.pr-review/reviewers/security.md: "security" is a built-in agent; rename the file',
    ]);
    const a11y = plan.agent('a11y');
    if (!a11y) throw new Error('no a11y agent');
    expect((await plan.brief(a11y)).spec.model).toBe('haiku');
  });

  it('gathers the review context once for every agent briefed from it', async () => {
    const { db, github, exec, session } = await openSession();
    const before = github.calls.length;
    const plan = await reviewPlan({ db, exec, github }, session);
    const briefs = await Promise.all(plan.agents.map((a) => plan.brief(a)));
    const calls = github.calls.slice(before);
    expect(ops(calls, 'pr')).toBe(1);
    expect(ops(calls, 'issue')).toBe(1);
    expect(ops(calls, 'reviewThreads')).toBe(1);
    expect(
      briefs.every((b) => b.prompt.includes('### Title\nChange') && b.prompt.includes('#3 Bug')),
    ).toBe(true);
    // Per agent: its own system prompt, task and rules.
    expect(briefs[0]?.spec.systemPrompt).toMatch(/^You are the Security reviewer/);
    expect(briefs[4]?.spec.systemPrompt).toMatch(/^You are the Accessibility reviewer/);
    expect(briefs[5]?.prompt).toMatch(/^Map the system around pull request #7/);
    expect(briefs[3]?.rules.missing).toMatch(/No domain rules found/);
  });

  it('gives the reviewers, the Cartographer and the follow-up agent the diff in their prompt as data too (#90)', async () => {
    const { db, github, exec, session } = await openSession();
    const plan = await reviewPlan({ db, exec, github }, session);
    const briefs = await Promise.all([...plan.agents, FOLLOW_UP].map((a) => plan.brief(a)));
    const { stdout } = await realExec(
      'git',
      ['diff', '-M', '--no-color', '--no-ext-diff', session.baseSha, session.headSha, '--', '.'],
      { cwd: session.repo },
    );
    const changed = (stdout.match(/^diff --git /gm) ?? []).length;
    expect(changed).toBeGreaterThan(0);
    for (const { diff: d, prompt } of briefs) {
      expect(d.diff).toBe(stdout);
      expect(d.files).toHaveLength(changed);
      expect(prompt.lastIndexOf(d.section)).toBeGreaterThan(0);
      const entries = d.files.map((f) => `${f.entry}\n`);
      for (const entry of entries) expect(d.section).toContain(entry);
    }
  });

  it('reads the extra reviewers once, from the base commit, for agents, config and context', async () => {
    const { db, github, exec, gitCalls, session } = await openSession();
    const plan = await reviewPlan({ db, exec, github }, session);
    await Promise.all(plan.agents.map((a) => plan.brief(a)));
    expect(gitCalls.filter((a) => a.join(' ').includes('.pr-review/reviewers/'))).toEqual([
      ['ls-tree', '--name-only', '-z', `${session.baseSha}:.pr-review/reviewers/`],
      ['show', `${session.baseSha}:.pr-review/reviewers/a11y.md`],
    ]);
  });

  it('fails every brief with an invalid config, before asking GitHub', async () => {
    const { db, github, exec, session } = await openSession({ '.pr-review/config.json': '{ nope' });
    const before = github.calls.length;
    const plan = await reviewPlan({ db, exec, github }, session);
    expect(plan.config).toEqual({
      ok: false,
      error: expect.stringMatching(/^Invalid \.pr-review\/config\.json/) as unknown,
    });
    const [first] = plan.agents;
    if (!first) throw new Error('no agents');
    await expect(plan.brief(first)).rejects.toBeInstanceOf(ConfigError);
    expect(github.calls).toHaveLength(before);
  });
});

describe('POST /api/sessions/:id/review', () => {
  it('asks GitHub for the PR and its review threads once for all the runs it starts', async () => {
    const { app, github, session } = await openSession();
    const before = github.calls.length;
    const started = (
      await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/review` })
    ).json<unknown>();
    expect(started).toHaveLength(6);
    // No runner: each run fails once its brief is made, so all have gathered context by then.
    for (let i = 0; i < 300; i++) {
      const runs = (
        await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/agents` })
      ).json<AgentRun[]>();
      if (runs.every((r) => r.status === 'done' || r.status === 'error')) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const calls = github.calls.slice(before);
    expect(ops(calls, 'pr')).toBe(1);
    expect(ops(calls, 'reviewThreads')).toBe(1);
  });
});
