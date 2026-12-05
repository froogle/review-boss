import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCliRunner } from './agents/cliRunner';
import type { SpawnAgent } from './agents/spawn';
import { buildApp } from './app';
import { openDb } from './db';
import { type JsonObject, parseJson, readStoredJson } from './json';
import type { SessionDiagram } from './review/sessionDiagram';
import type { AgentRun } from './review/storedRuns';
import { fakeClaude, loadTranscript, withResult } from './testing/fakeClaude';
import { fakeGitHub, fakePr } from './testing/fakeGitHub';
import {
  createSessionAndWait,
  type FixtureRepo,
  makeFixtureRepo,
  runGit,
  testAppDir,
} from './testing/fixtures';

// Spec §7 Caching: the base architecture map is cached per repo + base SHA; later sessions
// only compute the change-centric slice on top of it; Regenerate map forces a fresh base map.

let tmp: string;
let home: string;
let root: string;
let fixture: FixtureRepo;

const cartographerSample = loadTranscript('cartographer-sample');
const securitySample = loadTranscript('security-sample');
const baseGraph = {
  layers: [
    { id: 'routes', label: 'Routes' },
    { id: 'storage', label: 'Storage' },
  ],
  groups: [],
  nodes: [
    {
      id: 'http-app',
      label: 'Fastify app',
      kind: 'controller',
      layer: 'routes',
      files: ['server/app.ts'],
      changed: true,
    },
    {
      id: 'sqlite',
      label: 'SQLite',
      kind: 'db',
      layer: 'storage',
      files: ['server/db.ts'],
      changed: false,
    },
  ],
  edges: [{ from: 'http-app', to: 'sqlite', label: 'queries' }],
};

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-archmap-'));
  home = join(tmp, 'home');
  root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
  fixture = await makeFixtureRepo(tmp, join(root, 'widgets'), 8);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const prGitHub = () =>
  fakeGitHub({
    prs: [8, 9].map((number) => fakePr({ number, author: 'bob', additions: 1, changedFiles: 1 })),
  });

const system = (args: string[]) => args[args.indexOf('--append-system-prompt') + 1] ?? '';

function setup(baseEvents = withResult(cartographerSample, { structured_output: baseGraph })) {
  const base = fakeClaude({ events: baseEvents });
  const slice = fakeClaude({ events: cartographerSample });
  const security = fakeClaude({ events: securitySample });
  const baseCheckouts: string[] = []; // HEAD of the base-map run's cwd, read when it starts
  const spawn: SpawnAgent = (cmd, args, opts) => {
    const s = system(args);
    if (s.startsWith('You are building the base architecture map')) {
      baseCheckouts.push(
        execFileSync('git', ['rev-parse', 'HEAD'], { cwd: opts.cwd }).toString().trim(),
      );
      return base(cmd, args, opts);
    }
    if (s.startsWith('You are the Cartographer')) return slice(cmd, args, opts);
    return security(cmd, args, opts);
  };
  const clock = { now: new Date('2026-11-28T12:00:00.000Z') };
  const app = buildApp({
    appDir: testAppDir,
    home,
    roots: [root],
    github: prGitHub(),
    runner: createCliRunner({ spawn, userHome: '/home/user' }),
    now: () => clock.now,
  });
  return { app, base, slice, clock, baseCheckouts };
}

type App = ReturnType<typeof buildApp>;

async function open(app: App, pr = 8) {
  await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
  return createSessionAndWait(app, fixture.path, pr);
}

async function cartographerDone(app: App, sessionId: number, previousRunId = 0) {
  for (let i = 0; i < 300; i++) {
    const runs = (
      await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/agents` })
    ).json<AgentRun[]>();
    const run = runs.find((r) => r.agentKey === 'cartographer');
    if (
      run !== undefined &&
      run.id > previousRunId &&
      (run.status === 'done' || run.status === 'error')
    )
      return run;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('cartographer never finished');
}

async function mapSession(app: App, pr = 8) {
  const session = await open(app, pr);
  await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/review` });
  const run = await cartographerDone(app, session.id);
  return { session, run };
}

