import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCliRunner } from './agents/cliRunner';
import type { SpawnAgent } from './agents/spawn';
import { buildApp } from './app';
import type { DraftView } from './drafts';
import type { SessionDiagram } from './review/sessionDiagram';
import type { AgentRun } from './review/storedRuns';
import { fakeClaude, loadTranscript, withResult } from './testing/fakeClaude';
import { fakeGitHub, fakePr } from './testing/fakeGitHub';
import {
  createSessionAndWait,
  type FixtureRepo,
  makeFixtureRepo,
  testAppDir,
} from './testing/fixtures';

// #33 Re-run everything: one action re-runs every reviewer (built-in + extra) and regenerates
// the diagram, optionally rebuilding the cached base architecture map.

let tmp: string;
let home: string;
let root: string;
let fixture: FixtureRepo;

const cartographerSample = loadTranscript('cartographer-sample');
const securitySample = loadTranscript('security-sample');

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-rerun-'));
  home = join(tmp, 'home');
  root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
  // One per-repo extra reviewer (#19), so "every reviewer" covers extras too.
  fixture = await makeFixtureRepo(tmp, join(root, 'widgets'), 8, {
    baseFiles: { '.pr-review/reviewers/a11y.md': '# Accessibility\n\nCheck labels.\n' },
  });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const prGitHub = () =>
  fakeGitHub({ prs: [fakePr({ number: 8, author: 'bob', additions: 1, changedFiles: 1 })] });

const system = (args: string[]) => args[args.indexOf('--append-system-prompt') + 1] ?? '';
// The default sort order (UTF-16 code units), with the compare function spelled out.
const byCodeUnit = (a: string, b: string) => Number(a > b) - Number(a < b);
const finding = (title: string) => ({
  severity: 'minor',
  file: 'feature.ts',
  line: 1,
  title,
  body: title,
});

// Reviewers answer with `round.findings` at the time they start; the Cartographer with its sample.
function setup() {
  const round = { findings: [finding('Old')] };
  const baseCalls: string[] = [];
  const reviewerCalls: string[] = [];
  const spawn: SpawnAgent = (cmd, args, opts) => {
    const s = system(args);
    if (s.startsWith('You are building the base architecture map')) {
      baseCalls.push(opts.cwd);
      return fakeClaude({ events: cartographerSample })(cmd, args, opts);
    }
    if (s.startsWith('You are the Cartographer'))
      return fakeClaude({ events: cartographerSample })(cmd, args, opts);
    reviewerCalls.push(s);
    const output = { summary: 'Done.', findings: round.findings, rulesUsed: [] };
    return fakeClaude({ events: withResult(securitySample, { structured_output: output }) })(
      cmd,
      args,
      opts,
    );
  };
  const app = buildApp({
    appDir: testAppDir,
    home,
    roots: [root],
    github: prGitHub(),
    runner: createCliRunner({ spawn, userHome: '/home/user' }),
  });
  return { app, round, baseCalls, reviewerCalls };
}

type App = ReturnType<typeof buildApp>;

async function agents(app: App, sessionId: number): Promise<AgentRun[]> {
  return (await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/agents` })).json<
    AgentRun[]
  >();
}

async function allFinished(app: App, sessionId: number, after = 0) {
  for (let i = 0; i < 500; i++) {
    const runs = await agents(app, sessionId);
    if (
      runs.length > 0 &&
      runs.every((r) => r.id > after && (r.status === 'done' || r.status === 'error'))
    )
      return runs;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('agents never finished');
}

async function reviewedSession(app: App) {
  await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
  const session = await createSessionAndWait(app, fixture.path, 8);
  await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/review` });
  const runs = await allFinished(app, session.id);
  return { session, lastRunId: Math.max(...runs.map((r) => r.id)) };
}

const KEYS = ['a11y', 'cartographer', 'domain', 'performance', 'security', 'standards'];

