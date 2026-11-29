import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionView } from './SessionView';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const session = {
  id: 1,
  repo: '/dev/other',
  prNumber: 7,
  title: 'Add feature',
  baseSha: 'b'.repeat(40),
  headSha: 'h'.repeat(40),
  worktreePath: '/home/.review-boss/worktrees/other-7',
  status: 'open' as const,
  createdAt: '2026-11-28T12:00:00.000Z',
  closedAt: null,
  steps: [],
  error: null,
  worktreeOk: true,
  kind: 'pr' as const,
  rebase: null,
  baseRef: null,
  prUrl: null,
};

function stubSize(size: object) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/sessions/1/size') return Response.json(size);
      if (url === '/api/sessions/1/files') return Response.json([]);
      return new Response('not found', { status: 404 });
    }),
  );
}

describe('large PR badge', () => {
  it('shows when the PR is over the threshold', async () => {
    stubSize({ changedLines: 5200, threshold: 3000, large: true, excluded: ['package-lock.json'] });
    render(<SessionView session={session} onClosed={() => {}} />);

    const badge = await screen.findByText(/large PR — review quality may degrade/i);
    expect(badge.getAttribute('title')).toMatch(/5200 changed lines.*3000/);
  });

  it('is absent for a normal-sized PR', async () => {
    stubSize({ changedLines: 40, threshold: 3000, large: false, excluded: [] });
    render(<SessionView session={session} onClosed={() => {}} />);

    await screen.findByRole('list', { name: 'Changed files' });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/large PR/i)).toBeNull();
  });
});
