import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';

vi.mock('./DiffEditor', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const step = (label: string) => ({ label, status: 'done', startedAt: null, finishedAt: null });

const local = {
  id: 1,
  kind: 'local',
  repo: '/dev/other',
  prNumber: 0,
  baseRef: 'origin/main',
  title: 'Local changes on mywork',
  baseSha: 'b'.repeat(40),
  headSha: 'h'.repeat(40),
  worktreePath: '/home/.review-boss/worktrees/other-local-1',
  status: 'open',
  createdAt: '2026-11-28T12:00:00.000Z',
  closedAt: null,
  steps: ['Snapshotting working tree', 'Computing merge-base', 'Creating worktree'].map(step),
  error: null,
  worktreeOk: true,
  rebase: null,
};

const pr = { ...local, id: 2, kind: 'pr', prNumber: 7, baseRef: null, title: 'Add feature' };

const markdown =
  '# Review: Local changes on mywork\n\n## Comments\n\n### `a.ts:1`\n\nRename this.\n';

const running = {
  status: 'running',
  fromHead: local.headSha,
  steps: [],
  error: null,
  result: null,
};

interface Api {
  sessions?: object[];
  refresh?: object;
}

function stubApi({ sessions = [], refresh = running }: Api = {}) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const route = `${init?.method ?? 'GET'} ${url}`;
    if (route === 'GET /api/repos')
      return Response.json([{ path: '/dev/other', name: 'other', lastOpened: null }]);
    if (route === 'POST /api/repos/open') return Response.json({ ok: true });
    if (route === 'GET /api/sessions') return Response.json(sessions);
    if (route === `GET /api/prs?repo=${encodeURIComponent('/dev/other')}`) return Response.json([]);
    if (route === `GET /api/local-bases?repo=${encodeURIComponent('/dev/other')}`) {
      return Response.json({
        defaultBase: 'origin/main',
        branch: 'mywork',
        branches: ['main', 'mywork', 'origin/main'],
      });
    }
    if (route === 'POST /api/local-sessions' || route === 'GET /api/sessions/1')
      return Response.json(local);
    if (route === 'GET /api/sessions/1/files' || route === 'GET /api/sessions/1/drafts')
      return Response.json([]);
    if (route === 'GET /api/sessions/1/export') return Response.json({ markdown, comments: 1 });
    if (route === 'POST /api/sessions/1/refresh-snapshot') {
      return Response.json({ ...local, rebase: refresh });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// The JSON body the UI sent.
function sentBody(init?: RequestInit): string {
  if (typeof init?.body !== 'string') throw new TypeError('expected a JSON request body');
  return init.body;
}

const calls = (f: ReturnType<typeof stubApi>, url: string, method = 'POST') =>
  f.mock.calls.filter(([u, init]) => u === url && (init?.method ?? 'GET') === method);

async function openLocalSession(api: Parameters<typeof stubApi>[0] = {}) {
  const fetchMock = stubApi(api);
  render(<App />);
  await userEvent.click(await screen.findByRole('button', { name: /other/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Review my changes' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Start reviewing my changes' }));
  await screen.findByRole('heading', { name: 'Local changes on mywork' });
  return fetchMock;
}

describe('reviewing local changes', () => {
  it('offers PR or local review for a repo; local defaults to the merge-base with the default branch', async () => {
    const fetchMock = stubApi();
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: /other/ }));

    expect(screen.getByRole('button', { name: 'Open a PR', pressed: true })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Review my changes' }));

    const base = await screen.findByRole<HTMLInputElement>('combobox', { name: /Base/ });
    expect(base.value).toBe('origin/main');
    await userEvent.clear(base);
    await userEvent.type(base, 'main');
    await userEvent.click(screen.getByRole('button', { name: 'Start reviewing my changes' }));

    await screen.findByRole('heading', { name: 'Local changes on mywork' });
    expect(
      calls(fetchMock, '/api/local-sessions').map(([, init]): unknown =>
        JSON.parse(sentBody(init)),
      ),
    ).toEqual([{ repo: '/dev/other', base: 'main' }]);
  });

  it('marks local and PR sessions in the open sessions list', async () => {
    stubApi({ sessions: [local, pr] });
    render(<App />);
    const list = await screen.findByRole('list', { name: 'Open sessions' });
    const items = within(list)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items[0]).toMatch(/^Local\s*Local changes on mywork/);
    expect(items[1]).toMatch(/^PR #7\s*Add feature/);
  });

  it('replaces posting with Export review and the new-commits banner with Refresh snapshot', async () => {
    const fetchMock = await openLocalSession();

    expect(screen.queryByRole('button', { name: /Post review/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh snapshot' }));
    expect(calls(fetchMock, '/api/sessions/1/refresh-snapshot')).toHaveLength(1);
    expect(calls(fetchMock, '/api/sessions/1/remote-head', 'GET')).toHaveLength(0);
  });

  it('words the shared UI for local changes: exported, not posted; these changes, not this PR', async () => {
    // No agent runs yet, so the diagram shows its empty state.
    vi.stubGlobal(
      'EventSource',
      class {
        addEventListener(type: string, fn: (e: MessageEvent) => void) {
          if (type === 'runs') setTimeout(() => fn(new MessageEvent('runs', { data: '[]' })), 0);
        }
        close() {}
      },
    );
    await openLocalSession();

    expect(await screen.findByText('0 of 0 drafts will be exported')).toBeTruthy();
    expect(screen.queryByText(/will be posted/)).toBeNull();
    expect(await screen.findByText(/the components these changes touch/)).toBeTruthy();
    expect(screen.queryByText(/this PR/)).toBeNull();
  });

  it('does not ask for GitHub review threads', async () => {
    const fetchMock = await openLocalSession();
    await screen.findByText(/drafts will be/);
    expect(calls(fetchMock, '/api/sessions/1/review-threads', 'GET')).toHaveLength(0);
  });

  it('says so when a refresh found no changes since the last snapshot', async () => {
    const result = {
      toHead: local.headSha,
      reanchored: 0,
      flagged: 0,
      changedFiles: [],
      rerun: [],
    };
    await openLocalSession({ refresh: { ...running, status: 'done', result } });
    await userEvent.click(screen.getByRole('button', { name: 'Refresh snapshot' }));
    const panel = await screen.findByRole('region', { name: 'Refresh result' });
    expect(panel.textContent).toMatch(/^No changes since the last snapshot\./);
  });

  it('exports the review as Markdown to copy or download', async () => {
    await openLocalSession();
    const writeText = vi.fn(async () => {});
    // The export dialog only reads navigator.clipboard.
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const createObjectURL = vi.fn(() => 'blob:review');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: () => {} }));

    await userEvent.click(screen.getByRole('button', { name: 'Export review…' }));
    const text = await screen.findByRole<HTMLTextAreaElement>('textbox', {
      name: 'Exported review',
    });
    expect(text.value).toBe(markdown);

    await userEvent.type(text, 'Thanks!');
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(`${markdown}Thanks!`);
    expect(await screen.findByText('Copied to the clipboard')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Download .md' }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
  });
});
