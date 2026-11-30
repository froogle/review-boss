import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LABELS = [
  'Resolving PR',
  'Fetching PR head',
  'Fetching base branch',
  'Computing merge-base',
  'Creating worktree',
];
type StepStatus = 'pending' | 'active' | 'done' | 'failed';
const steps = (...statuses: StepStatus[]) =>
  LABELS.map((label, i) => {
    const status = statuses[i] ?? 'pending';
    return {
      label,
      status,
      startedAt: status === 'pending' ? null : new Date().toISOString(),
      finishedAt: null,
    };
  });

const session = {
  id: 1,
  repo: '/dev/other',
  prNumber: 7,
  title: 'Add feature',
  baseSha: 'b'.repeat(40),
  headSha: 'h'.repeat(40),
  worktreePath: '/home/.review-boss/worktrees/other-7',
  status: 'open',
  createdAt: '2026-11-28T12:00:00.000Z',
  closedAt: null,
  steps: steps('done', 'done', 'done', 'done', 'done'),
  error: null as string | null,
  worktreeOk: true,
  prUrl: 'https://github.com/acme/other/pull/7' as string | null,
};
type S = typeof session;

const creating = {
  ...session,
  title: '',
  baseSha: '',
  headSha: '',
  status: 'creating',
  steps: steps(),
  worktreeOk: false,
};

interface Api {
  sessions?: S[];
  repos?: () => Response;
  prs?: () => Response;
  // Responses for POST /api/sessions, then successive GET /api/sessions/1 polls (last repeats).
  created?: S[];
  polls?: S[];
}

function stubApi({ sessions = [], repos, prs, created = [session], polls = [session] }: Api = {}) {
  let posts = 0;
  let gets = 0;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const route = `${method} ${url}`;
    if (route === 'GET /api/repos') {
      if (repos) return repos();
      return Response.json([
        { path: '/dev/recent', name: 'recent', lastOpened: '2026-11-02T10:00:00.000Z' },
        { path: '/dev/other', name: 'other', lastOpened: null },
      ]);
    }
    if (route === 'POST /api/repos/open') return Response.json({ ok: true });
    if (route === 'GET /api/sessions') return Response.json(sessions);
    if (route === `GET /api/prs?repo=${encodeURIComponent('/dev/other')}`) {
      if (prs) return prs();
      return Response.json([
        {
          number: 7,
          title: 'Add feature',
          author: 'octocat',
          additions: 12,
          deletions: 3,
          changedFiles: 2,
        },
      ]);
    }
    if (route === 'POST /api/sessions')
      return Response.json(created[Math.min(posts++, created.length - 1)]);
    if (route === 'GET /api/sessions/1')
      return Response.json(polls[Math.min(gets++, polls.length - 1)]);
    if (route === 'POST /api/sessions/1/close')
      return Response.json({ ...session, status: 'closed' });
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const postedSession = (fetchMock: ReturnType<typeof stubApi>) =>
  fetchMock.mock.calls
    .filter(([url, init]) => url === '/api/sessions' && init?.method === 'POST')
    .map(([, init]): unknown => {
      const body = init?.body;
      if (typeof body !== 'string') throw new TypeError('POST /api/sessions without a JSON body');
      return JSON.parse(body);
    });

const stepItems = () =>
  within(screen.getByRole('list', { name: 'Creating workspace' }))
    .getAllByRole('listitem')
    .map((li) => [li.textContent, li.className]);

async function pickRepo() {
  await userEvent.click(await screen.findByRole('button', { name: /other/ }));
}

describe('repo picker', () => {
  it('lists repos in server order and opens the one you pick', async () => {
    const fetchMock = stubApi();
    render(<App />);

    const list = await screen.findByRole('list', { name: 'Repos' });
    expect(
      within(list)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([expect.stringContaining('recent'), expect.stringContaining('other')]);

    await userEvent.click(screen.getByRole('button', { name: /other/ }));

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/repos/open',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ path: '/dev/other' }),
      }),
    );
    expect(await screen.findByRole('heading', { name: 'other' })).toBeTruthy();
  });

  it('shows a loading skeleton, then an error with Retry when the repo scan fails', async () => {
    let fail = true;
    stubApi({
      repos: () => (fail ? Response.json({ error: 'EACCES' }, { status: 500 }) : Response.json([])),
    });
    render(<App />);

    expect(screen.getByLabelText('Loading repos').getAttribute('aria-busy')).toBe('true');
    expect((await screen.findByRole('alert')).textContent).toContain('EACCES');

    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      (await screen.findByText('No git repos found under these folders.')).closest('.empty-state'),
    ).toBeTruthy();
  });
});

