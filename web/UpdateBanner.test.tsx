import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseApiJson, type UpdateStatus } from './api';
import { App } from './App';
import { modalIsOpen } from './sessionPanels';
import {
  UPDATE_POLL_MS,
  UPDATE_RESTART_POLL_MS,
  UPDATE_RESTART_TIMEOUT_MS,
  UpdateBanner,
} from './UpdateBanner';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const newer: UpdateStatus = {
  current: '1.2.0',
  latest: { version: '1.3.0', url: 'https://github.com/froogle/review-boss/releases/tag/v1.3.0' },
  available: true,
  canApply: false,
  reason: null,
  agentsRunning: false,
  lastResult: null,
};
const upToDate: UpdateStatus = {
  current: '1.2.0',
  latest: { version: '1.2.0', url: 'https://github.com/froogle/review-boss/releases/tag/v1.2.0' },
  available: false,
  canApply: false,
  reason: null,
  agentsRunning: false,
  lastResult: null,
};

// The app's API, with GET /api/update answered by `update` and POST /api/update/skip by `skip`
// (a Response for a failure).
let settings: Record<string, unknown>;
function stubApi(
  update: () => UpdateStatus | Response | Promise<UpdateStatus | Response>,
  skip: () => UpdateStatus | Response = () => new Response('not found', { status: 404 }),
  apply: () => Response | Promise<Response> = () => new Response('not found', { status: 404 }),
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
    if (url === '/api/update/apply') return apply();
    if (url === '/api/update/skip') {
      const answer = skip();
      return answer instanceof Response ? answer : Response.json(answer);
    }
    if (url === '/api/update') {
      const answer = await update();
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

describe('Update & restart', () => {
  const eligible: UpdateStatus = { ...newer, canApply: true };
  const log = '/home/me/.review-boss/update.log';
  const accepted = () => Response.json({ version: '1.3.0', log }, { status: 202 });
  const updateButton = () => screen.getByRole('button', { name: 'Update & restart' });
  const overlay = () => screen.queryByRole('dialog', { name: 'Updating' });
  const poll = () => act(() => vi.advanceTimersByTimeAsync(UPDATE_RESTART_POLL_MS));

  it('is offered on an eligible install', async () => {
    stubApi(() => eligible);
    render(<UpdateBanner />);

    await screen.findByRole('status', { name: 'Update available' });

    expect(updateButton()).toHaveProperty('disabled', false);
  });

  it('is disabled, with a tooltip, while agents run', async () => {
    stubApi(() => ({ ...eligible, agentsRunning: true }));
    render(<UpdateBanner />);
    await screen.findByRole('status', { name: 'Update available' });

    expect(updateButton()).toHaveProperty('disabled', true);
    expect(updateButton().closest('[title]')?.getAttribute('title')).toBe(
      'Wait for the agents to finish',
    );
  });

  it("keeps the notify-only form, with the reason, when this install can't apply it", async () => {
    stubApi(() => ({ ...newer, reason: 'uncommitted changes' }));
    render(<UpdateBanner />);

    const shown = await screen.findByRole('status', { name: 'Update available' });

    expect(shown.textContent).toContain("Can't update from here: uncommitted changes.");
    expect(shown.querySelector('code')?.textContent).toBe('scripts/update.sh');
    expect(screen.queryByRole('button', { name: 'Update & restart' })).toBeNull();
  });

  describe('after the click', () => {
    // Polls of the overlay answer from `answer`, which each test moves through the restart.
    let answer: () => UpdateStatus | Response | Promise<UpdateStatus | Response>;
    let reload: ReturnType<typeof vi.fn<() => void>>;
    // Fake time is frozen: let the fetches settle, then look.
    const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
    const found = async (role: string, name?: string) => {
      await flush();
      return screen.getByRole(role, name === undefined ? {} : { name });
    };
    const start = async (onApply: () => Response | Promise<Response> = accepted) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      answer = () => eligible;
      reload = vi.fn<() => void>();
      const fetchMock = stubApi(() => answer(), undefined, onApply);
      render(<UpdateBanner reload={reload} />);
      await found('status', 'Update available');
      fireEvent.click(updateButton());
      return fetchMock;
    };

    it('posts the version and shows the overlay', async () => {
      const fetchMock = await start();

      expect((await found('dialog', 'Updating')).textContent).toContain(
        'Updating review-boss to v1.3.0',
      );
      const posted = fetchMock.mock.calls.find(([url]) => url === '/api/update/apply');
      expect(posted?.[1]).toMatchObject({ method: 'POST', body: '{"version":"1.3.0"}' });
    });

    it('reloads when the server answers with the new version', async () => {
      await start();
      await found('dialog', 'Updating');

      answer = () => ({ ...upToDate, current: '1.3.0' });
      await poll();

      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('reloads when the server answers again after being down (a failed update rolled back)', async () => {
      await start();
      await found('dialog', 'Updating');

      answer = () => new Response('closing', { status: 503 });
      await poll();
      answer = () => new Response('', { status: 502 });
      await poll();
      expect(reload).not.toHaveBeenCalled();

      answer = () => ({
        ...eligible,
        lastResult: { status: 'failed', version: '1.3.0', log },
      });
      await poll();

      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('reloads after a network error once the server answers', async () => {
      await start();
      await found('dialog', 'Updating');

      answer = () => Promise.reject(new TypeError('Failed to fetch'));
      await poll();
      expect(reload).not.toHaveBeenCalled();
      answer = () => eligible;
      await poll();

      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('ignores a slow answer to a poll sent before the server was seen down', async () => {
      await start();
      await found('dialog', 'Updating');
      let answerSlow = (_s: UpdateStatus) => {};
      answer = () => new Promise<UpdateStatus>((r) => (answerSlow = r));
      await poll(); // the old server, still up, is slow to answer this one
      answer = () => new Response('closing', { status: 503 });
      await poll();

      await act(async () => answerSlow(eligible));

      expect(reload).not.toHaveBeenCalled();
      answer = () => eligible;
      await poll();
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('reloads once, however many answers come back', async () => {
      await start();
      await found('dialog', 'Updating');
      const pending: ((s: UpdateStatus) => void)[] = [];
      answer = () =>
        new Promise<UpdateStatus>((r) => {
          pending.push(r);
        });
      await poll();
      await poll();

      await act(async () => {
        for (const r of pending) r({ ...upToDate, current: '1.3.0' });
      });

      expect(reload).toHaveBeenCalledTimes(1);
    });

    it("is a modal the page behind it can't act under, and Escape leaves it open", async () => {
      await start();
      await found('dialog', 'Updating');

      expect(modalIsOpen()).toBe(true);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      await flush(); // the close request comes after the keydown's listeners
      expect(modalIsOpen()).toBe(true);
      expect(overlay()).not.toBeNull();
    });

    it('opens again when the browser closes it anyway (a second Escape)', async () => {
      await start();
      const shown = await found('dialog', 'Updating');

      if (!(shown instanceof HTMLDialogElement))
        throw new TypeError('the overlay is not a <dialog>');
      act(() => shown.close());

      expect(modalIsOpen()).toBe(true);
    });

    it("doesn't reload on the old server's answers before it goes down", async () => {
      await start();
      await found('dialog', 'Updating');

      // An earlier update's result, still reported by the old server while it stops.
      answer = () => ({
        ...eligible,
        lastResult: { status: 'succeeded', version: '1.2.0', log: null },
      });
      await poll();
      await poll();

      expect(reload).not.toHaveBeenCalled();
      expect(overlay()).not.toBeNull();
    });

    it('after 10 minutes says it is taking longer, names the log and offers a reload', async () => {
      await start();
      await found('dialog', 'Updating');
      answer = () => new Response('', { status: 502 });

      await act(() => vi.advanceTimersByTimeAsync(UPDATE_RESTART_TIMEOUT_MS));

      const shown = screen.getByRole('dialog', { name: 'Updating' });
      expect(shown.textContent).toContain('taking longer than expected');
      expect(shown.querySelector('code')?.textContent).toBe(log);
      fireEvent.click(within(shown).getByRole('button', { name: 'Reload' }));
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('shows the reason when the server refuses, and asks for the status again', async () => {
      const fetchMock = await start(() =>
        Response.json({ reason: 'agents are running' }, { status: 409 }),
      );

      expect((await found('alert')).textContent).toContain('agents are running');
      expect(overlay()).toBeNull();
      await flush();
      expect(updateAsked(fetchMock)).toBe(2);
    });

    it('says why when the update could not start', async () => {
      await start(() =>
        Response.json({ error: 'Could not fetch the release tags' }, { status: 502 }),
      );

      expect((await found('alert')).textContent).toContain(
        'Could not update: Could not fetch the release tags',
      );
      expect(overlay()).toBeNull();
    });

    it('disables the button while its request is in flight', async () => {
      let answerApply = (_r: Response) => {};
      await start(() => new Promise<Response>((r) => (answerApply = r)));

      expect(updateButton()).toHaveProperty('disabled', true);
      answerApply(accepted());
      expect(await found('dialog', 'Updating')).toBeTruthy();
    });
  });
});
