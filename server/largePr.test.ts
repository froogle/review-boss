import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCliRunner } from './agents/cliRunner';
import { buildApp } from './app';
import type { ChangedFile } from './diff';
import { exec } from './exec';
import { renderReviewDiff, reviewDiff } from './review/largePr';
import { fakeClaude, loadTranscript } from './testing/fakeClaude';
import { fakeGitHub, fakePr } from './testing/fakeGitHub';
import {
  createSessionAndWait,
  type FixtureOptions,
  makeFixtureRepo,
  testAppDir,
} from './testing/fixtures';

let tmp: string;
let home: string;
let root: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-large-'));
  home = join(tmp, 'home');
  root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const prGitHub = () => fakeGitHub({ prs: [fakePr({ title: 'Big change' })] });

const lines = (n: number, prefix = 'line') =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}\n`).join('');

// A PR that writes the given files (path -> content) on the feature branch.
const writes = (files: Record<string, string>): FixtureOptions => ({
  pr: (seed) => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(seed, file)), { recursive: true });
      writeFileSync(join(seed, file), content);
    }
  },
});

async function openSession(fixtureOpts: FixtureOptions) {
  const spawn = fakeClaude({ events: loadTranscript('security-sample') });
  const fixture = await makeFixtureRepo(tmp, join(root, 'widgets'), 7, fixtureOpts);
  const app = buildApp({
    appDir: testAppDir,
    home,
    roots: [root],
    github: prGitHub(),
    runner: createCliRunner({ spawn, userHome: '/home/user' }),
  });
  await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
  return { app, spawn, session: await createSessionAndWait(app, fixture.path, 7) };
}

describe('GET /api/sessions/:id/size', () => {
  it('reports a small PR as not large', async () => {
    const { app, session } = await openSession(writes({ 'a.ts': lines(10) }));

    const res = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/size` });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ changedLines: 10, threshold: 3000, large: false, excluded: [] });
    await app.close();
  });

  it('is large above ~3000 changed lines', async () => {
    const { app, session } = await openSession(
      writes({ 'a.ts': lines(1500), 'b.ts': lines(1501) }),
    );

    const res = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/size` });

    expect(res.json()).toMatchObject({ changedLines: 3001, large: true });
    await app.close();
  });

  it('does not count lockfiles, generated or vendored files', async () => {
    const { app, session } = await openSession(
      writes({
        'a.ts': lines(5),
        'package-lock.json': lines(5000),
        'web/yarn.lock': lines(10),
        'vendor/lib/x.rb': lines(10),
        'dist/app.min.js': lines(10),
      }),
    );

    const res = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/size` });

    expect(res.json()).toEqual({
      changedLines: 5,
      threshold: 3000,
      large: false,
      excluded: ['dist/app.min.js', 'package-lock.json', 'vendor/lib/x.rb', 'web/yarn.lock'],
    });
    await app.close();
  });

  it('404s for an unknown session', async () => {
    const { app } = await openSession(writes({ 'a.ts': lines(1) }));
    expect((await app.inject({ method: 'GET', url: '/api/sessions/999/size' })).statusCode).toBe(
      404,
    );
    await app.close();
  });
});

// #10 passes threshold and exclusions from .pr-review/config.json.
describe('reviewDiff options', () => {
  it('takes the threshold and exclusions as parameters, replacing the defaults', async () => {
    const fixture = await makeFixtureRepo(
      tmp,
      join(root, 'widgets'),
      7,
      writes({ 'a.ts': lines(6), 'a.snap': lines(1), 'yarn.lock': lines(1) }),
    );
    const range = { exec, cwd: fixture.path, baseSha: fixture.baseSha, headSha: fixture.headSha };

    const d = await reviewDiff(range, { threshold: 5, exclusions: ['**/*.snap'] });

    expect(d.size).toEqual({ changedLines: 7, threshold: 5, large: true, excluded: ['a.snap'] });
    expect(d.diff).toBeNull();
    expect(d.files.map((f) => f.path)).toEqual(['a.ts', 'yarn.lock']);
  });
});

