import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RegenerateMapButton } from './RegenerateMapButton';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('RegenerateMapButton', () => {
  it('asks the server for a fresh base map and disables itself with a spinner meanwhile', async () => {
    let answer!: (r: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((r) => (answer = r)));
    vi.stubGlobal('fetch', fetchMock);
    render(<RegenerateMapButton sessionId={1} />);

    const button = screen.getByRole<HTMLButtonElement>('button', { name: /Regenerate map/ });
    fireEvent.click(button);
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/1/agents/cartographer/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ regenerateBaseMap: true }),
    });
    expect(button.disabled).toBe(true);
    expect(button.querySelector('.spinner')).toBeTruthy();

    answer(Response.json({ id: 5 }));
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says why it could not start', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ error: 'Cartographer is already running' }, { status: 409 }),
      ),
    );
    render(<RegenerateMapButton sessionId={1} />);
    fireEvent.click(screen.getByRole('button', { name: /Regenerate map/ }));
    expect((await screen.findByRole('alert')).textContent).toMatch(
      'Could not regenerate the map: Cartographer is already running',
    );
  });

  it('is disabled while the Cartographer is running', () => {
    render(<RegenerateMapButton sessionId={1} disabled />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Regenerate map/ }).disabled).toBe(
      true,
    );
  });
});
