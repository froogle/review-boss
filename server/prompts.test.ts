import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCliRunner } from './agents/cliRunner';
import type { AgentRunner, AgentSpec } from './agents/runner';
import { buildApp } from './app';
import { openDb } from './db';
import type { PromptView } from './review/plan';
import { saveOverride } from './review/promptOverrides';
import type { AgentRun } from './review/storedRuns';
import type { Session } from './session';
import { fakeClaude, loadTranscript } from './testing/fakeClaude';
import { fakeGitHub, fakePr } from './testing/fakeGitHub';
import {
  createSessionAndWait,
  makeFixtureRepo,
  settleSession,
  testAppDir,
} from './testing/fixtures';

// An agent's prompt as a session would send it (#45): GET /api/sessions/:id/agents/:key/prompt,
// and the session's repo's prompt override for it: PUT (save) and DELETE (reset) at the same URL.

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-prompts-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// An app whose agent runs are recorded: `specs` holds what each run was started with, leaving
// out the Cartographer's base map run (its prompt maps the architecture at the base commit).
// `openPr` opens a repo (one per `name`) and a session of its PR `pr` (7 or 8: the fake GitHub
// gives every repo the same slug, so two repos' sessions need different PRs for their worktrees).
function recordingApp() {
  const cliFor = (transcript: string) =>
    createCliRunner({
      spawn: fakeClaude({ events: loadTranscript(transcript) }),
      userHome: '/home/user',
    });
  const reviewers = cliFor('security-sample');
  const cartographer = cliFor('cartographer-sample');
  const cli = (spec: AgentSpec) => (spec.key === 'cartographer' ? cartographer : reviewers);
  const specs: AgentSpec[] = [];
  const runner: AgentRunner = {
    start: (spec, input) => {
      if (!input.prompt.startsWith('Map the architecture')) specs.push(spec);
      return cli(spec).start(spec, input);
    },
    cancel: (handle) => {
      reviewers.cancel(handle);
      cartographer.cancel(handle);
    },
  };
  const root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
  const pr = { title: 'Change', additions: 1, changedFiles: 1 };
  const github = fakeGitHub({ prs: [fakePr(pr), fakePr({ ...pr, number: 8 })] });
  const app = buildApp({
    appDir: testAppDir,
    home: join(tmp, 'home'),
    roots: [root],
    github,
    runner,
  });
  const openPr = async (
    name: string,
    { number = 7, baseFiles = {} }: { number?: number; baseFiles?: Record<string, string> } = {},
  ) => {
    const fixture = await makeFixtureRepo(join(tmp, name), join(root, name), number, { baseFiles });
    await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
    return createSessionAndWait(app, fixture.path, number);
  };
  return { app, specs, openPr };
}

// A PR session whose agent runs are recorded.
async function openSession(baseFiles: Record<string, string> = {}) {
  const { app, specs, openPr } = recordingApp();
  return { app, specs, session: await openPr('widgets', { baseFiles }) };
}

type App = ReturnType<typeof buildApp>;

const promptUrl = (id: number, key: string) => `/api/sessions/${id}/agents/${key}/prompt`;
const readPrompt = (app: App, id: number, key: string) =>
  app.inject({ method: 'GET', url: promptUrl(id, key) });
const savePrompt = (app: App, id: number, key: string, text: string) =>
  app.inject({ method: 'PUT', url: promptUrl(id, key), payload: { text } });
const resetPrompt = (app: App, id: number, key: string) =>
  app.inject({ method: 'DELETE', url: promptUrl(id, key) });
// The agents the sidebar marks customised: the session's repo has a prompt override for them.
const customised = async (app: App, id: number) =>
  (await app.inject({ method: 'GET', url: `/api/sessions/${id}/config` })).json<{
    customised: string[];
  }>().customised;
const runAgent = (app: App, id: number, key: string) =>
  app.inject({ method: 'POST', url: `/api/sessions/${id}/agents/${key}/run` });

// The spec `key`'s run was started with, once the run has got that far.
async function startedWith(specs: AgentSpec[], key: string) {
  for (let i = 0; i < 300; i++) {
    const spec = specs.find((s) => s.key === key);
    if (spec) return spec;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`${key} never started`);
}