async function reviewPrompt(fixtureOpts: FixtureOptions) {
  const { app, spawn, session } = await openSession(fixtureOpts);
  await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/review` });
  // The Cartographer shares this fake; pick the reviewer's spawn.
  const reviewer = () =>
    spawn.calls.find(
      (c) =>
        !/^You are (the Cartographer|building the base architecture map)/.test(
          c.args[c.args.indexOf('--append-system-prompt') + 1] ?? '',
        ),
    );
  for (let i = 0; i < 200 && !reviewer(); i++) await new Promise((r) => setTimeout(r, 10));
  await app.close();
  const call = reviewer();
  if (!call) throw new Error('the reviewer was never spawned');
  return { prompt: call.args[1], session };
}

describe('reviewer input', () => {
  it('gets the full diff minus excluded files, which are only named', async () => {
    const { prompt } = await reviewPrompt(
      writes({ 'a.ts': 'const real = 1;\n', 'package-lock.json': '{"lock": "LOCKFILE BODY"}\n' }),
    );

    expect(prompt).toContain('+const real = 1;');
    expect(prompt).not.toContain('LOCKFILE BODY');
    expect(prompt).toMatch(/Excluded from review[^\n]*\n[^#]*package-lock\.json/);
  });

  it('gets the file list and diff stats instead of the full diff above the threshold', async () => {
    const { prompt, session } = await reviewPrompt(
      writes({
        'big.ts': lines(3000, 'BIGLINE'),
        'small.ts': 'const SMALL_ONE = 1;\n',
        'yarn.lock': lines(10),
      }),
    );

    expect(prompt).not.toContain('BIGLINE');
    expect(prompt).not.toContain('SMALL_ONE');
    expect(prompt).not.toContain('```diff');
    expect(prompt).toMatch(/A\s+big\.ts\s+\+3000 -0/);
    expect(prompt).toMatch(/A\s+small\.ts\s+\+1 -0/);
    expect(prompt).toMatch(/large PR/i);
    // It is told how to read the hunks itself.
    expect(prompt).toContain(`git diff ${session.baseSha} ${session.headSha} -- <path>`);
    expect(prompt).toMatch(/Excluded from review[^\n]*\n[^#]*yarn\.lock/);
  });
});

describe('renderReviewDiff', () => {
  const file = (f: Partial<ChangedFile> & { path: string }): ChangedFile => ({
    oldPath: null,
    status: 'modified',
    additions: 0,
    deletions: 0,
    binary: false,
    hunks: [],
    ...f,
  });
  const files = [
    file({ path: 'a.ts', additions: 3, deletions: 1 }),
    file({ path: 'new.ts', oldPath: 'old.ts', status: 'renamed', additions: 1 }),
    file({ path: 'logo.png', status: 'added', binary: true }),
  ];
  const range = { baseSha: 'b1', headSha: 'h2' };
  const size = { changedLines: 5, threshold: 3000, large: false, excluded: ['yarn.lock'] };

  it('lists the files, the excluded ones, then the fenced diff', () => {
    expect(renderReviewDiff({ size, files, diff: 'diff --git a/a.ts b/a.ts\n+x\n\n' }, range))
      .toBe(`### Changed files (status, path, lines added/removed)
M\ta.ts\t+3 -1
R\told.ts -> new.ts\t+1 -0
A\tlogo.png\tbinary

### Excluded from review (lockfiles, generated, vendored)
yarn.lock

### Diff
\`\`\`diff
diff --git a/a.ts b/a.ts
+x
\`\`\``);
  });

  it('says why there is no diff for a large PR, and how to read the hunks', () => {
    const large = { ...size, changedLines: 4000, large: true, excluded: [] };
    expect(renderReviewDiff({ size: large, files: [], diff: null }, range))
      .toBe(`### Changed files (status, path, lines added/removed)
(none)

### Diff
Not included: this is a large PR (4000 changed lines, over the 3000-line threshold). Read the hunks you need with \`git diff b1 h2 -- <path>\`.`);
  });
});
