import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';
import { SessionView } from './SessionView';

// #43: a small centred "© 2026, Peter Wright · GitHub" credit at the bottom of the session's left rail and of the home screen.
vi.mock('./DiffEditor', () => ({
  DiffEditor: () => <div />,
  CodeEditor: () => <div />,
}));

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', async (url: string) => {
    if (['/api/repos', '/api/sessions', '/api/sessions/1/files'].includes(url))
      return Response.json([]);
    return new Response('not found', { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const session = {
  id: 1,
  repo: '/dev/demo',
  prNumber: 7,
  title: 'Add feature',
  baseSha: 'b'.repeat(40),
  headSha: 'h'.repeat(40),
  worktreePath: '/home/.review-boss/worktrees/demo-7',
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

describe('credit (#43)', () => {
  it('shows at the end of the session rail', () => {
    render(<SessionView session={session} onClosed={() => {}} />);
    const rail = screen.getByRole('navigation', { name: 'Session' });
    expect(within(rail).getByText(/© 2026, Peter Wright/)).toBe(rail.lastElementChild);
    const credit = rail.lastElementChild;
    if (!(credit instanceof HTMLElement)) throw new TypeError('the rail ends without an element');
    const link = within(credit).getByRole('link', { name: 'GitHub' });
    expect(link.getAttribute('href')).toBe('https://github.com/froogle/review-boss');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('shows on the home screen', async () => {
    render(<App />);
    expect(await screen.findByText(/© 2026, Peter Wright/)).toBeTruthy();
  });
});
