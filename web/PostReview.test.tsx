import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PostReview } from './PostReview';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const preview = {
  comments: [
    { path: 'src/app.ts', line: 2, endLine: 2, body: 'Why uppercase?', draftIds: [1, 4] },
    { path: 'src/app.ts', line: 4, endLine: 6, body: 'Extract this', draftIds: [2] },
  ],
  body: '**Comments outside the diff**',
  summaryDraftIds: [3],
  followUps: [],
  ownPr: false,
};

const plain = {
  comments: [{ path: 'src/app.ts', line: 2, endLine: 2, body: 'why uppercse', draftIds: [1] }],
  body: '',
  summaryDraftIds: [],
  followUps: [],
  ownPr: false,
  agentsRunning: false,
};

// An accepted follow-up (#24): a reply in your thread on src/app.ts:2, answering octocat's reply.
const followUp = (draftId: number, over: object = {}) => ({
  draftId,
  threadNodeId: 'PRRT_1',
  body: 'It still **stands**.',
  thread: {
    missing: false,
    url: 'https://github.com/acme/widgets/pull/7#discussion_r101',
    path: 'src/app.ts',
    line: 2,
    startLine: null,
    fileLevel: false,
    resolved: false,
    outdated: false,
    comments: [
      {
        id: '101',
        author: 'me',
        body: 'Rename `x`.',
        createdAt: '2026-11-27T10:00:00Z',
        url: 'https://github.com/acme/widgets/pull/7#discussion_r101',
      },
      {
        id: '102',
        author: 'octocat',
        body: 'No, `x` is fine.',
        createdAt: '2026-11-27T10:01:00Z',
        url: 'https://github.com/acme/widgets/pull/7#discussion_r102',
      },
    ],
    answering: '102',
  },
  ...over,
});

const posted = {
  id: 1,
  sessionId: 1,
  githubReviewId: '9001',
  event: 'APPROVE',
  url: 'https://github.com/acme/widgets/pull/7#r-9001',
  postedAt: '2026-11-28T10:00:00.000Z',
};

interface ApiOpts {
  consolidate?: (init: RequestInit) => Promise<Response>;
  post?: () => Promise<Response>;
  previous?: object[];
}

function stubApi(opts: ApiOpts = {}) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions/1/consolidated-preview' && init?.method === 'POST') {
      return opts.consolidate ? opts.consolidate(init) : Response.json(preview);
    }
    if (url === '/api/sessions/1/post-preview') return Response.json(plain);
    const method = init?.method ?? 'GET';
    if (url === '/api/sessions/1/posted-reviews' && method === 'GET')
      return Response.json(opts.previous ?? []);
    if (url === '/api/sessions/1/posted-reviews' && method === 'POST') {
      return opts.post ? opts.post() : Response.json(posted);
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const callsTo = (f: ReturnType<typeof stubApi>, url: string, method = 'POST') =>
  f.mock.calls.filter(([u, init]) => u === url && (init?.method ?? 'GET') === method);
const postCalls = (f: ReturnType<typeof stubApi>) => callsTo(f, '/api/sessions/1/posted-reviews');
// The JSON body of a recorded fetch call.
function sentJson(call: [url: string, init?: RequestInit | undefined] | undefined): unknown {
  const body = call?.[1]?.body;
  if (typeof body !== 'string') throw new TypeError('expected a call with a JSON body');
  return JSON.parse(body);
}

// A controllable EventSource for the session's SSE stream.
function stubEvents() {
  const listeners = new Map<string, (e: MessageEvent) => void>();
  vi.stubGlobal(
    'EventSource',
    class {
      constructor(public url: string) {}
      addEventListener(type: string, fn: (e: MessageEvent) => void) {
        listeners.set(type, fn);
      }
      close() {}
    },
  );
  return (type: string, data: unknown) =>
    act(() => listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(data) })));
}

const run = (status: string) => ({ id: 1, agentKey: 'security', status });

// The posting modal (#15); only there while it is open.
const dialog = () => screen.getByRole<HTMLDialogElement>('dialog', { name: 'Post review' });
const comment = (where: string) => screen.findByRole('article', { name: `Comment on ${where}` });