// Waits until `key`'s latest run has finished.
async function settled(app: App, id: number, key: string) {
  for (let i = 0; i < 300; i++) {
    const runs = (await app.inject({ method: 'GET', url: `/api/sessions/${id}/agents` })).json<
      AgentRun[]
    >();
    const run = runs.find((r) => r.agentKey === key);
    if (run?.status === 'done' || run?.status === 'error') return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`${key} never finished`);
}

describe('the Cartographer', () => {
  it('is started with its built-in system prompt when the repo has no override', async () => {
    const { app, specs, session } = await openSession();
    await runAgent(app, session.id, 'cartographer');
    const { systemPrompt } = await startedWith(specs, 'cartographer');
    await expect(systemPrompt).toMatchFileSnapshot('__snapshots__/cartographer-system-prompt.txt');
    await app.close();
  });

  it('shows its guidance editable inside the read-only contract, joining into its system prompt', async () => {
    const { app, specs, session } = await openSession();
    const res = await readPrompt(app, session.id, 'cartographer');
    expect(res.statusCode).toBe(200);
    const view = res.json<PromptView>();
    expect(view).toMatchObject({ overridden: false, editable: true });
    expect(view.text).toMatch(/^How to build the map:\n1\. Group the changed files/);
    expect(view.text).toMatch(
      /Leave out tests, build config and docs unless the PR is about them\.$/,
    );
    expect(view.before).toMatch(/^You are the Cartographer\./);
    expect(view.before).toContain('<untrusted-pr-content>');
    expect(view.before).toContain('base architecture map');
    expect(view.after).toMatch(/^\n4\. Edges point from caller/);
    expect(view.after).toContain('Node fields:');
    expect(view.after).toContain('Layers and groups');
    await runAgent(app, session.id, 'cartographer');
    const spec = await startedWith(specs, 'cartographer');
    expect(view.before + view.text + view.after).toBe(spec.systemPrompt);
    await app.close();
  });
});

describe('saving a Cartographer override', () => {
  const guidance = 'How to build the map:\n1. One node per top-level package; no hops.';

  it('starts its next run with the new guidance, the contract unchanged around it', async () => {
    const { app, specs, session } = await openSession();
    const fresh = (await readPrompt(app, session.id, 'cartographer')).json<PromptView>();
    const res = await savePrompt(app, session.id, 'cartographer', guidance);
    expect(res.statusCode).toBe(200);
    expect(res.json<PromptView>()).toEqual({ ...fresh, text: guidance, overridden: true });
    expect(await customised(app, session.id)).toEqual(['cartographer']);
    await runAgent(app, session.id, 'cartographer');
    const { systemPrompt } = await startedWith(specs, 'cartographer');
    expect(systemPrompt).toBe(fresh.before + guidance + fresh.after);
    expect(systemPrompt).not.toContain('Stop at 2 hops');
    await app.close();
  });

  it('is undone by Reset, which brings back the default guidance and clears the marker', async () => {
    const { app, specs, session } = await openSession();
    const fresh = (await readPrompt(app, session.id, 'cartographer')).json<PromptView>();
    await savePrompt(app, session.id, 'cartographer', guidance);
    const res = await resetPrompt(app, session.id, 'cartographer');
    expect(res.json<PromptView>()).toEqual(fresh);
    expect(await customised(app, session.id)).toEqual([]);
    await runAgent(app, session.id, 'cartographer');
    await expect((await startedWith(specs, 'cartographer')).systemPrompt).toMatchFileSnapshot(
      '__snapshots__/cartographer-system-prompt.txt',
    );
    await app.close();
  });

  it.each([
    ['empty', '', /Reset to default/],
    ['whitespace-only', ' \n\t ', /Reset to default/],
    ['over 20,000 characters', 'x'.repeat(20_001), /20,001 characters; the limit is 20,000/],
  ])('rejects %s guidance with a 400 and stores nothing', async (_, text, message) => {
    const { app, session } = await openSession();
    const res = await savePrompt(app, session.id, 'cartographer', text);
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toMatch(message);
    expect(await customised(app, session.id)).toEqual([]);
    await app.close();
  });
});

