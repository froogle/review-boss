import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChatTurn } from './api';
import { NodeChat } from './NodeChat';

// The code pane's Chat tab (#42): the node's stored thread, then one question at a time with
// progress, Stop, the Markdown answer, or an error with Retry.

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

const turn = (role: ChatTurn['role'], text: string): ChatTurn => ({
  role,
  text,
  headSha: 'h1',
  createdAt: '2026-11-30T10:00:00.000Z',
});

// GET of the thread answers `turns`; each POST takes the next of `answers`.
function stubServer(turns: ChatTurn[], ...answers: Response[]) {
  const posts: { body: unknown; signal: AbortSignal | null | undefined }[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      expect(url).toBe('/api/sessions/3/diagram/chat');
      posts.push({
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
        signal: init.signal,
      });
      const next = answers.shift();
      if (!next) throw new Error('no answer left');
      return next;
    }
    expect(url).toBe('/api/sessions/3/diagram/chat/api');
    return Response.json({ turns });
  });
  vi.stubGlobal('fetch', fetchMock);
  return posts;
}

const show = () => render(<NodeChat sessionId={3} nodeId="api" label="API routes" />);
const input = () =>
  screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Ask about API routes' });
const ask = async (text: string) => {
  await userEvent.type(input(), text);
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
};

describe('NodeChat', () => {
  it("shows the node's stored thread, answers as Markdown", async () => {
    stubServer([turn('user', 'What is it?'), turn('assistant', 'It **routes**.')]);
    show();
    expect(await screen.findByText('What is it?')).toBeTruthy();
    expect(screen.getByText('routes').tagName).toBe('STRONG');
  });

  it('sends a question and shows progress with elapsed time, then the Markdown answer', async () => {
    const s = streamed();
    const posts = stubServer([], s.response);
    show();
    await ask('What could break?');
    expect(posts.map((p) => p.body)).toEqual([{ nodeId: 'api', message: 'What could break?' }]);
    expect(screen.getByText('What could break?')).toBeTruthy();
    expect(input().value).toBe('');
    expect(screen.getByRole('status').textContent).toMatch(/Sending/);
    s.push({ step: 'waiting' });
    expect(await screen.findByText(/Starting the agent/)).toBeTruthy();
    s.push({ step: 'working' });
    expect(await screen.findByText(/Claude is reading the code/)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/0:0\d/);
    expect(screen.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', true);

    s.push({ answer: 'The `id` is **unchecked**.' });
    s.end();
    expect(await screen.findByText('unchecked')).toHaveProperty('tagName', 'STRONG');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('disables the input and Send while a question runs, and enables the input again after the answer', async () => {
    const s = streamed();
    stubServer([], s.response);
    show();
    await ask('Busy?');
    expect(input()).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', true);
    s.push({ answer: 'Done.' });
    s.end();
    expect(await screen.findByText('Done.')).toBeTruthy();
    expect(input()).toHaveProperty('disabled', false);
  });

  it('stops a running question: aborts the request and puts the text back', async () => {
    const s = streamed();
    const posts = stubServer([], s.response);
    show();
    await ask('Too slow?');
    expect(posts[0]?.signal?.aborted).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(posts[0]?.signal?.aborted).toBe(true);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(input().value).toBe('Too slow?');
    expect(input()).toHaveProperty('disabled', false);
  });

  it('shows an error with a Retry that sends the same question again', async () => {
    const first = streamed();
    const second = streamed();
    const posts = stubServer([], first.response, second.response);
    show();
    await ask('Why?');
    first.push({ error: 'Timed out' });
    first.end();
    expect((await screen.findByRole('alert')).textContent).toMatch('Timed out');
    expect(input()).toHaveProperty('disabled', false);

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    second.push({ answer: 'Because.' });
    second.end();
    expect(await screen.findByText('Because.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(posts.map((p) => p.body)).toEqual([
      { nodeId: 'api', message: 'Why?' },
      { nodeId: 'api', message: 'Why?' },
    ]);
    expect(screen.getAllByText('Why?')).toHaveLength(1);
  });

  it('aborts a running question when it goes away', async () => {
    const s = streamed();
    const posts = stubServer([], s.response);
    const { unmount } = show();
    await ask('Still there?');
    unmount();
    expect(posts[0]?.signal?.aborted).toBe(true);
  });
});
