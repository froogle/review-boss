import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const REPO = '/dev/other';

// The repo screen's reads; session creation is only checked by what the UI sends.
function stubApi() {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const route = `${init?.method ?? 'GET'} ${url}`;
    if (route === 'GET /api/repos')
      return Response.json([{ path: REPO, name: 'other', lastOpened: null }]);
    if (route === 'POST /api/repos/open') return Response.json({ ok: true });
    if (route === 'GET /api/sessions') return Response.json([]);
    if (url.startsWith('/api/prs?')) {
      return Response.json([
        {
          number: 7,
          title: 'Add feature',
          author: 'octocat',
          additions: 1,
          deletions: 2,
          changedFiles: 3,
          isDraft: false,
        },
      ]);
    }
    if (route === `GET /api/local-bases?repo=${encodeURIComponent(REPO)}`) {
      return Response.json({ defaultBase: 'origin/main', branch: 'mywork', branches: ['main'] });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// The JSON bodies POSTed to `url`.
const posted = (f: ReturnType<typeof stubApi>, url: string) =>
  f.mock.calls
    .filter(([u, init]) => u === url && init?.method === 'POST')
    .map(([, init]): unknown => JSON.parse(typeof init?.body === 'string' ? init.body : 'null'));

async function openRepo() {
  const fetchMock = stubApi();
  render(<App />);
  await userEvent.click(await screen.findByRole('button', { name: /other/ }));
  return fetchMock;
}

const tab = (name: string) => screen.getByRole('tab', { name });
const panel = () => screen.getByRole('tabpanel');
const filters = () => screen.getByRole('group', { name: 'Filter PRs' });
// Whether each element comes after the one before it in the document.
const inOrder = (first: Element, ...rest: Element[]) =>
  rest.every((el, i) => {
    const prev = i === 0 ? first : rest[i - 1];
    return (
      prev !== undefined &&
      (prev.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
  });

describe('repo screen modes', () => {
  it('shows the two modes as tabs, with Open a PR selected and its panel shown', async () => {
    await openRepo();

    const tabs = within(screen.getByRole('tablist', { name: 'What to review' })).getAllByRole(
      'tab',
    );
    expect(tabs.map((t) => [t.textContent, t.getAttribute('aria-selected')])).toEqual([
      ['Open a PR', 'true'],
      ['Review my changes', 'false'],
    ]);
    expect(screen.getByRole('tabpanel', { name: 'Open a PR' })).toBe(panel());
    expect(within(panel()).getByRole('heading', { name: 'Open a pull request' })).toBeTruthy();
    expect(await within(panel()).findByRole('list', { name: 'Open PRs' })).toBeTruthy();
    // Only the selected tab controls the panel, which shows its mode.
    expect(tabs.map((t) => t.getAttribute('aria-controls'))).toEqual([panel().id, null]);
  });

  it('switches panels when a tab is clicked, and back', async () => {
    await openRepo();

    await userEvent.click(tab('Review my changes'));
    expect(tab('Review my changes').getAttribute('aria-selected')).toBe('true');
    expect(tab('Open a PR').getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('tabpanel', { name: 'Review my changes' })).toBe(panel());
    expect(
      within(panel()).getByRole('heading', { name: 'Review your local changes' }),
    ).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Open a pull request' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Filter PRs' })).toBeNull();

    await userEvent.click(tab('Open a PR'));
    expect(screen.getByRole('tabpanel', { name: 'Open a PR' })).toBe(panel());
    expect(within(panel()).getByRole('heading', { name: 'Open a pull request' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Review your local changes' })).toBeNull();
  });

  it('does not switch tabs with the arrow keys', async () => {
    await openRepo();

    tab('Open a PR').focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(tab('Open a PR').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel', { name: 'Open a PR' })).toBe(panel());
  });

  it('does not remember the mode: the repo opens on Open a PR again', async () => {
    await openRepo();
    await userEvent.click(tab('Review my changes'));
    const stored = Object.keys(localStorage);
    cleanup();

    await openRepo();
    expect(tab('Open a PR').getAttribute('aria-selected')).toBe('true');
    expect(stored).toEqual([]);
  });
});

describe('PR panel', () => {
  it('puts every filter in the labelled Filter strip, and the pasted-PR form outside it', async () => {
    await openRepo();
    await screen.findByRole('list', { name: 'Open PRs' });

    const strip = filters();
    expect(within(strip).getByText('Filter')).toBeTruthy();
    for (const name of [
      'Mine',
      'Review requested',
      'Assigned to me',
      'Draft',
      'Ready',
      'Has my review',
      'Not reviewed by me',
    ]) {
      expect(within(strip).getByRole('button', { name, pressed: false })).toBeTruthy();
    }
    expect(within(strip).getByRole('searchbox', { name: 'Search PRs' })).toBeTruthy();
    expect(within(strip).getByRole('button', { name: 'Clear all' })).toBeTruthy();

    const pasted = within(panel()).getByLabelText('PR URL or number');
    expect(strip.contains(pasted)).toBe(false);
    expect(strip.contains(within(panel()).getByRole('button', { name: 'Open PR' }))).toBe(false);
  });

  it('lays the panel out as header row, filter strip, then the count and list', async () => {
    await openRepo();
    const list = await within(panel()).findByRole('list', { name: 'Open PRs' });

    expect(
      inOrder(
        within(panel()).getByRole('heading', { name: 'Open a pull request' }),
        within(panel()).getByLabelText('PR URL or number'),
        filters(),
        within(panel()).getByText('1 open PR'),
        list,
      ),
    ).toBe(true);
  });

  it('opens a listed PR from the panel', async () => {
    const fetchMock = await openRepo();

    await userEvent.click(await within(panel()).findByRole('button', { name: /#7 Add feature/ }));
    await waitFor(() =>
      expect(posted(fetchMock, '/api/sessions')).toEqual([{ repo: REPO, pr: 7 }]),
    );
  });

  it('opens a pasted PR from the panel header', async () => {
    const fetchMock = await openRepo();

    await userEvent.type(within(panel()).getByLabelText('PR URL or number'), '42');
    await userEvent.click(within(panel()).getByRole('button', { name: 'Open PR' }));
    await waitFor(() =>
      expect(posted(fetchMock, '/api/sessions')).toEqual([{ repo: REPO, pr: '42' }]),
    );
    // Creation progress (here the failed start) shows under the header row, above the filters.
    const progress = await within(panel()).findByRole('alert');
    expect(inOrder(within(panel()).getByLabelText('PR URL or number'), progress, filters())).toBe(
      true,
    );
  });
});

describe('local panel', () => {
  it('starts a local review from the Review my changes tab', async () => {
    const fetchMock = await openRepo();

    await userEvent.click(tab('Review my changes'));
    await userEvent.click(
      await within(panel()).findByRole('button', { name: 'Start reviewing my changes' }),
    );
    await waitFor(() =>
      expect(posted(fetchMock, '/api/local-sessions')).toEqual([
        { repo: REPO, base: 'origin/main' },
      ]),
    );
  });
});