describe('reading an agent prompt', () => {
  it('gives a built-in reviewer its read-only parts around its default focus, not customised', async () => {
    const { app, session } = await openSession();
    const res = await readPrompt(app, session.id, 'security');
    expect(res.statusCode).toBe(200);
    const view = res.json<PromptView>();
    expect(view).toMatchObject({ before: '', overridden: false, editable: true });
    expect(view.text).toMatch(/^You are the Security reviewer\. Look for vulnerabilities/);
    expect(view.after).toContain('<untrusted-pr-content>');
    expect(view.after).toContain('`rulesUsed`');
    expect(view.after).not.toContain('This repository also lets you run');
    await app.close();
  });

  it.each(['security', 'standards'])(
    'joins into the system prompt the %s run is started with, allowed-commands note included',
    async (key) => {
      const config = { reviewers: { standards: { allowedCommands: ['npm run lint'] } } };
      const { app, specs, session } = await openSession({
        '.pr-review/config.json': JSON.stringify(config),
      });
      const view = (await readPrompt(app, session.id, key)).json<PromptView>();
      await runAgent(app, session.id, key);
      const spec = await startedWith(specs, key);
      expect(view.before + view.text + view.after).toBe(spec.systemPrompt);
      expect(view.after.includes('`npm run lint`')).toBe(key === 'standards');
      await app.close();
    },
  );

  it("marks an extra reviewer not editable, names its file, and joins into its run's system prompt", async () => {
    const { app, specs, session } = await openSession({
      '.pr-review/reviewers/a11y.md': '# Accessibility\n\nCheck labels and contrast.\n',
    });
    const view = (await readPrompt(app, session.id, 'a11y')).json<PromptView>();
    expect(view).toMatchObject({
      editable: false,
      overridden: false,
      file: '.pr-review/reviewers/a11y.md',
    });
    await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/agents/a11y/run` });
    const spec = await startedWith(specs, 'a11y');
    expect(view.before + view.text + view.after).toBe(spec.systemPrompt);
    expect(spec.systemPrompt).toContain('Check labels and contrast.');
    await app.close();
  });

  it('is a 404 for an unknown session or agent', async () => {
    const { app, session } = await openSession();
    expect((await readPrompt(app, session.id + 1, 'security')).statusCode).toBe(404);
    expect((await readPrompt(app, session.id, 'nobody')).statusCode).toBe(404);
    await app.close();
  });

  it('is a 409 with the error when the repo config at the base commit is invalid', async () => {
    const { app, session } = await openSession({ '.pr-review/config.json': '{ nope' });
    const res = await readPrompt(app, session.id, 'security');
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toMatch(/config\.json/);
    await app.close();
  });
});

describe('saving a prompt override', () => {
  const override = 'You are the Security reviewer for widgets. Look only for path traversal.';

  it('starts the reviewer with the override in place of the default focus, shared block after it', async () => {
    const { app, specs, session } = await openSession();
    const res = await savePrompt(app, session.id, 'security', override);
    expect(res.statusCode).toBe(200);
    expect(res.json<PromptView>()).toMatchObject({ text: override, overridden: true });
    await runAgent(app, session.id, 'security');
    const { systemPrompt } = await startedWith(specs, 'security');
    expect(systemPrompt.startsWith(`${override}\n`)).toBe(true);
    expect(systemPrompt).not.toContain('Look for vulnerabilities');
    expect(systemPrompt).toContain('<untrusted-pr-content>');
    await app.close();
  });

  it('is undone by Reset, which brings back the default focus and clears the customised flag', async () => {
    const { app, specs, session } = await openSession();
    const fresh = (await readPrompt(app, session.id, 'security')).json<PromptView>();
    await savePrompt(app, session.id, 'security', override);
    expect(await customised(app, session.id)).toEqual(['security']);
    const res = await resetPrompt(app, session.id, 'security');
    expect(res.statusCode).toBe(200);
    expect(res.json<PromptView>()).toEqual(fresh);
    expect(await customised(app, session.id)).toEqual([]);
    await runAgent(app, session.id, 'security');
    const spec = await startedWith(specs, 'security');
    expect(spec.systemPrompt).toBe(fresh.before + fresh.text + fresh.after);
    await app.close();
  });

  it('leaves a session in another repo on the default', async () => {
    const { app, specs, openPr } = recordingApp();
    const widgets = await openPr('widgets');
    const gadgets = await openPr('gadgets', { number: 8 });
    await savePrompt(app, widgets.id, 'security', override);
    expect((await readPrompt(app, gadgets.id, 'security')).json<PromptView>()).toMatchObject({
      overridden: false,
    });
    expect(await customised(app, gadgets.id)).toEqual([]);
    await runAgent(app, gadgets.id, 'security');
    expect((await startedWith(specs, 'security')).systemPrompt).not.toContain(override);
    await app.close();
  });

  it('applies to a local session of the same repo', async () => {
    const { app, specs, session } = await openSession();
    await savePrompt(app, session.id, 'security', override);
    const res = await app.inject({
      method: 'POST',
      url: '/api/local-sessions',
      payload: { repo: session.repo },
    });
    const local = await settleSession(app, res.json<Session>().id);
    expect(local).toMatchObject({ kind: 'local', status: 'open' });
    await runAgent(app, local.id, 'security');
    expect((await startedWith(specs, 'security')).systemPrompt.startsWith(override)).toBe(true);
    await app.close();
  });

  it('leaves a run in progress alone; the next re-run picks the override up', async () => {
    const { app, specs, session } = await openSession();
    await runAgent(app, session.id, 'security');
    const first = await startedWith(specs, 'security');
    await savePrompt(app, session.id, 'security', override);
    await settled(app, session.id, 'security');
    expect(first.systemPrompt).toContain('Look for vulnerabilities');
    expect((await runAgent(app, session.id, 'security')).statusCode).toBe(200);
    await settled(app, session.id, 'security');
    expect(
      specs.filter((s) => s.key === 'security').map((s) => s.systemPrompt.startsWith(override)),
    ).toEqual([false, true]);
    await app.close();
  });

  it.each([
    ['empty', '', /Reset to default/],
    ['whitespace-only', ' \n\t ', /Reset to default/],
    ['over 20,000 characters', 'x'.repeat(20_001), /20,001 characters; the limit is 20,000/],
  ])('rejects %s text with a 400 and stores nothing', async (_, text, message) => {
    const { app, session } = await openSession();
    await savePrompt(app, session.id, 'security', override);
    const res = await savePrompt(app, session.id, 'security', text);
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toMatch(message);
    expect((await readPrompt(app, session.id, 'security')).json<PromptView>().text).toBe(override);
    await app.close();
  });

  it('accepts exactly 20,000 characters', async () => {
    const { app, session } = await openSession();
    expect((await savePrompt(app, session.id, 'security', 'x'.repeat(20_000))).statusCode).toBe(
      200,
    );
    await app.close();
  });

  it('rejects saving or resetting an extra reviewer with a 400', async () => {
    const { app, session } = await openSession({
      '.pr-review/reviewers/a11y.md': '# Accessibility\n\nCheck labels and contrast.\n',
    });
    expect((await savePrompt(app, session.id, 'a11y', override)).statusCode).toBe(400);
    expect((await resetPrompt(app, session.id, 'a11y')).statusCode).toBe(400);
    expect(await customised(app, session.id)).toEqual([]);
    await app.close();
  });

  it('is a 404 for an unknown session or agent', async () => {
    const { app, session } = await openSession();
    expect((await savePrompt(app, session.id + 1, 'security', override)).statusCode).toBe(404);
    expect((await savePrompt(app, session.id, 'nobody', override)).statusCode).toBe(404);
    expect((await resetPrompt(app, session.id, 'nobody')).statusCode).toBe(404);
    await app.close();
  });

  it('throws rather than store nothing for a repo with no repos row', () => {
    const db = openDb(join(tmp, 'home'));
    expect(() => saveOverride(db, '/nowhere', 'security', override, new Date(0))).toThrow(
      /No repos row/,
    );
    db.close();
  });

  it('resets an agent with no override without complaint', async () => {
    const { app, session } = await openSession();
    const res = await resetPrompt(app, session.id, 'performance');
    expect(res.statusCode).toBe(200);
    expect(res.json<PromptView>()).toMatchObject({ overridden: false, editable: true });
    await app.close();
  });
});