describe('repo filter', () => {
  const repo = (name: string, path = `/dev/${name}`) => ({ path, name, lastOpened: null });
  // Server order, not alphabetical; `other` lives under a path containing "rb", which must not match.
  const repos = () =>
    Response.json([
      repo('rubber'),
      repo('other', '/srv/rb/other'),
      repo('review-boss'),
      repo('sandbox'),
    ]);
  const shown = async () =>
    within(await screen.findByRole('list', { name: 'Repos' }))
      .getAllByRole('button')
      .map((b) => b.querySelector('strong')?.textContent);

  it('narrows the list by fuzzy match on name in its usual order, and clearing restores it', async () => {
    stubApi({ repos });
    render(<App />);
    const filter = await screen.findByRole('searchbox', { name: 'Filter repos' });

    await userEvent.type(filter, 'RB');
    expect(await shown()).toEqual(['rubber', 'review-boss']);

    await userEvent.clear(filter);
    expect(await shown()).toEqual(['rubber', 'other', 'review-boss', 'sandbox']);
  });

  it('says when nothing matches, keeping the box', async () => {
    stubApi({ repos });
    render(<App />);

    await userEvent.type(await screen.findByRole('searchbox', { name: 'Filter repos' }), 'zzz');

    expect(screen.getByText("No repos match 'zzz'")).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Repos' })).toBeNull();
    expect(screen.getByRole('searchbox', { name: 'Filter repos' })).toBeTruthy();
  });

  it('has no filter box when the scan found no repos', async () => {
    stubApi({ repos: () => Response.json([]) });
    render(<App />);

    expect(await screen.findByText('No git repos found under these folders.')).toBeTruthy();
    expect(screen.queryByRole('searchbox', { name: 'Filter repos' })).toBeNull();
  });

  it('resets when you leave the picker', async () => {
    stubApi({ sessions: [session], repos });
    render(<App />);
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Filter repos' }), 'rb');
    expect(await shown()).toEqual(['rubber', 'review-boss']);

    const open = screen.getByRole('list', { name: 'Open sessions' });
    await userEvent.click(within(open).getByRole('button', { name: /^PR #7 Add feature/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Close session' }));

    expect(await shown()).toEqual(['rubber', 'other', 'review-boss', 'sandbox']);
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: 'Filter repos' }).value).toBe(
      '',
    );
  });
});

