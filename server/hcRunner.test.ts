import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createHcRunner } from './agents/hcRunner';
import { buildApp } from './app';
import { exec } from './exec';
import { parseJson } from './json';
import type { AgentRun } from './review/storedRuns';
import { fakeGitHub, fakePr } from './testing/fakeGitHub';
import { type FakeHc, fakeHc, type HcRun, writeSessionLog } from './testing/fakeHc';
import { createSessionAndWait, makeFixtureRepo, testAppDir } from './testing/fixtures';

// The hc backend wired into the app (spec §6.8): runs go through hc terminals named
// review-<pr>-<reviewer>, and "Open in terminal" attaches to the running one.

let tmp: string;
let home: string;
let root: string;
let repoPath: string;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-hc-'));
  home = join(tmp, 'home');
  root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
  repoPath = join(root, 'widgets');
  await makeFixtureRepo(tmp, repoPath);
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const prGitHub = () =>
  fakeGitHub({ prs: [fakePr({ author: 'bob', additions: 1, changedFiles: 1 })] });

const result = {
  summary: 'Looks fine.',
  findings: [
    { severity: 'minor', file: 'feature.ts', line: 1, title: 'Naming', body: 'Could be clearer.' },
  ],
  rulesUsed: [],
};

async function open(
  onRun: (run: HcRun) => void,
  withTerminals = true,
  runnerFallback?: string,
  repo = repoPath,
  userHome = '/home/user',
) {
  const hc = fakeHc(onRun);
  const opened: string[] = [];
  const app = buildApp({
    appDir: testAppDir,
    home,
    roots: [root],
    github: prGitHub(),
    runner: createHcRunner({
      exec: hc.exec,
      spawn: hc.spawn,
      userHome,
      runsDir: join(home, 'runs'),
    }),
    ...(withTerminals && {
      terminals: {
        open: async (name: string) => {
          opened.push(name);
        },
      },
    }),
    ...(runnerFallback !== undefined && { runnerFallback }),
  });
  await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: repo } });
  const session = await createSessionAndWait(app, repo, 7);
  return { app, hc, opened, session };
}

type App = ReturnType<typeof buildApp>;

async function waitFor(app: App, sessionId: number, status: string) {
  for (let i = 0; i < 200; i++) {
    const runs = (
      await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/agents` })
    ).json<AgentRun[]>();
    if (runs[0]?.status === status) return runs;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`run never reached ${status}`);
}

// The argv of the first `hc run`.
function hcRunCall(hc: FakeHc) {
  const call = hc.calls.find((c) => c[1] === 'run');
  if (!call) throw new Error('hc run was not called');
  return call;
}

// What a run's dir holds when claude starts: task.md, and its diff files in name order.
function runDirOf(run: HcRun) {
  const dir = dirname(run.findingsPath);
  const diffDir = join(dir, 'diff');
  const names = existsSync(diffDir)
    ? readdirSync(diffDir).toSorted((x, y) => x.localeCompare(y))
    : [];
  return {
    name: run.name,
    task: readFileSync(join(dir, 'task.md'), 'utf8'),
    diffs: names.map((n) => readFileSync(join(diffDir, n), 'utf8')),
    hasDiffDir: existsSync(diffDir),
  };
}

const gitDiff = async (repo: string, baseSha: string, headSha: string) =>
  (
    await exec('git', ['diff', '-M', '--no-color', '--no-ext-diff', baseSha, headSha, '--', '.'], {
      cwd: repo,
    })
  ).stdout;

describe('hc backend: the diff as files (#90)', () => {
  const twoFiles = {
    pr: (seed: string) => {
      writeFileSync(join(seed, 'a.ts'), 'export const a = 1;\nexport const b = 2;\n');
      writeFileSync(join(seed, 'README.md'), 'hello\nworld\n');
    },
  };

  it("gives a reviewer one diff file per changed file, which together are the PR's diff, and a task.md without hunks", async () => {
    const repo = join(root, 'two');
    const fixture = await makeFixtureRepo(join(tmp, 'two'), repo, 7, twoFiles);
    const seen: ReturnType<typeof runDirOf>[] = [];
    const { app, session } = await open(
      (run) => {
        seen.push(runDirOf(run));
        run.status('working');
        run.writeFindings(result);
        run.status('done');
      },
      true,
      undefined,
      repo,
    );
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/security/run` });
    await waitFor(app, session.id, 'done');
    await app.close();

    const diff = await gitDiff(repo, session.baseSha, fixture.headSha);
    expect(seen[0]?.diffs).toHaveLength(2);
    expect(seen[0]?.diffs.join('')).toBe(diff);
    expect(seen[0]?.task).not.toContain('@@ ');
    expect(seen[0]?.task).toMatch(/M\tREADME\.md\t\+1 -0\tdiff\/001-README\.md\.diff/);
    expect(seen[0]?.task).toMatch(/A\ta\.ts\t\+2 -0\tdiff\/002-a\.ts\.diff/);
  });

  it('gives the Cartographer slice the diff files, and its base-map phase none', async () => {
    const graph = {
      layers: [{ id: 'code', label: 'Code' }],
      groups: [],
      nodes: [
        {
          id: 'feature',
          label: 'Feature',
          kind: 'service',
          layer: 'code',
          files: ['feature.ts'],
          changed: false,
        },
      ],
      edges: [],
    };
    const seen: ReturnType<typeof runDirOf>[] = [];
    const { app, session } = await open((run) => {
      seen.push(runDirOf(run));
      run.status('working');
      run.writeFindings(graph);
      run.status('done');
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/agents/cartographer/run`,
    });
    await waitFor(app, session.id, 'done');
    await app.close();

    expect(seen.map((s) => [s.name.replace(/-[0-9a-f]{6}$/, ''), s.diffs.length])).toEqual([
      ['review-7-base-map', 0],
      ['review-7-cartographer', 1],
    ]);
    expect(seen[1]?.diffs[0]).toMatch(/^diff --git a\/feature\.ts b\/feature\.ts\n/);
  });

  it('writes no diff files for a stats-only PR, and the index says so', async () => {
    const repo = join(root, 'large');
    await makeFixtureRepo(join(tmp, 'large'), repo, 7, {
      ...twoFiles,
      baseFiles: { '.pr-review/config.json': JSON.stringify({ largePrThreshold: 1 }) },
    });
    const seen: ReturnType<typeof runDirOf>[] = [];
    const { app, session } = await open(
      (run) => {
        seen.push(runDirOf(run));
        run.status('working');
        run.writeFindings(result);
        run.status('done');
      },
      true,
      undefined,
      repo,
    );
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/security/run` });
    await waitFor(app, session.id, 'done');
    await app.close();

    expect(seen[0]?.hasDiffDir).toBe(false);
    expect(seen[0]?.task).toMatch(/Not included: this is a large PR/);
    expect(seen[0]?.task).toContain('No diff files');
  });
});

