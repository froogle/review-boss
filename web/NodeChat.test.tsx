import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChatTurn } from './api';
import { useChatTurns } from './chatTurns';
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

const turn = (role: ChatTurn['role'], text: string, headSha = 'h1'): ChatTurn => ({
  role,
  text,
  headSha,
  createdAt: '2026-11-30T10:00:00.000Z',
});

// GET of the thread answers `turns` and the session's head (`h1` unless given), once `loaded`
// (at once unless given); each POST takes the next of `answers`; DELETE (Clear) answers `cleared`
// (204 unless given).
function stubServer(
  turns:
    | ChatTurn[]
    | { turns: ChatTurn[]; headSha?: string; cleared?: Response; loaded?: Promise<void> },
  ...answers: Response[]
) {
  const {
    headSha = 'h1',
    cleared = new Response(null, { status: 204 }),
    loaded = Promise.resolve(),
    ...thread
  } = Array.isArray(turns) ? { turns } : turns;
  const posts: { body: unknown; signal: AbortSignal | null | undefined }[] = [];
  const deletes: string[] = [];
  const gets: string[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      deletes.push(url);
      return cleared;
    }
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
    gets.push(url);
    await loaded;
    return Response.json({ turns: thread.turns, headSha });
  });
  vi.stubGlobal('fetch', fetchMock);
  return Object.assign(posts, { deletes, gets });
}

const dividers = () =>
  screen.queryAllByRole('separator', { name: 'New commits since this message' });
// The thread's items in order: each turn's text, and 'DIVIDER' for a divider.
const items = () =>
  [...screen.getByRole('list', { name: 'Chat about API routes' }).children].map((li) =>
    li.getAttribute('role') === 'separator' ? 'DIVIDER' : li.textContent,
  );