describe('PostReview', () => {
  it('consolidates, then posts nothing until the preview is confirmed, then posts the edited review once', async () => {
    const fetchMock = stubApi();
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);

    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await comment('src/app.ts:2');
    expect(sentJson(callsTo(fetchMock, '/api/sessions/1/consolidated-preview')[0])).toEqual({
      polishMine: false,
    });
    expect(postCalls(fetchMock)).toEqual([]);

    const summary = screen.getByLabelText('Review summary');
    await user.type(summary, '\nLooks good');
    await user.click(screen.getByLabelText('Approve'));
    expect(postCalls(fetchMock)).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'Post review' }));

    expect(await within(dialog()).findByText(/Review posted/)).toBeTruthy();
    expect(
      within(dialog())
        .getByRole('link', { name: /View on GitHub/ })
        .getAttribute('href'),
    ).toBe(posted.url);
    const calls = postCalls(fetchMock);
    expect(calls).toHaveLength(1);
    // Each comment names its drafts, and the summary's drafts go too, so they become posted (#20).
    expect(sentJson(calls[0])).toEqual({
      event: 'APPROVE',
      body: '**Comments outside the diff**\nLooks good',
      comments: [
        {
          path: 'src/app.ts',
          line: 2,
          endLine: 2,
          body: 'Why uppercase?',
          draftIds: [1, 4],
        },
        { path: 'src/app.ts', line: 4, endLine: 6, body: 'Extract this', draftIds: [2] },
      ],
      summaryDraftIds: [3],
      followUpDraftIds: [],
    });
  });

  it('shows each follow-up under its thread, apart from the inline comments, and posts it by its draft id', async () => {
    const fetchMock = stubApi({
      consolidate: async () => Response.json({ ...preview, followUps: [followUp(7)] }),
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    const section = await screen.findByRole('region', { name: 'Follow-ups' });
    const reply = within(section).getByRole('article', { name: 'Follow-up on src/app.ts:2' });
    const thread = within(reply).getByRole('list', { name: 'Thread' });
    const [root, answered] = within(thread).getAllByRole('listitem');
    expect(root?.textContent).toContain('me');
    expect(root?.textContent).toContain('Rename x.');
    expect(root?.textContent).not.toContain('replying to this');
    expect(answered?.textContent).toContain('octocat');
    expect(answered?.textContent).toContain('replying to this');
    expect(
      within(reply).getByRole('link', { name: 'View thread on GitHub' }).getAttribute('href'),
    ).toBe('https://github.com/acme/widgets/pull/7#discussion_r101');
    expect(within(reply).getByText('src/app.ts:2')).toBeTruthy(); // where the thread is, visibly
    expect(within(reply).getByText('stands').tagName).toBe('STRONG'); // your reply, as Markdown
    // Not among the inline comments, which are grouped by file.
    expect(
      within(screen.getByRole('region', { name: 'src/app.ts' })).queryByText(/still/),
    ).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Post review' }));

    await within(dialog()).findByText(/Review posted/);
    expect(sentJson(postCalls(fetchMock)[0])).toMatchObject({ followUpDraftIds: [7] });
  });

  it('posts a review of follow-ups only', async () => {
    const fetchMock = stubApi({
      consolidate: async () =>
        Response.json({
          comments: [],
          body: '',
          summaryDraftIds: [],
          followUps: [followUp(7)],
          ownPr: false,
        }),
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await screen.findByRole('region', { name: 'Follow-ups' });

    await user.click(screen.getByRole('button', { name: 'Post review' }));

    await within(dialog()).findByText(/Review posted/);
    expect(sentJson(postCalls(fetchMock)[0])).toMatchObject({
      comments: [],
      summaryDraftIds: [],
      followUpDraftIds: [7],
    });
  });

  it("won't post two follow-ups that reply to one thread, and says to discard one", async () => {
    stubApi({
      consolidate: async () =>
        Response.json({ ...preview, followUps: [followUp(7), followUp(8, { body: 'Newer' })] }),
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    const section = await screen.findByRole('region', { name: 'Follow-ups' });
    expect(within(section).getAllByRole('article')).toHaveLength(2);
    expect(within(dialog()).getByRole('alert').textContent).toBe(
      'Two follow-ups reply to one thread: discard one before posting.',
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Post review' }).disabled).toBe(
      true,
    );
  });

  it("says when a follow-up's thread is no longer on the PR", async () => {
    stubApi({
      consolidate: async () =>
        Response.json({ ...preview, followUps: [followUp(7, { thread: { missing: true } })] }),
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    const section = await screen.findByRole('region', { name: 'Follow-ups' });
    expect(within(section).getByText('The thread is no longer on the PR.')).toBeTruthy();
    expect(within(section).getByRole('article', { name: 'Follow-up' })).toBeTruthy();
  });

  it('posts follow-ups on different threads together', async () => {
    const fetchMock = stubApi({
      consolidate: async () =>
        Response.json({
          ...preview,
          followUps: [followUp(7), followUp(8, { threadNodeId: 'PRRT_2' })],
        }),
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await screen.findByRole('region', { name: 'Follow-ups' });

    expect(within(dialog()).queryByRole('alert')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Post review' }));

    await within(dialog()).findByText(/Review posted/);
    expect(sentJson(postCalls(fetchMock)[0])).toMatchObject({ followUpDraftIds: [7, 8] });
  });

  it('names a follow-up on a whole file by its path alone', async () => {
    const fu = followUp(7);
    stubApi({
      consolidate: async () =>
        Response.json({
          ...preview,
          followUps: [{ ...fu, thread: { ...fu.thread, fileLevel: true } }],
        }),
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    const section = await screen.findByRole('region', { name: 'Follow-ups' });
    const reply = within(section).getByRole('article', { name: 'Follow-up on src/app.ts' });
    expect(within(reply).getByText('src/app.ts (whole file)')).toBeTruthy();
  });

  it('asks for your own comments to be polished too when "Polish mine too" is ticked', async () => {
    const fetchMock = stubApi();
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);

    await user.click(screen.getByLabelText('Polish mine too'));
    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await screen.findByLabelText('Review summary');

    expect(sentJson(callsTo(fetchMock, '/api/sessions/1/consolidated-preview')[0])).toEqual({
      polishMine: true,
    });
  });

  it("disables Approve and Request changes on the viewer's own PR and says why", async () => {
    stubApi({ consolidate: async () => Response.json({ ...preview, ownPr: true }) });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    const approve = await screen.findByLabelText<HTMLInputElement>('Approve');
    const requestChanges = screen.getByLabelText<HTMLInputElement>('Request changes');
    const commentChoice = screen.getByLabelText<HTMLInputElement>('Comment');
    expect(approve.disabled).toBe(true);
    expect(requestChanges.disabled).toBe(true);
    expect(commentChoice.disabled).toBe(false);
    expect(commentChoice.checked).toBe(true);
    expect(
      screen.getAllByText("GitHub doesn't allow approving or requesting changes on your own PR"),
    ).toHaveLength(1);
    // The reason is tied to each refused option, so a screen reader gives it with the disabled choice.
    for (const refused of [approve, requestChanges]) {
      const describedBy = refused.getAttribute('aria-describedby') ?? '';
      expect(document.querySelector(`#${CSS.escape(describedBy)}`)?.textContent).toBe(
        "GitHub doesn't allow approving or requesting changes on your own PR",
      );
    }
  });

  it("offers every review type on someone else's PR without the explanation", async () => {
    stubApi();
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    expect((await screen.findByLabelText<HTMLInputElement>('Approve')).disabled).toBe(false);
    expect(screen.getByLabelText<HTMLInputElement>('Request changes').disabled).toBe(false);
    expect(screen.getByLabelText<HTMLInputElement>('Comment').disabled).toBe(false);
    expect(
      screen.queryByText("GitHub doesn't allow approving or requesting changes on your own PR"),
    ).toBeNull();
  });

  it('defaults to Comment and labels multi-line comments with their range', async () => {
    stubApi();
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    expect(await comment('src/app.ts:4–6')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Comment').checked).toBe(true);
  });

  it('previews the summary and each comment as rendered Markdown', async () => {
    stubApi();
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await screen.findByLabelText('Review summary');

    await user.click(screen.getByRole('button', { name: 'Preview Review summary' }));
    expect(screen.queryByLabelText('Review summary')).toBeNull();
    expect(screen.getByText('Comments outside the diff').tagName).toBe('STRONG');

    await user.click(screen.getByRole('button', { name: 'Write Review summary' }));
    expect(screen.getByLabelText<HTMLTextAreaElement>('Review summary').value).toBe(
      '**Comments outside the diff**',
    );

    // The text box grows to fit its text. jsdom's CSS.supports says yes to everything, so pretend
    // field-sizing is unsupported to exercise the JS fallback.
    const supports = vi.spyOn(CSS, 'supports').mockReturnValue(false);
    const box = screen.getByLabelText<HTMLTextAreaElement>('Review summary');
    expect(box.classList.contains('autogrow')).toBe(true);
    await user.type(box, '\nmore');
    expect(box.style.height).toMatch(/px$/);
    supports.mockRestore();

    // Clicking Preview a second time closes the preview again.
    await user.click(screen.getByRole('button', { name: 'Preview Review summary' }));
    expect(screen.queryByLabelText('Review summary')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Preview Review summary' }));
    expect(screen.getByLabelText('Review summary')).toBeTruthy();
  });

  it('shows consolidation progress and lets you skip to the unconsolidated preview', async () => {
    let signal: AbortSignal | undefined;
    const fetchMock = stubApi({
      consolidate: (init) => {
        signal = init.signal ?? undefined;
        return new Promise(() => {}); // never finishes
      },
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    expect(await screen.findByText(/Consolidating drafts with Claude/)).toBeTruthy();
    expect(screen.getByText(/\ds/)).toBeTruthy(); // elapsed time

    await user.click(screen.getByRole('button', { name: 'Skip: use unconsolidated preview' }));

    expect((await comment('src/app.ts:2')).textContent).toContain('why uppercse');
    expect(signal?.aborted).toBe(true); // stops the agent on the server
    expect(callsTo(fetchMock, '/api/sessions/1/post-preview', 'GET')).toHaveLength(1);
  });

  it('says which step failed when consolidation fails, and offers the unconsolidated preview', async () => {
    let attempts = 0;
    stubApi({
      consolidate: async () => {
        attempts++;
        return Response.json(
          { error: 'Consolidation failed: Timed out after 15 min' },
          { status: 502 },
        );
      },
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Consolidation failed: Timed out after 15 min/,
    );
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('alert');
    expect(attempts).toBe(2);

    await user.click(screen.getByRole('button', { name: 'Use unconsolidated preview' }));
    expect((await comment('src/app.ts:2')).textContent).toContain('why uppercse');
  });

  it('requires an explicit "post another review" once a review was posted for this session', async () => {
    const fetchMock = stubApi({ previous: [posted] });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    expect(await screen.findByText(/A review was already posted for this session/)).toBeTruthy();
    const postButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Post review' });
    expect(postButton.disabled).toBe(true);

    await user.click(screen.getByLabelText('Post another review'));
    await user.click(postButton);

    await screen.findByText(/Review posted/);
    expect(sentJson(postCalls(fetchMock)[0])).toHaveProperty('another', true);
  });

  it('follows the reviewers live: no posting while any is still running', async () => {
    stubApi();
    const emit = stubEvents();
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);

    emit('runs', [run('working')]);
    expect(screen.getByText(/Reviewers are still running/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Post review…' }).disabled).toBe(
      true,
    );

    emit('run', run('done'));
    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await screen.findByLabelText('Review summary');

    emit('run', run('working')); // a retry started after the preview opened
    expect(within(dialog()).getByText(/Reviewers are still running/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Post review' }).disabled).toBe(
      true,
    );

    emit('run', run('error'));
    expect(within(dialog()).queryByText(/Reviewers are still running/)).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Post review' }).disabled).toBe(
      false,
    );
  });

  it('shows progress while posting and a clear error when GitHub rejects it, keeping the edits', async () => {
    let fail!: () => void;
    stubApi({
      post: () =>
        new Promise((resolve) => {
          fail = () =>
            resolve(
              Response.json(
                {
                  error:
                    'GitHub rejected the review: Unprocessable Entity: Review Can not approve your own pull request',
                },
                { status: 502 },
              ),
            );
        }),
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await user.type(await screen.findByLabelText('Review summary'), ' edited');
    await user.click(screen.getByLabelText('Request changes'));

    await user.click(screen.getByRole('button', { name: 'Post review' }));
    expect(await screen.findByText('Posting review to GitHub')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Post review' }).disabled).toBe(
      true,
    );

    fail();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(
      'Posting failed: GitHub rejected the review: Unprocessable Entity: Review Can not approve your own pull request',
    );
    expect(screen.getByLabelText<HTMLTextAreaElement>('Review summary').value).toBe(
      '**Comments outside the diff** edited',
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Post review' }).disabled).toBe(
      false,
    );
    // still in the modal, with the event that was chosen
    expect(dialog().open).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Request changes').checked).toBe(true);
  });

  it('opens the posting flow in a modal, with the comments read-only and grouped by file', async () => {
    stubApi();
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Post review…' }));

    expect(dialog().open).toBe(true);
    const form = await screen.findByRole('form', { name: 'Review preview' });
    expect(dialog().contains(form)).toBe(true); // not in the drafts panel footer
    const file = within(dialog()).getByRole('region', { name: 'src/app.ts' });
    expect(
      within(file)
        .getAllByRole('article')
        .map((a) => a.getAttribute('aria-label')),
    ).toEqual(['Comment on src/app.ts:2', 'Comment on src/app.ts:4–6']);
    // the summary is the only text to edit: a comment is edited through its draft
    expect(within(dialog()).getAllByRole('textbox')).toEqual([
      screen.getByLabelText('Review summary'),
    ]);
  });

  it('closes on Cancel or Escape without posting, stopping a running consolidation', async () => {
    let signal: AbortSignal | undefined;
    let slow = false;
    const fetchMock = stubApi({
      consolidate: (init) => {
        signal = init.signal ?? undefined;
        return slow ? new Promise(() => {}) : Promise.resolve(Response.json(preview));
      },
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);

    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await screen.findByLabelText('Review summary');
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await screen.findByLabelText('Review summary');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();

    slow = true;
    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await screen.findByText(/Consolidating drafts with Claude/);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(signal?.aborted).toBe(true);
    expect(postCalls(fetchMock)).toEqual([]);
  });

  it('shows the posted review, then the footer says posted with its link', async () => {
    stubApi();
    const onPosted = vi.fn();
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={onPosted} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await screen.findByLabelText('Review summary');

    await user.click(screen.getByRole('button', { name: 'Post review' }));

    expect(await within(dialog()).findByText(/Review posted/)).toBeTruthy();
    expect(onPosted).toHaveBeenCalledTimes(1);
    await user.click(within(dialog()).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const status = screen.getByRole('status');
    expect(status.textContent).toMatch(/^Posted ✓/);
    expect(within(status).getByRole('link', { name: 'View on GitHub' }).getAttribute('href')).toBe(
      posted.url,
    );
  });

  it('says a review was posted before anything is clicked', async () => {
    stubApi({ previous: [posted] });
    render(<PostReview sessionId={1} onPosted={() => {}} />);

    const status = await screen.findByRole('status');
    expect(status.textContent).toMatch(/^Posted ✓/);
    expect(within(status).getByRole('link').getAttribute('href')).toBe(posted.url);
  });

  it('stays open on Escape while the review is posting, so its outcome is shown', async () => {
    let fail!: () => void;
    stubApi({
      post: () =>
        new Promise((resolve) => {
          fail = () =>
            resolve(Response.json({ error: 'GitHub rejected the review: Nope' }, { status: 502 }));
        }),
    });
    const user = userEvent.setup();
    render(<PostReview sessionId={1} onPosted={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Post review…' }));
    await screen.findByLabelText('Review summary');
    await user.click(screen.getByRole('button', { name: 'Post review' }));
    await screen.findByText('Posting review to GitHub');

    await user.keyboard('{Escape}');
    expect(dialog().open).toBe(true);

    fail();
    expect((await within(dialog()).findByRole('alert')).textContent).toBe(
      'Posting failed: GitHub rejected the review: Nope',
    );
  });

  it('links the latest of the reviews posted before', async () => {
    const older = { ...posted, id: 0, url: 'https://github.com/acme/widgets/pull/7#r-9000' };
    stubApi({ previous: [older, posted] });
    render(<PostReview sessionId={1} onPosted={() => {}} />);

    const status = await screen.findByRole('status');
    expect(within(status).getByRole('link').getAttribute('href')).toBe(posted.url);
  });

  // A browser closes the modal anyway on a second Escape (#15): the post's outcome still shows.
  describe('closed by the browser while the review is posting', () => {
    function postingThenClosed(result: () => Response) {
      let settle!: () => void;
      stubApi({ post: () => new Promise((resolve) => (settle = () => resolve(result()))) });
      const user = userEvent.setup();
      const onPosted = vi.fn();
      render(<PostReview sessionId={1} onPosted={onPosted} />);
      return {
        onPosted,
        async start() {
          await user.click(screen.getByRole('button', { name: 'Post review…' }));
          await user.type(await screen.findByLabelText('Review summary'), ' edited');
          await user.click(screen.getByLabelText('Request changes'));
          await user.click(screen.getByRole('button', { name: 'Post review' }));
          await screen.findByText('Posting review to GitHub');
          act(() => dialog().close());
          settle();
        },
      };
    }

    it('opens again with the error, the summary and the event when the post fails', async () => {
      const flow = postingThenClosed(() =>
        Response.json({ error: 'GitHub rejected the review: Nope' }, { status: 502 }),
      );
      await flow.start();

      const modal = await screen.findByRole<HTMLDialogElement>('dialog', { name: 'Post review' });
      expect(modal.open).toBe(true);
      expect(within(modal).getByRole('alert').textContent).toBe(
        'Posting failed: GitHub rejected the review: Nope',
      );
      expect(screen.getByLabelText<HTMLTextAreaElement>('Review summary').value).toBe(
        '**Comments outside the diff** edited',
      );
      expect(screen.getByLabelText<HTMLInputElement>('Request changes').checked).toBe(true);
    });

    it('stays closed when the post goes through, and the footer links it', async () => {
      const flow = postingThenClosed(() => Response.json(posted));
      await flow.start();

      await vi.waitFor(() => expect(flow.onPosted).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByRole('status').textContent).toMatch(/^Posted ✓/);
    });
  });
});