describe('hc backend in the app', () => {
  it('runs a reviewer in a terminal named review-<pr>-<reviewer>, labelled by PR, and stores its findings', async () => {
    const { app, hc, session } = await open((run) => {
      run.status('working');
      run.writeFindings(result);
      run.status('done');
    });
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/security/run` });
    const [run] = await waitFor(app, session.id, 'done');
    expect(run).toMatchObject({ agentKey: 'security', verdict: 'clean', summary: 'Looks fine.' });
    expect(run?.findings).toHaveLength(1);

    const call = hcRunCall(hc);
    // review-<pr>-<reviewer>-<repo hash>: the same PR number in another repo gets another terminal.
    expect(call[call.indexOf('--name') + 1]).toMatch(/^review-7-security-[0-9a-f]{6}$/);
    expect(call).toEqual(expect.arrayContaining(['--label', 'pr=7']));
    expect(call[call.indexOf('--cwd') + 1]).toBe(session.worktreePath);
    await app.close();
  });

  it("stores the input split and turns from claude's session log, and no cost", async () => {
    const userHome = join(tmp, 'user');
    const usage = (fresh: number, read: number, write: number, output: number) => ({
      input_tokens: fresh,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: write,
      output_tokens: output,
    });
    const assistant = (id: string, u: object) => ({ type: 'assistant', message: { id, usage: u } });
    const { app, session } = await open(
      (run) => {
        run.status('working');
        // m1 repeats its usage per content block: one turn.
        writeSessionLog(userHome, run.sessionId, [
          assistant('m1', usage(2, 100, 10, 40)),
          assistant('m1', usage(2, 100, 10, 40)),
          assistant('m2', usage(3, 200, 20, 8)),
        ]);
        run.writeFindings(result);
        run.status('done');
      },
      true,
      undefined,
      repoPath,
      userHome,
    );
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/security/run` });
    const [run] = await waitFor(app, session.id, 'done');
    expect(run).toMatchObject({
      inputTokens: 5 + 300 + 30,
      freshInputTokens: 5,
      cacheReadTokens: 300,
      cacheCreationTokens: 30,
      outputTokens: 48,
      numTurns: 2,
      costUsd: null,
    });
    await app.close();
  });

  it('opens a running reviewer in a terminal, and says which command does it', async () => {
    const { app, opened, session } = await open((run) => run.status('working'));
    expect((await app.inject({ method: 'GET', url: '/api/runner' })).json()).toEqual({
      terminals: true,
      fallback: null,
    });

    const url = `/api/sessions/${session.id}/agents/security/terminal`;
    expect((await app.inject({ method: 'POST', url })).statusCode).toBe(409); // not running yet

    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/security/run` });
    await waitFor(app, session.id, 'working');
    const res = await app.inject({ method: 'POST', url });
    expect(res.statusCode).toBe(200);
    const name = opened[0];
    expect(name).toMatch(/^review-7-security-[0-9a-f]{6}$/);
    expect(res.json()).toEqual({ command: `hc attach ${name}` });
    await app.close();
  });

  it('names terminals per repo, so PR #7 in two repos runs side by side', async () => {
    const otherPath = join(root, 'gadgets');
    await makeFixtureRepo(join(tmp, 'other'), otherPath);
    const names: string[] = [];
    for (const repo of [repoPath, otherPath]) {
      home = join(tmp, `home-${names.length}`); // gh names both repos "widgets": keep their worktrees apart
      const { app, hc, session } = await open(
        (run) => run.status('working'),
        true,
        undefined,
        repo,
      );
      await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/security/run` });
      await waitFor(app, session.id, 'working');
      const call = hcRunCall(hc);
      const name = call[call.indexOf('--name') + 1];
      if (name === undefined) throw new Error('hc run has no --name');
      names.push(name);
      await app.close();
    }
    expect(names[0]).not.toBe(names[1]);
    expect(names.every((n) => n.length <= 32)).toBe(true);
  });

  it("runs the Cartographer's base map under its own terminal name, then the slice", async () => {
    const graph = {
      layers: [{ id: 'code', label: 'Code' }],
      groups: [],
      nodes: [
        {
          id: 'feature',
          label: 'Feature',
          kind: 'service',
          layer: 'code',
          files: ['feature.ts'],
          changed: false,
        },
      ],
      edges: [],
    };
    const { app, hc, session } = await open((run) => {
      run.status('working');
      run.writeFindings(graph);
      run.status('done');
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/agents/cartographer/run`,
    });
    const [run] = await waitFor(app, session.id, 'done');
    expect(run).toMatchObject({ agentKey: 'cartographer', error: null });
    const runs = hc.calls
      .filter((c) => c[1] === 'run')
      .map((c) => [c[c.indexOf('--name') + 1], c[c.indexOf('--cwd') + 1]]);
    expect(runs).toHaveLength(2);
    expect(runs[0]?.[0]).toMatch(/^review-7-base-map-[0-9a-f]{6}$/);
    expect(runs[0]?.[1]).not.toBe(session.worktreePath); // the base checkout
    expect(runs[1]).toEqual([
      expect.stringMatching(/^review-7-cartographer-[0-9a-f]{6}$/),
      session.worktreePath,
    ]);
    await app.close();
  });

  it('opens an extra reviewer (.pr-review/reviewers) in a terminal too', async () => {
    const extraPath = join(root, 'shop');
    await makeFixtureRepo(join(tmp, 'shop'), extraPath, 7, {
      baseFiles: { '.pr-review/reviewers/a11y.md': '# Accessibility\n\nCheck labels.\n' },
    });
    const { app, opened, session } = await open(
      (run) => run.status('working'),
      true,
      undefined,
      extraPath,
    );
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/a11y/run` });
    await waitFor(app, session.id, 'working');
    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/agents/a11y/terminal`,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(opened[0]).toMatch(/^review-7-a11y-[0-9a-f]{6}$/);
    await app.close();
  });

  it('has no terminals without the hc backend, and says why hc was not used', async () => {
    const { app, session } = await open(() => {}, false, 'hc is not on PATH');
    expect((await app.inject({ method: 'GET', url: '/api/runner' })).json()).toEqual({
      terminals: false,
      fallback: 'hc is not on PATH',
    });
    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/agents/security/terminal`,
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('explains a selection through an hc terminal too (#25)', async () => {
    const { app, hc, session } = await open((run) => {
      run.status('working');
      run.writeFindings({ explanation: 'Exports `x`.', symbols: [] });
      run.status('done');
    });
    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/explain`,
      payload: { path: 'feature.ts', line: 1, endLine: 1 },
    });
    const events = res.body
      .trim()
      .split('\n')
      .map((l) => parseJson(l));
    expect(events).toEqual([
      { step: 'waiting' },
      { step: 'working' },
      { explanation: 'Exports `x`.', symbols: [], cached: false },
    ]);
    const call = hcRunCall(hc);
    expect(call).toEqual(expect.arrayContaining(['--label', 'pr=7']));
    expect(call[call.indexOf('--cwd') + 1]).toBe(session.worktreePath);
    await app.close();
  });
});
