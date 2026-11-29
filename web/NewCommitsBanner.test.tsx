import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NewCommitsBanner } from './NewCommitsBanner';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubRemoteHead(body: { headSha: string; changed: boolean }) {
  const fetchMock = vi.fn(async (url: string) =>
    url === '/api/sessions/1/remote-head'
      ? Response.json(body)
      : new Response('not found', { status: 404 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function returnToTab(event: 'focus' | 'visibilitychange') {
  await act(async () => {
    if (event === 'focus') window.dispatchEvent(new Event('focus'));
    else document.dispatchEvent(new Event('visibilitychange'));
  });
}

describe('NewCommitsBanner', () => {
  it('shows the banner after returning to the tab when the PR head has moved', async () => {
    const fetchMock = stubRemoteHead({ headSha: 'f'.repeat(40), changed: true });
    render(<NewCommitsBanner sessionId={1} />);
    expect(fetchMock).not.toHaveBeenCalled();

    await returnToTab('visibilitychange');

    const banner = await screen.findByRole('status');
    expect(banner.textContent).toContain('PR has new commits');
    expect(banner.textContent).toContain('fffffff');
  });

  it('checks on window focus too, and shows nothing when the head is unchanged', async () => {
    const fetchMock = stubRemoteHead({ headSha: 'h'.repeat(40), changed: false });
    render(<NewCommitsBanner sessionId={1} />);

    await returnToTab('focus');

    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/1/remote-head', undefined);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
