import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';

vi.mock('./DiffEditor', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const pr = (number: number, title: string, isDraft = false) => ({
  number,
  title,
  author: 'octocat',
  additions: 1,
  deletions: 2,
  changedFiles: 3,
  isDraft,
});

// /api/prs answers by the query it gets: filters -> PRs.
function stubApi(
  prs: (query: URLSearchParams) => object[] = () => [
    pr(7, 'Add feature'),
    pr(8, 'WIP thing', true),
  ],
) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const route = `${init?.method ?? 'GET'} ${url}`;
    if (route === 'GET /api/repos') {
      return Response.json([
        { path: '/dev/other', name: 'other', lastOpened: null },
        { path: '/dev/third', name: 'third', lastOpened: null },
      ]);
    }
    if (route === 'POST /api/repos/open') return Response.json({ ok: true });
    if (route === 'GET /api/sessions') return Response.json([]);
    if (url.startsWith('/api/prs?'))
      return Response.json(prs(new URLSearchParams(url.split('?', 2)[1])));
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const prQueries = (f: ReturnType<typeof stubApi>) =>
  f.mock.calls.map(([u]) => u).filter((u) => u.startsWith('/api/prs?'));
// The filter part of the last PR list request.
const lastQuery = (f: ReturnType<typeof stubApi>) => {
  const last = prQueries(f).at(-1);
  if (last === undefined) throw new Error('no PR list request yet');
  const q = new URLSearchParams(last.split('?', 2)[1]);
  q.delete('repo');
  return q.toString();
};

async function openRepo(name = 'other') {
  render(<App />);
  await userEvent.click(
    await screen.findByRole('button', { name: (accessible) => accessible.includes(name) }),
  );
  await screen.findByRole('list', { name: 'Open PRs' });
}

const filters = () => screen.getByRole('group', { name: 'Filter PRs' });
const chip = (name: string) => within(filters()).getByRole('button', { name });
const pressed = (name: string) => chip(name).getAttribute('aria-pressed');
const search = () =>
  within(filters()).getByRole<HTMLInputElement>('searchbox', { name: 'Search PRs' });

describe('PR list filters', () => {
  it('combines chips into the PR query; Draft and Ready exclude each other', async () => {
    const fetchMock = stubApi();
    await openRepo();
    expect(lastQuery(fetchMock)).toBe('');

    await userEvent.click(chip('Mine'));
    await userEvent.click(chip('Review requested'));
    await userEvent.click(chip('Assigned to me'));
    await userEvent.click(chip('Draft'));
    await waitFor(() =>
      expect(lastQuery(fetchMock)).toBe('mine=true&requested=true&assigned=true&draft=draft'),
    );

    await userEvent.click(chip('Ready'));
    expect(pressed('Draft')).toBe('false');
    expect(pressed('Ready')).toBe('true');
    await waitFor(() =>
      expect(lastQuery(fetchMock)).toBe('mine=true&requested=true&assigned=true&draft=ready'),
    );

    await userEvent.click(chip('Not reviewed by me'));
    await waitFor(() => expect(lastQuery(fetchMock)).toContain('reviewed=no'));
    await userEvent.click(chip('Has my review'));
    expect(pressed('Not reviewed by me')).toBe('false');
    await waitFor(() => expect(lastQuery(fetchMock)).toContain('reviewed=yes'));

    await userEvent.click(chip('Mine'));
    await waitFor(() => expect(lastQuery(fetchMock)).not.toContain('mine'));
  });

  it('sends search text as q once typing pauses', async () => {
    const fetchMock = stubApi();
    await openRepo();
    const before = prQueries(fetchMock).length;

    await userEvent.type(search(), '--repo evil/x');

    await waitFor(() => expect(lastQuery(fetchMock)).toBe('q=--repo+evil%2Fx'));
    expect(prQueries(fetchMock)).toHaveLength(before + 1);
  });

  it('shows the count, a draft badge, and a filtered empty state with Clear filters', async () => {
    stubApi((q) =>
      (q.get('mine') ?? '') === '' ? [pr(7, 'Add feature'), pr(8, 'WIP thing', true)] : [],
    );
    await openRepo();
    expect(screen.getByText('2 open PRs')).toBeTruthy();
    const wip = within(screen.getByRole('list', { name: 'Open PRs' })).getByRole('button', {
      name: /WIP thing/,
    });
    expect(within(wip).getByText('Draft')).toBeTruthy();

    await userEvent.click(chip('Mine'));
    expect(await screen.findByText('No open PRs match these filters')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

    expect(await screen.findByRole('list', { name: 'Open PRs' })).toBeTruthy();
    expect(pressed('Mine')).toBe('false');
  });

  it('remembers the last filters per repo, and Clear all resets them', async () => {
    const fetchMock = stubApi();
    await openRepo('other');
    await userEvent.click(chip('Mine'));
    await userEvent.type(search(), 'login');
    await waitFor(() => expect(lastQuery(fetchMock)).toBe('mine=true&q=login'));
    cleanup();

    await openRepo('third');
    expect(lastQuery(fetchMock)).toBe('');
    expect(pressed('Mine')).toBe('false');
    cleanup();

    await openRepo('other');
    expect(lastQuery(fetchMock)).toBe('mine=true&q=login');
    expect(pressed('Mine')).toBe('true');
    expect(search().value).toBe('login');

    await userEvent.click(within(filters()).getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(lastQuery(fetchMock)).toBe(''));
    expect(search().value).toBe('');
    expect(
      within(filters()).getByRole<HTMLButtonElement>('button', { name: 'Clear all' }).disabled,
    ).toBe(true);
  });
});