describe('POST /api/sessions/:id/rerun-all', () => {
  it('starts a new run of every reviewer (built-in and extra) and the Cartographer', async () => {
    const { app } = setup();
    const { session, lastRunId } = await reviewedSession(app);

    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/rerun-all`,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const started = res.json<AgentRun[]>();
    expect(started.map((r) => r.agentKey).toSorted(byCodeUnit)).toEqual(KEYS);
    expect(started.every((r) => r.id > lastRunId)).toBe(true);

    const runs = await allFinished(app, session.id, lastRunId);
    expect(
      runs
        .toSorted((a, b) => byCodeUnit(a.agentKey, b.agentKey))
        .map((r) => [r.agentKey, r.status]),
    ).toEqual(KEYS.map((k) => [k, 'done']));
    await app.close();
  });

  it('refuses while any agent is still running, and 404s for an unknown session', async () => {
    const { app } = setup();
    await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
    const session = await createSessionAndWait(app, fixture.path, 8);
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/security/run` });

    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/rerun-all`,
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toMatch(/still running/);
    expect((await agents(app, session.id)).map((r) => r.agentKey)).toEqual(['security']);

    expect(
      (await app.inject({ method: 'POST', url: '/api/sessions/999/rerun-all', payload: {} }))
        .statusCode,
    ).toBe(404);
    await allFinished(app, session.id);
    await app.close();
  });

  it('reuses the cached base map unless asked to rebuild it', async () => {
    const { app, baseCalls } = setup();
    const { session, lastRunId } = await reviewedSession(app);
    expect(baseCalls).toHaveLength(1);

    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/rerun-all`, payload: {} });
    const second = await allFinished(app, session.id, lastRunId);
    expect(baseCalls).toHaveLength(1);

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/rerun-all`,
      payload: { regenerateBaseMap: true },
    });
    await allFinished(app, session.id, Math.max(...second.map((r) => r.id)));
    expect(baseCalls).toHaveLength(2);
    await app.close();
  });

  it('replaces untouched suggestions from earlier runs and keeps accepted ones', async () => {
    const { app, round } = setup();
    round.findings = [finding('Old'), finding('Kept')];
    const { session, lastRunId } = await reviewedSession(app);
    const url = `/api/sessions/${session.id}/drafts`;
    const before = (await app.inject({ method: 'GET', url })).json<DraftView[]>();
    const keep = before.find((d) => d.body.startsWith('**Kept**'));
    if (!keep) throw new Error('no "Kept" draft');
    await app.inject({ method: 'PATCH', url: `${url}/${keep.id}`, payload: { state: 'accepted' } });

    round.findings = [finding('New')];
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/rerun-all`, payload: {} });
    await allFinished(app, session.id, lastRunId);

    const after = (await app.inject({ method: 'GET', url })).json<DraftView[]>();
    const titles = after
      .map((d) => `${d.body.split('\n', 1)[0] ?? ''} ${d.state}`)
      .toSorted(byCodeUnit);
    // Security, Performance, Standards and Accessibility each suggest "New" (Domain has no rules
    // in the fixture, so it never runs); only the accepted "Kept" survives from the first round.
    expect(titles).toEqual(
      ['**Kept** accepted', ...Array.from({ length: 4 }, () => '**New** suggested')].toSorted(
        byCodeUnit,
      ),
    );
    await app.close();
  });

  // Ids no longer on the map stay stored and are ignored by the UI (#23), so a node that comes
  // back later keeps its place.
  it('keeps the manual diagram layout across the re-run', async () => {
    const { app } = setup();
    const { session, lastRunId } = await reviewedSession(app);
    const layoutUrl = `/api/sessions/${session.id}/diagram/layout`;
    await app.inject({
      method: 'PUT',
      url: layoutUrl,
      payload: {
        positions: { 'http-app': { x: 10, y: 20 }, gone: { x: 1, y: 1 } },
        layers: { 'http-app': 'api', gone: 'api' },
        groups: { 'http-app': null, gone: null },
      },
    });

    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/rerun-all`, payload: {} });
    await allFinished(app, session.id, lastRunId);

    const diagram = (
      await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/diagram` })
    ).json<SessionDiagram>();
    expect(diagram.runId).toBeGreaterThan(lastRunId);
    expect(diagram.layout).toEqual({
      positions: { 'http-app': { x: 10, y: 20 }, gone: { x: 1, y: 1 } },
      layers: { 'http-app': 'api', gone: 'api' },
      groups: { 'http-app': null, gone: null },
    });
    await app.close();
  });
});
