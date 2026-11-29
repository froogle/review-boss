import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ExplainPanel } from './ExplainPanel';

// The "?" explanation popover's content (#25): it asks the server, shows progress, then the
// Markdown answer; dismissing it aborts the request (the server then cancels the agent).

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// A streamed NDJSON response the test feeds line by line.
function streamed() {
  let push!: (line: object) => void;
  let end!: () => void;
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      push = (line) => c.enqueue(enc.encode(`${JSON.stringify(line)}\n`));
      end = () => c.close();
    },
  });
  return {
    response: new Response(body, { status: 200 }),
    push: (l: object) => push(l),
    end: () => end(),
  };
}

const range = { line: 49, endLine: 51 };

describe('ExplainPanel', () => {
  it('asks for the selected lines, shows progress with elapsed time, then the Markdown answer', async () => {
    const s = streamed();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => s.response);
    vi.stubGlobal('fetch', fetchMock);
    render(<ExplainPanel sessionId={3} path="src/long.ts" range={range} onClose={() => {}} />);

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/3/explain',
      expect.objectContaining({ method: 'POST' }),
    );
    const body = fetchMock.mock.calls[0]?.[1]?.body;
    if (typeof body !== 'string') throw new TypeError('the explain request has no JSON body');
    expect(JSON.parse(body)).toEqual({ path: 'src/long.ts', line: 49, endLine: 51 });

    expect(screen.getByRole('status').textContent).toMatch(/Sending/);
    s.push({ step: 'waiting' });
    expect(await screen.findByText(/Starting the agent/)).toBeTruthy();
    s.push({ step: 'queued' });
    expect(
      await screen.findByText(/Waiting for a free agent slot \(5 agents are running\)/),
    ).toBeTruthy();
    s.push({ step: 'working' });
    expect(await screen.findByText(/Claude is reading the code/)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/0:0\d/);

    s.push({ explanation: 'It **retries** `fetch`.', cached: false });
    s.end();
    expect(await screen.findByText('retries')).toHaveProperty('tagName', 'STRONG');
    expect(screen.queryByRole('status')).toBeNull();
    const dialog = screen.getByRole('dialog', { name: 'Explanation of src/long.ts:49-51' });
    // The header leads with the file name and lines; the full path sits muted below it.
    expect(within(dialog).getByText('long.ts:49-51').tagName).toBe('CODE');
    expect(within(dialog).getByTitle('src/long.ts').textContent).toBe('src/long.ts');
  });

  it('shows the error with a Retry that asks again', async () => {
    const first = streamed();
    const second = streamed();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(first.response)
      .mockResolvedValueOnce(second.response);
    vi.stubGlobal('fetch', fetchMock);
    render(
      <ExplainPanel sessionId={3} path="a.ts" range={{ line: 1, endLine: 1 }} onClose={() => {}} />,
    );
    first.push({ error: 'Timed out' });
    first.end();
    expect((await screen.findByRole('alert')).textContent).toMatch(
      'Could not explain a.ts:1: Timed out',
    );

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    second.push({ explanation: 'Fine.', cached: true });
    second.end();
    expect(await screen.findByText('Fine.')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports an HTTP error from the server', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'Lines are outside the file' }, { status: 400 })),
    );
    render(
      <ExplainPanel sessionId={3} path="a.ts" range={{ line: 1, endLine: 2 }} onClose={() => {}} />,
    );
    expect((await screen.findByRole('alert')).textContent).toMatch('Lines are outside the file');
  });

  it('closes on Esc or the close button, and aborts a running request', async () => {
    const s = streamed();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_url: string, init: RequestInit) => (
          (signal = init.signal ?? undefined),
          s.response
        ),
      ),
    );
    const onClose = vi.fn();
    const { unmount } = render(
      <ExplainPanel sessionId={3} path="a.ts" range={{ line: 1, endLine: 1 }} onClose={onClose} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Close explanation' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    screen.getByRole('dialog').focus();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);

    expect(signal?.aborted).toBe(false);
    unmount(); // the parent removes the panel on close
    expect(signal?.aborted).toBe(true);
  });
});
