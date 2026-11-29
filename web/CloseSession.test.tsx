import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';

// #39 Closing a session from the home screen's Open sessions list.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const pr = {
  id: 1,
  kind: 'pr',
  repo: '/dev/other',
  prNumber: 7,
  title: 'Add feature',
  baseSha: 'b'.repeat(40),
  headSha: 'h'.repeat(40),
  worktreePath: '/home/.review-boss/worktrees/other-7',
  status: 'open',
  createdAt: '2026-11-28T12:00:00.000Z',
  closedAt: null,
  steps: [],
  error: null,
  worktreeOk: true,
};
const local = {
  ...pr,
  id: 2,
  kind: 'local',
  prNumber: 0,
  title: 'Local changes on mywork',
  worktreePath: '/home/.review-boss/worktrees/local-2',
};

interface Check {
  unsentDrafts: number;
  runningAgents: string[];
}

interface Api {
  check?: Check;
  close?: () => Response | Promise<Response>;
}

// `close`: the response to POST close (default: closed).
function stubApi({
  check = { unsentDrafts: 0, runningAgents: [] },
  close = () => Response.json({ ...pr, status: 'closed' }),
}: Api = {}) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const route = `${init?.method ?? 'GET'} ${url}`;
    if (route === 'GET /api/repos') return Response.json([]);
    if (route === 'GET /api/sessions') return Response.json([pr, local]);
    if (/^GET \/api\/sessions\/\d+\/close-check$/.test(route)) return Response.json(check);
    if (/^POST \/api\/sessions\/\d+\/close$/.test(route)) return close();
    return Response.json({ error: `unexpected ${route}` }, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const closes = (fetchMock: ReturnType<typeof stubApi>) =>
  fetchMock.mock.calls
    .filter(([url, init]) => url.endsWith('/close') && init?.method === 'POST')
    .map(([url]) => url);

async function card(name: RegExp) {
  const list = await screen.findByRole('list', { name: 'Open sessions' });
  const item = within(list)
    .getAllByRole('listitem')
    .find((li) => name.test(li.textContent));
  if (!item) throw new Error(`no open session card matching ${name}`);
  return item;
}

describe('closing a session from the home screen', () => {
  it('closes after an inline confirm, without opening the session, and drops the card', async () => {
    const fetchMock = stubApi();
    render(<App />);
    const item = await card(/Add feature/);

    await userEvent.click(
      within(item).getByRole('button', { name: 'Close session #7 Add feature' }),
    );
    const confirm = await within(item).findByRole('group', { name: 'Close #7 Add feature?' });
    expect(confirm.textContent).toContain('/home/.review-boss/worktrees/other-7 will be removed');
    expect(closes(fetchMock)).toEqual([]);

    await userEvent.click(within(confirm).getByRole('button', { name: 'Close session' }));

    await waitFor(() => expect(screen.queryByText('Add feature')).toBeNull());
    expect(closes(fetchMock)).toEqual(['/api/sessions/1/close']);
    expect(screen.getByRole('heading', { name: 'Pick a repo' })).toBeTruthy(); // still home, nothing opened
    expect(
      within(screen.getByRole('list', { name: 'Open sessions' })).getByText(
        'Local changes on mywork',
      ),
    ).toBeTruthy();
  });

  it('Keep cancels the confirm and closes nothing', async () => {
    const fetchMock = stubApi();
    render(<App />);
    const item = await card(/Add feature/);

    await userEvent.click(
      within(item).getByRole('button', { name: 'Close session #7 Add feature' }),
    );
    await userEvent.click(await within(item).findByRole('button', { name: 'Keep' }));

    expect(within(item).queryByRole('group')).toBeNull();
    expect(closes(fetchMock)).toEqual([]);
  });

  it('warns about accepted drafts not yet posted and agents that will be cancelled', async () => {
    stubApi({ check: { unsentDrafts: 2, runningAgents: ['Security', 'Cartographer'] } });
    render(<App />);
    const item = await card(/Add feature/);

    await userEvent.click(
      within(item).getByRole('button', { name: 'Close session #7 Add feature' }),
    );
    const confirm = await within(item).findByRole('group', { name: 'Close #7 Add feature?' });

    expect(confirm.textContent).toContain(
      '2 accepted drafts have not been posted and will be lost',
    );
    expect(confirm.textContent).toContain(
      'Running agents will be cancelled: Security, Cartographer',
    );
  });

  it('words the drafts warning for a local session as export', async () => {
    stubApi({ check: { unsentDrafts: 1, runningAgents: [] } });
    render(<App />);
    const item = await card(/Local changes/);

    await userEvent.click(
      within(item).getByRole('button', { name: 'Close session Local changes on mywork' }),
    );
    const confirm = await within(item).findByRole('group', {
      name: 'Close Local changes on mywork?',
    });

    expect(confirm.textContent).toContain(
      '1 accepted draft will be lost: export the review first if you still need it',
    );
  });

  it('shows progress while closing, then the error, and keeps the card', async () => {
    let answer = (_: Response) => {};
    stubApi({ close: () => new Promise<Response>((r) => (answer = r)) });
    render(<App />);
    const item = await card(/Add feature/);

    await userEvent.click(
      within(item).getByRole('button', { name: 'Close session #7 Add feature' }),
    );
    await userEvent.click(await within(item).findByRole('button', { name: 'Close session' }));

    expect(within(item).getByText('Removing worktree')).toBeTruthy();
    expect(
      within(item).getByRole<HTMLButtonElement>('button', { name: /Close session$/ }).disabled,
    ).toBe(true);

    answer(Response.json({ error: 'git worktree remove failed' }, { status: 500 }));

    const alert = await within(item).findByRole('alert');
    expect(alert.textContent).toContain('Could not close the session');
    expect(alert.textContent).toContain('git worktree remove failed');
    expect(screen.getByText('Add feature')).toBeTruthy();
  });
});
