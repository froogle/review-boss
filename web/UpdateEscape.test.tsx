import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

import type { UpdateStatus } from './api';
import { modalIsOpen } from './sessionPanels';
import { UpdateBanner } from './UpdateBanner';

// GH11 C15 defect (coordinator #327): real Chrome closes a modal <dialog> on a second Escape even
// when its cancel event is prevented. The browser closes it without a cancellable cancel event,
// which is what dialog.close() does here. Expected: the Updating overlay stays open and modal
// until the page reloads, however the browser closes it.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const status: UpdateStatus = {
  current: '1.2.0',
  latest: { version: '1.3.0', url: 'https://github.com/froogle/review-boss/releases/tag/v1.3.0' },
  available: true,
  canApply: true,
  reason: null,
  agentsRunning: false,
  lastResult: null,
};

it('keeps the Updating overlay open and modal when the browser closes it', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url === '/api/update/apply'
        ? Response.json({ version: '1.3.0', log: '/h/update.log' }, { status: 202 })
        : Response.json(status),
    ),
  );
  render(<UpdateBanner reload={vi.fn()} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Update & restart' }));
  const dialog = await screen.findByRole('dialog', { name: 'Updating' });
  expect(modalIsOpen()).toBe(true);

  if (!(dialog instanceof HTMLDialogElement)) throw new TypeError('the overlay is not a <dialog>');
  await act(async () => {
    dialog.close(); // what Chrome's second Escape amounts to
    await Promise.resolve();
  });

  expect(screen.getByRole('dialog', { name: 'Updating' }).hasAttribute('open')).toBe(true);
  expect(modalIsOpen()).toBe(true);
});