describe('PR picker', () => {
  it("shows the repo's open PRs and starts a session for the one you pick", async () => {
    const fetchMock = stubApi();
    render(<App />);
    await pickRepo();

    const pr = await screen.findByRole('button', { name: /#7 Add feature/ });
    expect(pr.textContent).toContain('octocat');
    expect(pr.textContent).toContain('+12');
    expect(pr.textContent).toContain('−3');
    await userEvent.click(pr);

    expect(postedSession(fetchMock)).toEqual([{ repo: '/dev/other', pr: 7 }]);
    expect(await screen.findByRole('heading', { name: '#7 Add feature' })).toBeTruthy();
    expect(screen.getByText(session.worktreePath)).toBeTruthy();
    // The title opens the PR on GitHub in a new tab.
    const link = screen.getByRole('link', { name: '#7 Add feature' });
    expect(link.getAttribute('href')).toBe('https://github.com/acme/other/pull/7');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('starts a session from a pasted PR URL', async () => {
    const fetchMock = stubApi();
    render(<App />);
    await pickRepo();

    await userEvent.type(
      await screen.findByLabelText('PR URL or number'),
      'https://github.com/acme/other/pull/7',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Open PR' }));

    expect(postedSession(fetchMock)).toEqual([
      { repo: '/dev/other', pr: 'https://github.com/acme/other/pull/7' },
    ]);
    expect(await screen.findByRole('heading', { name: '#7 Add feature' })).toBeTruthy();
  });

  it('shows step progress with the PR list disabled while the workspace is created', async () => {
    stubApi({
      created: [creating],
      polls: [{ ...creating, steps: steps('done', 'active') }, session],
    });
    render(<App />);
    await pickRepo();
    await userEvent.click(await screen.findByRole('button', { name: /#7 Add feature/ }));

    await waitFor(() => expect(document.querySelector('li.step-active')).toBeTruthy());
    expect(stepItems()).toEqual([
      ['Resolving PR', 'step-done'],
      [expect.stringMatching(/^Fetching PR head\s*\d+s$/), 'step-active'],
      ['Fetching base branch', 'step-pending'],
      ['Computing merge-base', 'step-pending'],
      ['Creating worktree', 'step-pending'],
    ]);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /#7 Add feature/ }).disabled).toBe(
      true,
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Open PR' }).disabled).toBe(true);

    expect(
      await screen.findByRole('heading', { name: '#7 Add feature' }, { timeout: 3000 }),
    ).toBeTruthy();
  });

  it('shows which step failed with its error, and Retry starts again', async () => {
    const failed = {
      ...creating,
      status: 'failed',
      steps: steps('done', 'failed'),
      error: "couldn't find remote ref",
    };
    const fetchMock = stubApi({ created: [creating, session], polls: [failed] });
    render(<App />);
    await pickRepo();
    await userEvent.click(await screen.findByRole('button', { name: /#7 Add feature/ }));

    const alert = await screen.findByRole('alert', {}, { timeout: 3000 });
    expect(alert.textContent).toContain('Fetching PR head');
    expect(alert.textContent).toContain("couldn't find remote ref");
    expect(stepItems()[1]).toEqual(['Fetching PR head', 'step-failed']);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /#7 Add feature/ }).disabled).toBe(
      false,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(postedSession(fetchMock)).toEqual([
      { repo: '/dev/other', pr: 7 },
      { repo: '/dev/other', pr: 7 },
    ]);
    expect(await screen.findByRole('heading', { name: '#7 Add feature' })).toBeTruthy();
  });

  it('shows an error with Retry when the PR list fails to load, and an empty state', async () => {
    let fail = true;
    stubApi({
      prs: () =>
        fail ? Response.json({ error: 'gh: not logged in' }, { status: 500 }) : Response.json([]),
    });
    render(<App />);
    await pickRepo();

    expect((await screen.findByRole('alert')).textContent).toContain('gh: not logged in');
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect((await screen.findByText('No open PRs')).closest('.empty-state')).toBeTruthy();
  });
});

describe('sessions', () => {
  it('resumes an open session and closing it returns to the picker', async () => {
    const fetchMock = stubApi({ sessions: [session] });
    render(<App />);

    const open = await screen.findByRole('list', { name: 'Open sessions' });
    await userEvent.click(within(open).getByRole('button', { name: /^PR #7 Add feature/ }));
    expect(await screen.findByRole('heading', { name: '#7 Add feature' })).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Close session' }));

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/close',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(await screen.findByRole('heading', { name: 'Pick a repo' })).toBeTruthy();
  });

  it('resuming a session whose workspace is broken offers to recreate it', async () => {
    const fetchMock = stubApi({
      sessions: [{ ...session, worktreeOk: false }],
      created: [creating],
      polls: [session],
    });
    render(<App />);

    const open = await screen.findByRole('list', { name: 'Open sessions' });
    await userEvent.click(within(open).getByRole('button', { name: /^PR #7 Add feature/ }));

    expect((await screen.findByRole('alert')).textContent).toContain('missing or broken');
    expect(screen.queryByRole('button', { name: 'Close session' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Recreate workspace' }));

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/close',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(postedSession(fetchMock)).toEqual([{ repo: '/dev/other', pr: 7 }]);
    expect(
      await screen.findByRole('heading', { name: '#7 Add feature' }, { timeout: 3000 }),
    ).toBeTruthy();
  });
});
