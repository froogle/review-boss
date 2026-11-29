import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionView } from './SessionView';

// #38: both side panels (the rail and the drafts panel) open/close from the header, from `[` / `]`
// and from an edge tab, and resize by dragging (or arrow keys on) their inner edge.
vi.mock('./DiffEditor', () => ({
  DiffEditor: (p: { path: string }) => <div data-testid="editor" data-path={p.path} />,
  CodeEditor: (p: { path: string }) => <div data-testid="editor" data-path={p.path} />,
}));

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/sessions/1/files') return Response.json(files);
    if (url.startsWith('/api/sessions/1/diff'))
      return Response.json({
        path: 'src/app.ts',
        oldPath: null,
        base: 'a\n',
        head: 'b\n',
        binary: false,
      });
    return new Response('not found', { status: 404 });
  });
});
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
const files = [
  {
    path: 'src/app.ts',
    oldPath: null,
    status: 'modified',
    additions: 1,
    deletions: 1,
    binary: false,
    hunks: [],
  },
];

const rail = () => screen.queryByRole('navigation', { name: 'Session' });
const drafts = () => screen.queryByRole('complementary', { name: 'Drafts' });
const railToggle = () => screen.getByRole('button', { name: 'Agents and files' });
const draftsToggle = () => screen.getByRole('button', { name: /^Drafts/ });
const shell = () => {
  const el = document.querySelector<HTMLElement>('.session');
  if (!el) throw new Error('no .session shell');
  return el;
};
const show = () => render(<SessionView session={session} onClosed={() => {}} />);

describe('side panels (#38)', () => {
  it('the header toggles the rail; the state is remembered', async () => {
    show();
    expect(rail()).toBeTruthy();
    expect(railToggle().getAttribute('aria-pressed')).toBe('true');
    expect(railToggle().title).toContain('[');

    await userEvent.click(railToggle());
    expect(rail()).toBeNull();
    expect(railToggle().getAttribute('aria-pressed')).toBe('false');

    cleanup();
    show();
    expect(rail()).toBeNull();
  });

  it('the Drafts toggle hides the drafts panel; the state is remembered', async () => {
    show();
    expect(draftsToggle().title).toContain(']');
    await userEvent.click(draftsToggle());
    expect(drafts()).toBeNull();

    cleanup();
    show();
    expect(drafts()).toBeNull();
    expect(draftsToggle().getAttribute('aria-pressed')).toBe('false');
  });

  it('[ and ] toggle the rail and the drafts panel, but not while typing', async () => {
    show();
    await userEvent.keyboard('[[');
    expect(rail()).toBeNull();
    await userEvent.keyboard(']');
    expect(drafts()).toBeNull();
    await userEvent.keyboard('[[]');
    expect(rail()).toBeTruthy();
    expect(drafts()).toBeTruthy();

    const box = document.createElement('textarea');
    document.body.append(box);
    box.focus();
    await userEvent.keyboard('[[]');
    expect(rail()).toBeTruthy();
    expect(drafts()).toBeTruthy();
    box.remove();
  });

  it('a collapsed panel leaves a slim edge tab that opens it again', async () => {
    show();
    expect(screen.queryByRole('button', { name: 'Show agents and files' })).toBeNull();
    await userEvent.click(railToggle());
    await userEvent.click(draftsToggle());

    await userEvent.click(screen.getByRole('button', { name: 'Show agents and files' }));
    expect(rail()).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Show drafts' }));
    expect(drafts()).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show drafts' })).toBeNull();
  });

  it('the code view hides both panels on entry; the toggles work there and the panels come back as they were', async () => {
    show();
    await userEvent.click(railToggle()); // rail closed before the code view, drafts open
    await userEvent.click(await screen.findByRole('button', { name: 'Code view' }));
    expect(rail()).toBeNull();
    expect(drafts()).toBeNull();
    expect(railToggle().getAttribute('aria-pressed')).toBe('false');

    await userEvent.click(railToggle());
    expect(rail()).toBeTruthy();
    await userEvent.keyboard(']');
    expect(drafts()).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Code view' }));
    expect(rail()).toBeNull();
    expect(drafts()).toBeTruthy();
    expect(localStorage.getItem('review-boss.railOpen')).toBe('false');
  });

  it('the rail resizes from its right edge with the keyboard, within its limits, and remembers the width', async () => {
    show();
    const handle = screen.getByRole('separator', { name: 'Resize agents and files' });
    handle.focus();
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    const wide = Number(handle.getAttribute('aria-valuenow'));
    await userEvent.keyboard('{ArrowLeft}');
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(wide - 32);
    expect(shell().style.getPropertyValue('--rail-w')).toBe(`${wide - 32}px`);
    expect(localStorage.getItem('review-boss.railWidth')).toBe(String(wide - 32));

    await userEvent.keyboard('{ArrowRight>30/}');
    expect(handle.getAttribute('aria-valuenow')).toBe(handle.getAttribute('aria-valuemax'));
    await userEvent.keyboard('{ArrowLeft>30/}');
    expect(handle.getAttribute('aria-valuenow')).toBe(handle.getAttribute('aria-valuemin'));

    cleanup();
    show();
    expect(shell().style.getPropertyValue('--rail-w')).toBe(
      `${handle.getAttribute('aria-valuemin')}px`,
    );
  });

  it('the drafts panel resizes from its left edge and remembers the width; no handle while it is closed', async () => {
    show();
    const handle = screen.getByRole('separator', { name: 'Resize drafts' });
    handle.focus();
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    const wide = Number(handle.getAttribute('aria-valuenow'));
    await userEvent.keyboard('{ArrowRight}');
    expect(shell().style.getPropertyValue('--drafts-w')).toBe(`${wide - 32}px`);
    expect(localStorage.getItem('review-boss.draftsWidth')).toBe(String(wide - 32));

    await userEvent.click(draftsToggle());
    expect(screen.queryByRole('separator', { name: 'Resize drafts' })).toBeNull();
  });

  it('dragging the rail edge sets the width from the pointer and remembers where the drag ended', async () => {
    show();
    const handle = screen.getByRole('separator', { name: 'Resize agents and files' });
    handle.setPointerCapture = () => {};
    const panel = rail();
    if (!panel) throw new Error('the rail is not shown');
    panel.getBoundingClientRect = () => new DOMRect(0, 0, 272, 0); // left 0, right 272, width 272
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 300 });
    fireEvent.pointerMove(handle, { clientX: 340 });
    fireEvent.pointerUp(handle);
    expect(shell().style.getPropertyValue('--rail-w')).toBe('340px');
    expect(localStorage.getItem('review-boss.railWidth')).toBe('340');
  });
});
