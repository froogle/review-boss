import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from './app';
import type { DraftView } from './drafts';
import { fakeGitHub } from './testing/fakeGitHub';
import { createSessionAndWait, makeFixtureRepo, testAppDir } from './testing/fixtures';

let tmp: string;
let home: string;
let root: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-drafts-'));
  home = join(tmp, 'home');
  root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('');

// PR changes line 2 and line 17 of a 20-line file: hunks cover head lines 1-5 and 14-21.
async function openSession() {
  const fixture = await makeFixtureRepo(tmp, join(root, 'widgets'), 7, {
    baseFiles: { 'src/long.txt': lines(20), 'README.md': 'readme\n' },
    pr: (seed) =>
      writeFileSync(
        join(seed, 'src/long.txt'),
        lines(20).replace('line 2\n', 'LINE 2\n').replace('line 17\n', 'LINE 17\nextra\n'),
      ),
  });
  const app = buildApp({ appDir: testAppDir, home, roots: [root], github: fakeGitHub() });
  await app.inject({ method: 'POST', url: '/api/repos/open', payload: { path: fixture.path } });
  const session = await createSessionAndWait(app, fixture.path, 7);
  const addDraft = (payload: object) =>
    app.inject({ method: 'POST', url: `/api/sessions/${session.id}/drafts`, payload });
  const listDrafts = async () =>
    (await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/drafts` })).json<
      DraftView[]
    >();
  return { app, session, addDraft, listDrafts };
}

describe('drafts', () => {
  it('saves your comment on a changed line as an accepted, on-diff draft anchored to the head SHA', async () => {
    const { app, session, addDraft, listDrafts } = await openSession();

    const res = await addDraft({ file: 'src/long.txt', line: 3, body: 'Why uppercase?' });

    expect(res.statusCode).toBe(200);
    const draft = {
      id: expect.any(Number) as unknown,
      sessionId: session.id,
      origin: 'user',
      agentRunId: null,
      findingId: null,
      severity: null,
      agentKey: null,
      agentName: null,
      state: 'accepted',
      file: 'src/long.txt',
      line: 3,
      endLine: 3,
      body: 'Why uppercase?',
      suggestedFix: null,
      anchoredSha: session.headSha,
      onDiff: true,
      stale: false,
      githubCommentId: null,
      duplicateOfDraftId: null,
      duplicateOfThreadId: null,
      followUp: null,
      duplicateOf: null,
      thread: null,
    };
    expect(res.json()).toEqual(draft);
    expect(await listDrafts()).toEqual([draft]);
    await app.close();
  });

  it('marks a draft on-diff only when the whole range sits inside one hunk', async () => {
    const { app, addDraft } = await openSession();
    const onDiff = async (file: string, line: number, endLine?: number) =>
      (await addDraft({ file, line, endLine, body: 'x' })).json<DraftView>().onDiff;

    expect(await onDiff('src/long.txt', 1)).toBe(true); // first line of hunk 1-5
    expect(await onDiff('src/long.txt', 5)).toBe(true); // last line of hunk 1-5
    expect(await onDiff('src/long.txt', 6)).toBe(false); // unchanged, outside context
    expect(await onDiff('src/long.txt', 14, 21)).toBe(true); // all of hunk 14-21
    expect(await onDiff('src/long.txt', 20, 22)).toBe(false); // runs past the hunk
    expect(await onDiff('src/long.txt', 4, 15)).toBe(false); // spans two hunks
    expect(await onDiff('README.md', 1)).toBe(false); // file untouched by the PR
    await app.close();
  });

  it('edits and deletes a draft', async () => {
    const { app, session, addDraft, listDrafts } = await openSession();
    const keep = (
      await addDraft({ file: 'src/long.txt', line: 3, body: 'first' })
    ).json<DraftView>();
    const gone = (
      await addDraft({ file: 'src/long.txt', line: 4, body: 'second' })
    ).json<DraftView>();
    const url = (id: number) => `/api/sessions/${session.id}/drafts/${id}`;

    const edited = await app.inject({
      method: 'PATCH',
      url: url(keep.id),
      payload: { body: 'rewritten' },
    });
    const deleted = await app.inject({ method: 'DELETE', url: url(gone.id) });

    expect(edited.json()).toEqual({ ...keep, body: 'rewritten' });
    expect(deleted.statusCode).toBe(204);
    expect(await listDrafts()).toEqual([{ ...keep, body: 'rewritten' }]);
    expect((await app.inject({ method: 'DELETE', url: url(gone.id) })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'PATCH', url: url(999), payload: { body: 'x' } })).statusCode,
    ).toBe(404);
    await app.close();
  });

  it('lists drafts by file and line, and keeps them across a restart', async () => {
    const { app, session, addDraft } = await openSession();
    await addDraft({ file: 'src/long.txt', line: 9, body: 'b' });
    await addDraft({ file: 'README.md', line: 1, body: 'a' });
    await addDraft({ file: 'src/long.txt', line: 2, body: 'c' });
    await app.close();

    const restarted = buildApp({ appDir: testAppDir, home, roots: [root], github: fakeGitHub() });
    const res = await restarted.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/drafts`,
    });

    expect(res.json<DraftView[]>().map((d) => `${d.file}:${d.line}`)).toEqual([
      'README.md:1',
      'src/long.txt:2',
      'src/long.txt:9',
    ]);
    await restarted.close();
  });

  it('rejects an empty body or a range that ends before it starts', async () => {
    const { app, addDraft, listDrafts } = await openSession();

    expect((await addDraft({ file: 'src/long.txt', line: 3, body: '' })).statusCode).toBe(400);
    expect(
      (await addDraft({ file: 'src/long.txt', line: 3, endLine: 2, body: 'x' })).statusCode,
    ).toBe(400);
    expect((await addDraft({ file: 'src/long.txt', line: 0, body: 'x' })).statusCode).toBe(400);
    expect(await listDrafts()).toEqual([]);
    await app.close();
  });
});