async function closeAndMapAgain(app: App, sessionId: number) {
  await app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/close` });
  return mapSession(app);
}

describe('base architecture map cache', () => {
  it('builds the base map once, then later sessions on the same base only compute the slice', async () => {
    const { app, base, slice, baseCheckouts } = setup();
    const first = await mapSession(app);
    expect(first.run).toMatchObject({ status: 'done', error: null, step: 'slice' });

    // First session: a base-map run at the base SHA, then the slice on top of it.
    expect(base.calls).toHaveLength(1);
    const [baseCall] = base.calls;
    if (!baseCall) throw new Error('no base-map run');
    // The cached, repo-wide map is built in a temporary checkout of the BASE commit, never the
    // PR head (which the PR author controls), and that checkout is removed afterwards.
    expect(baseCall.cwd).not.toBe(first.session.worktreePath);
    expect(baseCall.cwd.startsWith(home)).toBe(true);
    expect(baseCheckouts).toEqual([fixture.baseSha]);
    expect(existsSync(baseCall.cwd)).toBe(false);
    expect(
      execFileSync('git', ['worktree', 'list'], { cwd: fixture.path }).toString(),
    ).not.toContain(baseCall.cwd);
    expect(baseCall.args[1]).toContain(fixture.baseSha);
    // The PR's changed file names are PR-controlled: they sit inside the untrusted fence.
    const basePrompt = baseCall.args[1] ?? '';
    expect(basePrompt.indexOf('feature.ts')).toBeGreaterThan(
      basePrompt.indexOf('<untrusted-pr-content>'),
    );
    expect(basePrompt.indexOf('feature.ts')).toBeLessThan(
      basePrompt.indexOf('</untrusted-pr-content>'),
    );
    expect(slice.calls).toHaveLength(1);
    const [sliceCall] = slice.calls;
    if (!sliceCall) throw new Error('no slice run');
    const slicePrompt = sliceCall.args[1];
    expect(slicePrompt).toMatch(/^Map the system around pull request #8\./);
    expect(slicePrompt).toContain('<base-architecture-map');
    expect(slicePrompt).toContain('"id":"sqlite"');
    expect(slicePrompt).toContain('{"id":"storage","label":"Storage"}'); // its layers, to reuse
    expect(system(sliceCall.args)).toMatch(/base architecture map/);
    expect(system(sliceCall.args)).toMatch(/Reuse the base map's layers and groups/);
    // The base map is asked for the project's own layers and feature groups (#23).
    expect(system(baseCall.args)).toMatch(/ordered from the user-facing side/);
    expect(system(baseCall.args)).toMatch(/feature groups/);
    // Both runs' cost is the Cartographer run's cost.
    expect(first.run.costUsd).toBeCloseTo(2 * 0.00547089, 8);
    // The session diagram is the slice, not the base map.
    const diagram = (
      await app.inject({ method: 'GET', url: `/api/sessions/${first.session.id}/diagram` })
    ).json<SessionDiagram>();
    expect(diagram.graph.nodes).toHaveLength(10);

    // A later session with the same base reuses the cached map: only the slice runs.
    const second = await closeAndMapAgain(app, first.session.id);
    expect(second.run.status).toBe('done');
    expect(base.calls).toHaveLength(1);
    expect(slice.calls).toHaveLength(2);
    expect(slice.calls[1]?.args[1]).toContain('"id":"sqlite"');
    expect(second.run.costUsd).toBeCloseTo(0.00547089, 8);
    await app.close();
  });

  it('keeps the cached map across a server restart', async () => {
    const one = setup();
    const first = await mapSession(one.app);
    await one.app.inject({ method: 'POST', url: `/api/sessions/${first.session.id}/close` });
    await one.app.close();

    const two = setup();
    await mapSession(two.app);
    expect(two.base.calls).toHaveLength(0);
    expect(two.slice.calls).toHaveLength(1);
    await two.app.close();
  });

  it('Regenerate map forces a fresh base map; a plain retry reuses the cache', async () => {
    const { app, base, slice } = setup();
    const { session, run } = await mapSession(app);

    const retry = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/agents/cartographer/run`,
    });
    expect(retry.statusCode).toBe(200);
    const retried = await cartographerDone(app, session.id, run.id);
    expect(base.calls).toHaveLength(1);

    const regen = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/agents/cartographer/run`,
      payload: { regenerateBaseMap: true },
    });
    expect(regen.statusCode).toBe(200);
    expect((await cartographerDone(app, session.id, retried.id)).status).toBe('done');
    expect(base.calls).toHaveLength(2);
    expect(slice.calls).toHaveLength(3);
    await app.close();
  });

  it('reuses a map built for an ancestor of the new base, but not one older than 14 days', async () => {
    const { app, base, clock } = setup();
    const first = await mapSession(app);

    // PR #9 branches off main's tip, one commit after PR #8's base.
    const seed = join(tmp, 'seed');
    await runGit(seed, 'checkout', '-b', 'feature-9', 'main');
    writeFileSync(join(seed, 'nine.ts'), 'export const nine = 9;\n');
    await runGit(seed, 'add', '.');
    await runGit(seed, 'commit', '-m', 'nine');
    await runGit(seed, 'push', join(tmp, 'origin.git'), 'feature-9:refs/pull/9/head');

    clock.now = new Date('2026-12-05T12:00:00.000Z'); // 7 days later
    const nine = await mapSession(app, 9);
    expect(nine.session.baseSha).not.toBe(first.session.baseSha);
    expect(base.calls).toHaveLength(1);

    clock.now = new Date('2026-12-13T12:00:00.000Z'); // 15 days after the map was built
    await app.inject({ method: 'POST', url: `/api/sessions/${nine.session.id}/close` });
    await mapSession(app, 9);
    expect(base.calls).toHaveLength(2);
    await app.close();
  });

  it('rebuilds a cached map that predates the current map contract (#28): no layers and groups, or an older version', async () => {
    const { app, base } = setup();
    const first = await mapSession(app);
    expect(base.calls).toHaveLength(1);
    const db = openDb(home);
    const rewrite = (f: (g: JsonObject) => JsonObject) => {
      const row = db
        .prepare<[], { g: string }>('SELECT graph_json AS g FROM architecture_maps')
        .get();
      if (!row) throw new Error('no cached map');
      db.prepare('UPDATE architecture_maps SET graph_json = ?').run(
        JSON.stringify(f(readStoredJson<JsonObject>(row.g))),
      );
    };

    // A map cached before #23: no layers or groups (and no version).
    rewrite(({ layers: _l, groups: _g, version: _v, ...old }) => old);
    const second = await closeAndMapAgain(app, first.session.id);
    expect(base.calls).toHaveLength(2);

    // A #23 map (layers, but no contract version): also rebuilt, for the newer prompt guidance.
    rewrite(({ version: _v, ...old }) => old);
    const third = await closeAndMapAgain(app, second.session.id);
    expect(base.calls).toHaveLength(3);

    // A #28 map (version 2, groups one level deep): rebuilt for nested groups (#35).
    rewrite((old) => ({ ...old, version: 2 }));
    const fourth = await closeAndMapAgain(app, third.session.id);
    expect(base.calls).toHaveLength(4);

    // A current map is reused.
    await closeAndMapAgain(app, fourth.session.id);
    expect(base.calls).toHaveLength(4);
    db.close();
    await app.close();
  });

  it('asks for a config & i18n layer, groups by page or feature, and a why per edge (#28)', async () => {
    const { app, base, slice } = setup();
    await mapSession(app);
    for (const call of [base.calls[0], slice.calls[0]]) {
      if (!call) throw new Error('the base map and the slice should both have run');
      const { args } = call;
      const s = system(args);
      expect(s).toMatch(/locales/);
      expect(s).toMatch(/Config & i18n/);
      expect(s).toMatch(/not in the UI layer/);
      expect(s).toMatch(/page, screen or route/);
      expect(s).toMatch(/bounded context/);
      // Nested groups (#35): high-level screens/areas and services, with finer sub-groups.
      expect(s).toMatch(/`parent`/);
      expect(s).toMatch(/high-level/);
      expect(s).toMatch(/`why`/);
      const schema = parseJson(args[args.indexOf('--json-schema') + 1] ?? '');
      expect(schema).toMatchObject({
        properties: { edges: { items: { properties: { why: { type: 'string' } } } } },
      });
      expect(schema).toMatchObject({
        properties: { groups: { items: { properties: { parent: { type: 'string' } } } } },
      });
    }
    await app.close();
  });

  it('reports a failed base map as the step that failed, without running the slice', async () => {
    const { app, slice } = setup(
      withResult(cartographerSample, { structured_output: { nodes: 'nope', edges: [] } }),
    );
    const { run } = await mapSession(app);
    expect(run).toMatchObject({ status: 'error', step: 'base-map' });
    expect(run.error).toMatch(/^Base architecture map failed: Output does not match the schema/);
    expect(slice.calls).toHaveLength(0);
    await app.close();
  });
});
