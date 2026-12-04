import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseApiJson, type UpdateStatus } from './api';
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
  lastResult: null,
};
const upToDate: UpdateStatus = {
  current: '1.2.0',
  latest: { version: '1.2.0', url: 'https://github.com/froogle/review-boss/releases/tag/v1.2.0' },
  available: false,
  lastResult: null,
};

// The app's API, with GET /api/update answered by `update` and POST /api/update/skip by `skip`
// (a Response for a failure).
let settings: Record<string, unknown>;
function stubApi(
  update: () => UpdateStatus | Response,
  skip: () => UpdateStatus | Response = () => new Response('not found', { status: 404 }),
) {
  settings = {
    theme: 'navy',
    fontScale: 1,
    roots: ['/dev'],
    scanDepth: 3,
    checkForUpdates: true,
    version: '1.2.0',
  };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/update/skip') {
      const answer = skip();
      return answer instanceof Response ? answer : Response.json(answer);
    }
    if (url === '/api/update') {
      const answer = update();
      return answer instanceof Response ? answer : Response.json(answer);
    }
    if (url === '/api/settings') {
      // GET, or PUT (the saved patch echoed onto the settings)
      if (typeof init?.body === 'string')
        settings = { ...settings, ...parseApiJson<Record<string, unknown>>(init.body) };
      return Response.json(settings);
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

  it('stops asking once it is gone', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const fetchMock = stubApi(() => upToDate);
    const { unmount } = render(<UpdateBanner />);
    await waitFor(() => expect(updateAsked(fetchMock)).toBe(1));

    unmount();
    await act(() => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS * 2));

    expect(updateAsked(fetchMock)).toBe(1);
  });
});

describe('Skip this version', () => {
  it('records the skip and hides the banner', async () => {
    const fetchMock = stubApi(
      () => newer,
      () => ({ ...newer, available: false }),
    );
    render(<UpdateBanner />);
    await screen.findByRole('status', { name: 'Update available' });

    await userEvent.click(screen.getByRole('button', { name: 'Skip this version' }));

    await waitFor(() => expect(banner()).toBeNull());
    const posted = fetchMock.mock.calls.filter(([url]) => url === '/api/update/skip');
    expect(posted).toHaveLength(1);
    expect(posted[0]?.[1]).toMatchObject({ method: 'POST', body: '{"version":"1.3.0"}' });
  });

  it('keeps the banner and says why when the skip fails', async () => {
    stubApi(
      () => newer,
      () => Response.json({ message: 'disk full' }, { status: 500 }),
    );
    render(<UpdateBanner />);
    await screen.findByRole('status', { name: 'Update available' });

    await userEvent.click(screen.getByRole('button', { name: 'Skip this version' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Could not skip:');
    expect(banner()).not.toBeNull();
  });
});

describe('the Check for updates setting', () => {
  it('when off, shows nothing and never asks', async () => {
    const fetchMock = stubApi(() => newer);
    render(<UpdateBanner checkForUpdates={false} />);

    await act(() => Promise.resolve());

    expect(updateAsked(fetchMock)).toBe(0);
    expect(banner()).toBeNull();
  });

  it('hides the banner at once when turned off, and asks again when turned back on', async () => {
    const fetchMock = stubApi(() => newer);
    const { rerender } = render(<UpdateBanner checkForUpdates />);
    await screen.findByRole('status', { name: 'Update available' });

    rerender(<UpdateBanner checkForUpdates={false} />);
    expect(banner()).toBeNull();
    expect(updateAsked(fetchMock)).toBe(1);

    rerender(<UpdateBanner checkForUpdates />);
    await screen.findByRole('status', { name: 'Update available' });
    expect(updateAsked(fetchMock)).toBe(2);
  });

  it('goes as soon as the box is cleared in Settings, without asking again', async () => {
    const fetchMock = stubApi(() => newer);
    render(<App />);
    await screen.findByRole('status', { name: 'Update available' });
    const asked = updateAsked(fetchMock);

    await userEvent.click(screen.getByRole('button', { name: 'Settings' }));
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Check for updates' }));

    expect(banner()).toBeNull();
    expect(updateAsked(fetchMock)).toBe(asked);
  });
});

describe('the last update result', () => {
  const log = '/home/me/.review-boss/update.log';
  const succeeded: UpdateStatus = {
    ...upToDate,
    lastResult: { status: 'succeeded', version: '1.2.0', log: null },
  };
  const failed = (version: string): UpdateStatus => ({
    ...upToDate,
    lastResult: { status: 'failed', version, log },
  });
  const notice = () => screen.queryByRole('status', { name: 'Update result' });
  const failure = () => screen.queryByRole('alert', { name: 'Update result' });

  it('says the update succeeded, even with no newer release, until dismissed', async () => {
    stubApi(() => succeeded);
    render(<UpdateBanner />);

    const shown = await screen.findByRole('status', { name: 'Update result' });
    expect(shown.textContent).toContain('Updated to v1.2.0');
    expect(banner()).toBeNull();

    await userEvent.click(within(shown).getByRole('button', { name: 'Dismiss' }));
    expect(notice()).toBeNull();
  });

  it('says the update failed, with the log path, until dismissed', async () => {
    stubApi(() => failed('1.3.0'));
    render(<UpdateBanner />);

    const shown = await screen.findByRole('alert', { name: 'Update result' });
    expect(shown.textContent).toContain('Update to v1.3.0 failed, see');
    expect(shown.querySelector('code')?.textContent).toBe(log);

    await userEvent.click(within(shown).getByRole('button', { name: 'Dismiss' }));
    expect(failure()).toBeNull();
  });

  it('names no version when the launcher had none', async () => {
    stubApi(() => failed(''));
    render(<UpdateBanner />);

    const shown = await screen.findByRole('alert', { name: 'Update result' });
    expect(shown.textContent).toContain('Update failed, see');
    expect(shown.textContent).not.toContain('Update to');
  });

  it('shows next to the update banner, and dismissing it leaves the banner', async () => {
    stubApi(() => ({ ...newer, lastResult: succeeded.lastResult }));
    render(<UpdateBanner />);
    const shown = await screen.findByRole('status', { name: 'Update result' });
    expect(banner()).not.toBeNull();

    await userEvent.click(within(shown).getByRole('button', { name: 'Dismiss' }));

    expect(notice()).toBeNull();
    expect(banner()).not.toBeNull();
  });

  it('stays dismissed when the banner asks again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const fetchMock = stubApi(() => succeeded);
    render(<UpdateBanner />);
    const shown = await screen.findByRole('status', { name: 'Update result' });
    await userEvent.click(within(shown).getByRole('button', { name: 'Dismiss' }));

    await act(() => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS));

    expect(updateAsked(fetchMock)).toBe(2);
    expect(notice()).toBeNull();
  });
});
