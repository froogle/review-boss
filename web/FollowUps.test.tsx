import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type Draft,
  parseApiJson,
  type ReviewThread,
  type ReviewThreadList,
  type Session,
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

// A fake server: the drafts (PATCH applies) and the review-threads list as given.
function stubApi(drafts: Draft[], list: ReviewThreadList | null) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions/1/files') return Response.json([]);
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