// The Chat tab of node `nodeId`, shown or not, in session 3, whose chats the harness owns.
function Session({ nodeId = 'api', shown = true }: { nodeId?: string; shown?: boolean }) {
  const chat = useChatTurns(3, () => {});
  return shown ? <NodeChat nodeId={nodeId} label="API routes" chat={chat} /> : null;
}
const show = () => render(<Session />);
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

  it('keeps a running question when the tab goes away, and aborts it when the session goes', async () => {
    const s = streamed();
    const posts = stubServer([], s.response);
    const { rerender, unmount } = show();
    await ask('Still there?');
    rerender(<Session shown={false} />);
    expect(posts[0]?.signal?.aborted).toBe(false);
    unmount();
    expect(posts[0]?.signal?.aborted).toBe(true);
  });

  it('clears the thread: deletes it on the server and empties it', async () => {
    const server = stubServer([turn('user', 'Old?'), turn('assistant', 'Old answer.')]);
    show();
    expect(await screen.findByText('Old?')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(server.deletes).toEqual(['/api/sessions/3/diagram/chat/api']);
    await waitFor(() => expect(screen.queryByText('Old?')).toBeNull());
    expect(screen.queryByText('Old answer.')).toBeNull();
  });

  it('clears a node whose id needs encoding in the URL', async () => {
    const deletes: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
          deletes.push(url);
          return new Response(null, { status: 204 });
        }
        return Response.json({
          turns: [turn('user', 'Odd?'), turn('assistant', 'Odd.')],
          headSha: 'h1',
        });
      }),
    );
    render(<Session nodeId="a/b#c?d%e" />);
    expect(await screen.findByText('Odd?')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(deletes).toEqual(['/api/sessions/3/diagram/chat/a%2Fb%23c%3Fd%25e']);
    await waitFor(() => expect(screen.queryByText('Odd?')).toBeNull());
  });

  it('starts over on Clear: a failed question and its Retry go too', async () => {
    const s = streamed();
    stubServer([turn('user', 'Old?'), turn('assistant', 'Old answer.')], s.response);
    show();
    expect(await screen.findByText('Old?')).toBeTruthy();
    await ask('Failing?');
    s.push({ error: 'Timed out' });
    s.end();
    expect((await screen.findByRole('alert')).textContent).toMatch('Timed out');
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(screen.queryByText('Old?')).toBeNull());
    expect(items()).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the thread and says so when Clear fails', async () => {
    stubServer({
      turns: [turn('user', 'Old?'), turn('assistant', 'Old answer.')],
      cleared: Response.json(
        { error: 'A question about this node is still running' },
        { status: 409 },
      ),
    });
    show();
    expect(await screen.findByText('Old?')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Could not clear.*still running/,
    );
    expect(screen.getByText('Old?')).toBeTruthy();
  });

  it('disables Clear while a question runs', async () => {
    const s = streamed();
    stubServer([], s.response);
    show();
    await ask('Busy?');
    expect(screen.getByRole('button', { name: 'Clear' })).toHaveProperty('disabled', true);
    s.push({ answer: 'Done.' });
    s.end();
    expect(await screen.findByText('Done.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear' })).toHaveProperty('disabled', false);
  });

  it('shows a divider before each turn that ran against another head than the turn before it', async () => {
    stubServer({
      turns: [
        turn('user', 'One?', 'h1'),
        turn('assistant', 'First.', 'h1'),
        turn('user', 'Two?', 'h1'),
        turn('assistant', 'Second.', 'h1'),
        turn('user', 'Three?', 'h2'),
        turn('assistant', 'Third.', 'h2'),
      ],
      headSha: 'h2',
    });
    show();
    expect(await screen.findByText('Three?')).toBeTruthy();
    expect(dividers()).toHaveLength(1);
    expect(items()).toEqual(['One?', 'First.', 'Two?', 'Second.', 'DIVIDER', 'Three?', 'Third.']);
  });

  it("shows no divider before a new question on the head of the thread's last turn", async () => {
    const s = streamed();
    stubServer(
      { turns: [turn('user', 'Before?', 'h1'), turn('assistant', 'Old.', 'h1')], headSha: 'h1' },
      s.response,
    );
    show();
    expect(await screen.findByText('Before?')).toBeTruthy();
    await ask('Again?');
    s.push({ answer: 'Same.' });
    s.end();
    expect(await screen.findByText('Same.')).toBeTruthy();
    expect(items()).toEqual(['Before?', 'Old.', 'Again?', 'Same.']);
  });

  it("shows a divider before a new question when the head moved since the thread's last turn", async () => {
    const s = streamed();
    stubServer(
      { turns: [turn('user', 'Before?', 'h1'), turn('assistant', 'Old.', 'h1')], headSha: 'h2' },
      s.response,
    );
    show();
    expect(await screen.findByText('Before?')).toBeTruthy();
    expect(dividers()).toHaveLength(0);
    await ask('After?');
    expect(items()).toEqual(['Before?', 'Old.', 'DIVIDER', 'After?']);
    s.push({ answer: 'New.' });
    s.end();
    expect(await screen.findByText('New.')).toBeTruthy();
    expect(items()).toEqual(['Before?', 'Old.', 'DIVIDER', 'After?', 'New.']);
  });
  it("waits for the stored thread before it sends, so a new question gets the thread's head", async () => {
    let release!: () => void;
    const loaded = new Promise<void>((r) => (release = r));
    const s = streamed();
    stubServer(
      { turns: [turn('user', 'Before?', 'h1'), turn('assistant', 'Old.', 'h1')], loaded },
      s.response,
    );
    show();
    await userEvent.type(input(), 'Early?');
    expect(screen.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', true);
    await act(async () => release());
    expect(await screen.findByText('Before?')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(items()).toEqual(['Before?', 'Old.', 'Early?']);
  });

  it('keeps the thread as it was when the tab comes back while a question runs', async () => {
    const s = streamed();
    const server = stubServer(
      { turns: [turn('user', 'Before?', 'h1'), turn('assistant', 'Old.', 'h1')] },
      s.response,
    );
    const { rerender } = show();
    expect(await screen.findByText('Before?')).toBeTruthy();
    await ask('Again?');
    rerender(<Session shown={false} />);
    rerender(<Session />);
    expect(items()).toEqual(['Before?', 'Old.', 'Again?']);
    s.push({ answer: 'Same.' });
    s.end();
    expect(await screen.findByText('Same.')).toBeTruthy();
    expect(items()).toEqual(['Before?', 'Old.', 'Again?', 'Same.']);
    expect(server.gets).toHaveLength(1);
  });
});
