import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { UpdateStatus } from './api';
import { App } from './App';
import { UPDATE_POLL_MS, UpdateBanner } from './UpdateBanner';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const newer: UpdateStatus = {
  current: '1.2.0',
  latest: { version: '1.3.0', url: 'https://github.com/froogle/review-boss/releases/tag/v1.3.0' },
  available: true,
};
const upToDate: UpdateStatus = {
  current: '1.2.0',
  latest: { version: '1.2.0', url: 'https://github.com/froogle/review-boss/releases/tag/v1.2.0' },
  available: false,
};

// The app's API, with GET /api/update answered by `update` (a Response for a failure).
function stubApi(update: () => UpdateStatus | Response) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/update') {
      const answer = update();
      return answer instanceof Response ? answer : Response.json(answer);
    }
    if (url === '/api/repos')
      return Response.json([{ path: '/dev/other', name: 'other', lastOpened: null }]);
    if (url === '/api/sessions' || url.startsWith('/api/prs?')) return Response.json([]);
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const banner = () => screen.queryByRole('status', { name: 'Update available' });
const updateAsked = (fetchMock: ReturnType<typeof stubApi>) =>
  fetchMock.mock.calls.filter(([url]) => url === '/api/update').length;

describe('the update banner', () => {
  it('shows the new version, the release notes and the update command when one is available', async () => {
    stubApi(() => newer);
    render(<App />);

    const shown = await screen.findByRole('status', { name: 'Update available' });

    expect(shown.textContent).toContain('review-boss v1.3.0 is available (you have v1.2.0)');
    const notes = screen.getByRole('link', { name: 'Release notes' });
    expect(notes.getAttribute('href')).toBe(newer.latest?.url);
    expect(notes.getAttribute('target')).toBe('_blank');
    expect(shown.querySelector('code')?.textContent).toBe('scripts/update.sh');
  });

  it('stays on every screen: still there after opening a repo', async () => {
    stubApi(() => newer);
    render(<App />);
    await screen.findByRole('status', { name: 'Update available' });

    await userEvent.click(await screen.findByRole('button', { name: /other/ }));

    expect(await screen.findByRole('heading', { name: 'other' })).toBeTruthy();
    expect(banner()).not.toBeNull();
  });

  it('is hidden when no update is available', async () => {
    const fetchMock = stubApi(() => upToDate);
    render(<App />);

    await waitFor(() => expect(updateAsked(fetchMock)).toBe(1));
    await screen.findByRole('list', { name: 'Repos' });

    expect(banner()).toBeNull();
  });

  it('stays hidden and silent when the server cannot answer', async () => {
    const fetchMock = stubApi(() => new Response('not found', { status: 404 }));
    render(<App />);

    await waitFor(() => expect(updateAsked(fetchMock)).toBe(1));
    await screen.findByRole('list', { name: 'Repos' });

    expect(banner()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks again every UPDATE_POLL_MS', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let answer = upToDate;
    const fetchMock = stubApi(() => answer);
    render(<UpdateBanner />);
    await waitFor(() => expect(updateAsked(fetchMock)).toBe(1));
    expect(banner()).toBeNull();

    answer = newer;
    await act(() => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS));

    expect(updateAsked(fetchMock)).toBe(2);
    expect(await screen.findByRole('status', { name: 'Update available' })).toBeTruthy();
  });

  it('hides again when a later ask fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let answer: UpdateStatus | Response = newer;
    stubApi(() => answer);
    render(<UpdateBanner />);
    await screen.findByRole('status', { name: 'Update available' });

    answer = new Response('down', { status: 502 });
    await act(() => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS));

    await waitFor(() => expect(banner()).toBeNull());
  });
});
