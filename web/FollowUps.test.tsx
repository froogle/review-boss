import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type Draft,
  parseApiJson,
  type ReviewThread,
  type ReviewThreadList,
  type Session,
  type ThreadReplyResult,
} from './api';
import { SessionView } from './SessionView';

// The Follow-ups tab (#80): the threads to answer, read-only, each with its follow-up draft.

vi.mock('./DiffEditor', () => ({ DiffEditor: () => <div data-testid="diff-editor" /> }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const prSession: Session = {
  id: 1,
  repo: '/dev/widgets',
  prNumber: 7,
  title: 'Add feature',
  baseSha: 'b'.repeat(40),
  headSha: 'h'.repeat(40),
  worktreePath: '/home/.review-boss/worktrees/widgets-7',
  status: 'open',
  createdAt: '2026-11-28T12:00:00.000Z',
  closedAt: null,
  steps: [],
  error: null,
  worktreeOk: true,
  kind: 'pr',
  rebase: null,
  baseRef: null,
  prUrl: null,
};

const comment = (id: string, author: string, body: string) => ({
  id,
  author,
  body,
  createdAt: '2026-11-27T10:00:00Z',
  url: `https://github.com/acme/widgets/pull/7#discussion_r${id}`,
});

const thread = (
  nodeId: string,
  rootId: string,
  over: Partial<ReviewThread> = {},
): ReviewThread => ({
  id: rootId,
  nodeId,
  resolved: false,
  fileLevel: false,
  path: 'src/app.ts',
  line: 2,
  startLine: null,
  side: 'RIGHT',
  outdated: false,
  comments: [comment(rootId, 'me', `Rename x (${nodeId})`), comment(`${rootId}1`, 'bob', 'No')],
  ...over,
});

const draft = (over: Partial<Draft>): Draft => ({
  id: 1,
  sessionId: 1,
  origin: 'user',
  agentRunId: null,
  findingId: null,
  severity: null,
  agentKey: null,
  agentName: null,
  state: 'accepted',
  file: 'src/app.ts',
  line: 1,
  endLine: 1,
  body: 'note',
  suggestedFix: null,
  anchoredSha: 'h'.repeat(40),
  onDiff: true,
  stale: false,
  githubCommentId: null,
  duplicateOfDraftId: null,
  duplicateOfThreadId: null,
  followUp: null,
  duplicateOf: null,
  thread: null,
  ...over,
});

// A suggested follow-up answering the bob reply in `t`.
const followUp = (id: number, t: ReviewThread, body: string): Draft =>
  draft({
    id,
    origin: 'agent',
    agentKey: 'follow-up',
    agentName: 'Follow-up',
    state: 'suggested',
    onDiff: false,
    body,
    followUp: { threadNodeId: t.nodeId ?? '', commentId: `${t.id}1` },
    thread: {
      missing: false,
      url: t.comments[0]?.url ?? '',
      path: t.path,
      line: t.line,
      startLine: t.startLine,
      fileLevel: t.fileLevel,
      resolved: t.resolved,
      outdated: t.outdated,
      comments: t.comments,
      answering: `${t.id}1`,
    },
  });

// A fake server: the drafts (PATCH applies), the review-threads list as given, and the answers to
// a reply (#81) and a resolve (#82).
function stubApi(
  drafts: Draft[],
  list: ReviewThreadList | null,
  reply: () => Response = () => new Response('not found', { status: 404 }),
  resolve: () => Response = () => new Response('not found', { status: 404 }),
) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions/1/files') return Response.json([]);
    if (/^\/api\/sessions\/1\/threads\/[^/]+\/reply$/.test(url)) return reply();
    if (/^\/api\/sessions\/1\/threads\/[^/]+\/resolve$/.test(url)) return resolve();
    if (url === '/api/sessions/1/review-threads' && list) return Response.json(list);
    const method = init?.method ?? 'GET';
    if (url === '/api/sessions/1/drafts' && method === 'GET') return Response.json(drafts);
    const m = /^\/api\/sessions\/1\/drafts\/(\d+)$/.exec(url);
    const d = m && drafts.find((x) => x.id === Number(m[1]));
    if (d && method === 'PATCH' && typeof init?.body === 'string') {
      Object.assign(d, parseApiJson<Partial<Draft>>(init.body));
      return Response.json(d);
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const listOf = (toAnswer: ReviewThread[], error: string | null = null): ReviewThreadList => ({
  threads: toAnswer,
  toAnswer,
  error,
});

const panel = () => screen.getByRole('complementary', { name: 'Drafts' });

describe('Follow-ups tab (#80)', () => {
  const a = thread('PRRT_a', '10');
  const b = thread('PRRT_b', '20', { outdated: true });

  it('shows Drafts and Follow-ups tabs with counts, Drafts first and selected', async () => {
    stubApi([draft({ id: 4, body: 'mine' }), followUp(7, a, 'Fair point')], listOf([a, b]));
    render(<SessionView session={prSession} onClosed={() => {}} />);

    const tabs = within(await screen.findByRole('tablist')).getAllByRole('tab');
    expect(tabs.map((t) => [t.textContent, t.getAttribute('aria-selected')])).toEqual([
      ['Drafts (1)', 'true'],
      ['Follow-ups (2)', 'false'],
    ]);
    const shown = screen.getByRole('tabpanel');
    expect(within(shown).getByRole('list', { name: 'Draft queue' }).textContent).toContain('mine');
  });

  it('lists each thread to answer with its comments, outdated marker, GitHub link and follow-up draft', async () => {
    const fetchMock = stubApi([followUp(7, a, 'Fair point')], listOf([a, b]));
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Follow-ups (2)' }));

    expect(screen.getByRole('tab', { name: 'Follow-ups (2)' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    const items = within(screen.getByRole('list', { name: 'Threads to answer' })).getAllByRole(
      'listitem',
      { name: /^Thread / },
    );
    expect(items).toHaveLength(2);
    const [first, second] = items;
    if (!first || !second) throw new Error('expected two threads');
    expect(first.textContent).toContain('Rename x (PRRT_a)');
    expect(first.textContent).toContain('No');
    expect(within(first).queryByText('outdated')).toBeNull();
    expect(within(second).getByText('outdated')).toBeTruthy();
    const link = within(first).getByRole('link', { name: 'View thread on GitHub' });
    expect(link.getAttribute('href')).toBe(a.comments[0]?.url);
    expect(link.getAttribute('rel')).toContain('noopener');
    // The follow-up draft sits under its thread, with the existing controls.
    expect(first.textContent).toContain('Fair point');
    await userEvent.click(within(first).getByRole('button', { name: 'Accept' }));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/drafts/7',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ state: 'accepted' }) }),
    );
    expect(second.textContent).not.toContain('Fair point');
  });

  it('keeps listed follow-ups off the Drafts tab, leaves unlisted ones there, and counts both', async () => {
    const gone = thread('PRRT_gone', '30');
    stubApi(
      [
        draft({ id: 4, body: 'mine' }),
        followUp(7, a, 'Fair point'),
        followUp(8, gone, 'Old answer'),
      ],
      listOf([a]),
    );
    render(<SessionView session={prSession} onClosed={() => {}} />);

    const tabs = within(await screen.findByRole('tablist')).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Drafts (2)', 'Follow-ups (1)']);
    const drafts = screen.getByRole('tabpanel');
    const section = within(drafts).getByRole('region', { name: 'Follow-ups (1)' });
    expect(section.textContent).toContain('Old answer');
    expect(drafts.textContent).not.toContain('Fair point');
    expect(screen.getByText(/drafts will be posted/).textContent).toBe(
      '1 of 3 drafts will be posted',
    );
  });

  it('keeps the publish count and the post footer in view on either tab, outside the tabs', async () => {
    stubApi([draft({ id: 4, body: 'mine' }), followUp(7, a, 'Fair point')], listOf([a]));
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Follow-ups (1)' }));

    const count = screen.getByText(/drafts will be posted/);
    expect(count.textContent).toBe('1 of 2 drafts will be posted');
    expect(screen.getByRole('tabpanel').contains(count)).toBe(false);
    expect(within(panel()).getByRole('button', { name: /Post review/ })).toBeTruthy();

    await userEvent.click(screen.getByRole('tab', { name: 'Drafts (1)' }));
    expect(screen.getAllByText(/drafts will be posted/)).toHaveLength(1);
  });

  it('shows the error on the Follow-ups tab when the threads could not be refreshed', async () => {
    stubApi([], listOf([], 'GitHub is down'));
    render(<SessionView session={prSession} onClosed={() => {}} />);

    await userEvent.click(await screen.findByRole('tab', { name: 'Follow-ups (0)' }));
    expect(within(screen.getByRole('tabpanel')).getByRole('alert').textContent).toContain(
      'GitHub is down',
    );
  });

  it('shows no tabs without threads to answer, or when the threads could not be fetched', async () => {
    stubApi([followUp(7, a, 'Fair point')], listOf([]));
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await within(panel()).findByRole('region', { name: 'Follow-ups (1)' });
    expect(screen.queryByRole('tablist')).toBeNull();
    cleanup();

    stubApi([followUp(7, a, 'Fair point')], null);
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await within(panel()).findByRole('region', { name: 'Follow-ups (1)' });
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('shows no tabs on a local session', async () => {
    const fetchMock = stubApi([draft({ id: 4, body: 'mine' })], listOf([a]));
    render(
      <SessionView session={{ ...prSession, kind: 'local', prNumber: 0 }} onClosed={() => {}} />,
    );
    await within(panel()).findByText('mine');
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/sessions/1/review-threads')).toBe(
      false,
    );
  });
});

describe('Comment on a thread to answer (#81)', () => {
  const a = thread('PRRT_a', '10');
  // `a` after the reply: the new comment is the viewer's.
  const answered: ReviewThread = { ...a, comments: [...a.comments, comment('12', 'me', 'Done.')] };
  const replied = (warning: string | null = null): ThreadReplyResult => ({
    ...listOf([answered]),
    warning,
  });

  async function openThread(reply: () => Response) {
    const fetchMock = stubApi([], listOf([a]), reply);
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Follow-ups (1)' }));
    const item = within(screen.getByRole('list', { name: 'Threads to answer' })).getByRole(
      'listitem',
      { name: /^Thread / },
    );
    return {
      fetchMock,
      item,
      box: within(item).getByRole<HTMLTextAreaElement>('textbox', { name: 'Your reply' }),
      button: within(item).getByRole<HTMLButtonElement>('button', { name: 'Comment' }),
    };
  }

  it('starts with an empty box and Comment disabled until there is text', async () => {
    const { box, button } = await openThread(() => Response.json(replied()));
    expect(box.value).toBe('');
    expect(button.disabled).toBe(true);
    await userEvent.type(box, ' '.repeat(3));
    expect(button.disabled).toBe(true);
    await userEvent.type(box, 'Done.');
    expect(button.disabled).toBe(false);
  });

  it('posts the text as typed, then clears the box and shows the new thread list', async () => {
    const { fetchMock, box, button } = await openThread(() => Response.json(replied()));
    await userEvent.type(box, ' Done.');
    const draftLoads = () =>
      fetchMock.mock.calls.filter(([url]) => url === '/api/sessions/1/drafts').length;
    const loadsBefore = draftLoads();

    await userEvent.click(button);

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/threads/PRRT_a/reply',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ body: ' Done.' }) }),
    );
    const item = await screen.findByRole('listitem', { name: /^Thread / });
    await within(item).findByText('Done.');
    expect(
      within(item).getByRole<HTMLTextAreaElement>('textbox', { name: 'Your reply' }).value,
    ).toBe('');
    expect(within(item).queryByRole('alert')).toBeNull();
    expect(draftLoads()).toBeGreaterThan(loadsBefore);
  });

  it('shows the error on the thread and keeps the text when the reply fails', async () => {
    const { item, box, button } = await openThread(() =>
      Response.json({ error: 'GitHub did not post the reply: Not allowed' }, { status: 502 }),
    );
    await userEvent.type(box, 'Done.');

    await userEvent.click(button);

    expect((await within(item).findByRole('alert')).textContent).toContain(
      'GitHub did not post the reply: Not allowed',
    );
    expect(box.value).toBe('Done.');
    expect(button.disabled).toBe(false);
  });

  it('clears the box and shows the warning on the thread when the reply exists but is not published', async () => {
    const warning = 'Your reply went into your pending review on GitHub.';
    const { item, box, button } = await openThread(() => Response.json(replied(warning)));
    await userEvent.type(box, 'Done.');

    await userEvent.click(button);

    expect((await within(item).findByRole('alert')).textContent).toContain(warning);
    expect(box.value).toBe('');
  });
});

describe('Resolve a thread to answer (#82)', () => {
  const a = thread('PRRT_a', '10');
  const b = thread('PRRT_b', '20', { path: 'src/other.ts' });
  // `a` after the reply: the new comment is the viewer's.
  const answered: ReviewThread = { ...a, comments: [...a.comments, comment('12', 'me', 'Done.')] };
  const replied = (warning: string | null = null): ThreadReplyResult => ({
    ...listOf([answered, b]),
    warning,
  });
  const failed = (error: string) => () => Response.json({ error }, { status: 502 });

  async function openThread(
    reply: () => Response,
    resolve: () => Response,
    toAnswer: ReviewThread[] = [a, b],
  ) {
    const fetchMock = stubApi([], listOf(toAnswer), reply, resolve);
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await userEvent.click(
      await screen.findByRole('tab', { name: `Follow-ups (${toAnswer.length})` }),
    );
    const item = screen.getByRole('listitem', { name: 'Thread by me on src/app.ts:2' });
    const actions = () =>
      fetchMock.mock.calls
        .map(([url]) => url)
        .filter((url) => /threads\/PRRT_a\/(reply|resolve)$/.test(url))
        .map((url) => url.replace(/^.*\//, ''));
    const draftLoads = () =>
      fetchMock.mock.calls.filter(([url]) => url === '/api/sessions/1/drafts').length;
    return {
      fetchMock,
      item,
      actions,
      draftLoads,
      box: within(item).getByRole<HTMLTextAreaElement>('textbox', { name: 'Your reply' }),
      resolveButton: within(item).getByRole<HTMLButtonElement>('button', { name: 'Resolve' }),
    };
  }
  const gone = () =>
    expect(screen.queryByRole('listitem', { name: 'Thread by me on src/app.ts:2' })).toBeNull();

  it('only resolves when the box is empty, then shows the new list and reloads the drafts', async () => {
    const { fetchMock, actions, draftLoads, resolveButton } = await openThread(
      () => Response.json(replied()),
      () => Response.json(listOf([b])),
    );
    const loadsBefore = draftLoads();

    await userEvent.click(resolveButton);

    await vi.waitFor(gone);
    expect(actions()).toEqual(['resolve']);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/threads/PRRT_a/resolve',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(draftLoads()).toBeGreaterThan(loadsBefore);
  });

  it('only resolves when the box holds only whitespace', async () => {
    const { actions, box, resolveButton } = await openThread(
      () => Response.json(replied()),
      () => Response.json(listOf([b])),
    );
    await userEvent.type(box, '  ');

    await userEvent.click(resolveButton);

    await vi.waitFor(gone);
    expect(actions()).toEqual(['resolve']);
  });

  it('posts the text as a reply, then resolves', async () => {
    const { fetchMock, actions, box, resolveButton } = await openThread(
      () => Response.json(replied()),
      () => Response.json(listOf([b])),
    );
    await userEvent.type(box, 'Done.');

    await userEvent.click(resolveButton);

    await vi.waitFor(gone);
    expect(actions()).toEqual(['reply', 'resolve']);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/threads/PRRT_a/reply',
      expect.objectContaining({ body: JSON.stringify({ body: 'Done.' }) }),
    );
  });

  it('keeps the text and does not resolve when the reply fails', async () => {
    const { item, actions, box, resolveButton } = await openThread(
      failed('GitHub did not post the reply: Not allowed'),
      () => Response.json(listOf([b])),
    );
    await userEvent.type(box, 'Done.');

    await userEvent.click(resolveButton);

    expect((await within(item).findByRole('alert')).textContent).toContain(
      'GitHub did not post the reply: Not allowed',
    );
    expect(box.value).toBe('Done.');
    expect(actions()).toEqual(['reply']);
  });

  it('clears the box when the reply posts but the resolve fails, shows the reply, and offers Retry resolve, which only resolves', async () => {
    let resolves = 0;
    const { item, actions, box, resolveButton } = await openThread(
      () => Response.json(replied()),
      () =>
        resolves++ === 0
          ? failed('GitHub did not resolve the thread: Not allowed')()
          : Response.json(listOf([b])),
    );
    await userEvent.type(box, 'Done.');

    await userEvent.click(resolveButton);

    expect((await within(item).findByRole('alert')).textContent).toContain(
      'GitHub did not resolve the thread: Not allowed',
    );
    expect(box.value).toBe('');
    await within(item).findByText('Done.'); // the reply's list, which still lists the thread
    await userEvent.type(box, 'Unsent');

    await userEvent.click(within(item).getByRole('button', { name: 'Retry resolve' }));

    await vi.waitFor(gone);
    expect(actions()).toEqual(['reply', 'resolve', 'resolve']);
  });

  it("keeps the reply's warning in view when resolving the last thread removes the tabs", async () => {
    const warning = 'Your reply went into your pending review on GitHub.';
    const { box, resolveButton } = await openThread(
      () => Response.json({ ...listOf([answered]), warning }),
      () => Response.json(listOf([])),
      [a],
    );
    await userEvent.type(box, 'Done.');

    await userEvent.click(resolveButton);

    await vi.waitFor(() => expect(screen.queryByRole('tablist')).toBeNull());
    expect(within(panel()).getByRole('status').textContent).toContain(warning);
  });
});

describe('Drafts panel keys follow the open tab (#83)', () => {
  const a = thread('PRRT_a', '10');
  const b = thread('PRRT_b', '20');
  const c = thread('PRRT_c', '30');
  // Thread a has two follow-ups, b none (skipped), c one; 4 is a suggestion on the Drafts tab.
  const drafts = () => [
    draft({ id: 4, origin: 'agent', agentRunId: 5, state: 'suggested', body: 'Finding' }),
    followUp(7, a, 'First'),
    followUp(8, a, 'Second'),
    followUp(9, c, 'Third'),
  ];
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {}; // jsdom has none; the queue scrolls to the current draft
  });
  const patches = (f: ReturnType<typeof stubApi>) =>
    f.mock.calls.filter(([, init]) => init?.method === 'PATCH');
  // The card marked current in the open tab, and its id.
  const current = () =>
    within(screen.getByRole('tabpanel'))
      .queryAllByRole('listitem')
      .find((li) => li.getAttribute('aria-current') === 'true');
  const currentId = () => current()?.dataset['draftId'] ?? null;
  const openFollowUps = async () =>
    userEvent.click(await screen.findByRole('tab', { name: 'Follow-ups (3)' }));

  it('j / k step through the listed threads’ follow-ups in listing order, focusing each', async () => {
    stubApi(drafts(), listOf([a, b, c]));
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await openFollowUps();

    await userEvent.keyboard('j');
    expect(currentId()).toBe('7');
    expect(document.activeElement).toBe(current());
    await userEvent.keyboard('j');
    expect(currentId()).toBe('8');
    await userEvent.keyboard('j');
    expect(currentId()).toBe('9');
    await userEvent.keyboard('j'); // stays on the last
    expect(currentId()).toBe('9');
    expect(document.activeElement).toBe(current());
    await userEvent.keyboard('k');
    expect(currentId()).toBe('8');
  });

  it('a accepts and d discards the selected follow-up, moving on to the next undecided one', async () => {
    const fetchMock = stubApi(drafts(), listOf([a, b, c]));
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await openFollowUps();
    await userEvent.keyboard('j');

    await userEvent.keyboard('a');
    await vi.waitFor(() => expect(currentId()).toBe('8'));
    await userEvent.keyboard('d');
    await vi.waitFor(() => expect(currentId()).toBe('9'));

    expect(patches(fetchMock).map(([url, init]) => [url, init?.body])).toEqual([
      ['/api/sessions/1/drafts/7', JSON.stringify({ state: 'accepted' })],
      ['/api/sessions/1/drafts/8', JSON.stringify({ state: 'discarded' })],
    ]);
  });

  it('on the Drafts tab, j / a act on the queue as before, not on the follow-ups', async () => {
    const fetchMock = stubApi(drafts(), listOf([a, b, c]));
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Drafts (1)' }));

    await userEvent.keyboard('j');
    expect(currentId()).toBe('4');
    expect(document.activeElement).toBe(current());
    await userEvent.keyboard('a');

    await vi.waitFor(() =>
      expect(patches(fetchMock).map(([url, init]) => [url, init?.body])).toEqual([
        ['/api/sessions/1/drafts/4', JSON.stringify({ state: 'accepted' })],
      ]),
    );
  });

  it('typing j, k, a or d in a thread’s comment box or a follow-up being edited enters the letter and acts on no draft', async () => {
    const fetchMock = stubApi(drafts(), listOf([a, b, c]));
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await openFollowUps();
    const [first] = within(screen.getByRole('list', { name: 'Threads to answer' })).getAllByRole(
      'listitem',
      { name: /^Thread / },
    );
    if (!first) throw new Error('no thread');

    const box = within(first).getByRole('textbox', { name: 'Your reply' });
    await userEvent.type(box, 'jkad');
    expect(box).toHaveProperty('value', 'jkad');
    expect(currentId()).toBeNull();

    const [edit] = within(first).getAllByRole('button', { name: 'Edit' }); // on follow-up 7
    if (!edit) throw new Error('no Edit');
    await userEvent.click(edit);
    const editor = within(first).getByRole('textbox', { name: 'Edit draft' });
    await userEvent.type(editor, 'jkad');
    expect(editor).toHaveProperty('value', 'Firstjkad');
    expect(currentId()).toBeNull();

    expect(patches(fetchMock)).toEqual([]);
  });

  it('opens tabs that come back (new commits) on Drafts, with the keys on the queue', async () => {
    const api = stubApi(drafts(), listOf([a]), undefined, () => Response.json(listOf([])));
    // A rebase onto new commits, done at once: the threads are fetched again for the new head.
    const head = 'n'.repeat(40);
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/sessions/1/remote-head')
        return Response.json({ headSha: head, changed: true });
      if (url === '/api/sessions/1/rebase') return Response.json({ ...prSession, headSha: head });
      return api(url, init);
    });
    render(<SessionView session={prSession} onClosed={() => {}} />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Follow-ups (1)' }));
    await userEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    await vi.waitFor(() => expect(screen.queryByRole('tablist')).toBeNull());

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Rebase session' }));

    const tab = await screen.findByRole('tab', { name: /^Drafts/ });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    tab.focus();
    await userEvent.keyboard('j');
    expect(currentId()).toBe('4');
  });
});
