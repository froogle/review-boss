import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Draft, RebaseState, Session, SessionStep } from './api';
import { SessionView } from './SessionView';

vi.mock('./DiffEditor', () => ({ DiffEditor: () => <div data-testid="diff-editor" /> }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const OLD = 'a'.repeat(40);
const NEW = 'c'.repeat(40);

const session: Session = {
  id: 1,
  repo: '/dev/widgets',
  prNumber: 7,
  title: 'Add feature',
  baseSha: 'b'.repeat(40),
  headSha: OLD,
  worktreePath: '/home/.review-boss/worktrees/widgets-7',
  status: 'open',
  createdAt: '2026-11-28T12:00:00.000Z',
  closedAt: null,
  steps: [],
  error: null,
  worktreeOk: true,
  rebase: null,
  kind: 'pr',
  baseRef: null,
  prUrl: null,
};

const LABELS = [
  'Resolving PR',
  'Fetching PR head',
  'Fetching base branch',
  'Computing merge-base',
  'Re-anchoring drafts',
  'Moving worktree',
];
type Last = 'active' | 'failed' | 'done';
const stepStatus = (i: number, done: number, last: Last): SessionStep['status'] => {
  if (i < done) return 'done';
  return i === done ? last : 'pending';
};
const steps = (done: number, last: Last) =>
  LABELS.map((label, i) => ({
    label,
    status: stepStatus(i, done, last),
    startedAt: i <= done ? '2026-11-28T12:00:00.000Z' : null,
    finishedAt: null,
  }));

const running: RebaseState = {
  status: 'running',
  fromHead: OLD,
  steps: steps(1, 'active'),
  error: null,
  result: null,
};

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
  file: 'feature.ts',
  line: 3,
  endLine: 3,
  body: 'note',
  suggestedFix: null,
  anchoredSha: OLD,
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

// `afterRebase` is what GET /api/sessions/1 answers once the rebase POST has been made.
function stubApi(afterRebase: Session, drafts: Draft[] = []) {
  let rebased = false;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions/1/remote-head')
      return Response.json({ headSha: NEW, changed: !rebased });
    const method = init?.method ?? 'GET';
    if (url === '/api/sessions/1/rebase' && method === 'POST') {
      rebased = true;
      return Response.json({ ...session, rebase: running });
    }
    if (url === '/api/sessions/1/rebase' && method === 'DELETE')
      return new Response(null, { status: 204 });
    if (url === '/api/sessions/1') return Response.json(rebased ? afterRebase : session);
    if (url === '/api/sessions/1/agents/security/run' && method === 'POST')
      return Response.json({ id: 9 });
    if (url === '/api/sessions/1/drafts') return Response.json(drafts);
    if (url === '/api/sessions/1/files') return Response.json([]);
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function clickRebase() {
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Rebase session' }));
}

describe('rebasing the session from the new-commits banner', () => {
  it('shows step progress, then the outcome, and offers re-runs for agents whose files changed', async () => {
    const done: Session = {
      ...session,
      headSha: NEW,
      rebase: {
        status: 'done',
        fromHead: OLD,
        steps: steps(6, 'done'),
        error: null,
        result: {
          toHead: NEW,
          reanchored: 2,
          flagged: 1,
          changedFiles: ['feature.ts'],
          rerun: [{ key: 'security', name: 'Security' }],
        },
      },
    };
    const fetchMock = stubApi(done);
    const onSession = vi.fn();
    render(<SessionView session={session} onClosed={() => {}} onSession={onSession} />);

    await clickRebase();

    const progress = await screen.findByRole('list', { name: 'Rebasing session' });
    expect(
      within(progress)
        .getAllByRole('listitem')
        .map((li) => li.className),
    ).toEqual([
      'step-done',
      'step-active',
      'step-pending',
      'step-pending',
      'step-pending',
      'step-pending',
    ]);
    const outcome = await screen.findByRole('region', { name: 'Rebase result' });
    expect(outcome.textContent).toContain('Rebased onto ccccccc');
    expect(outcome.textContent).toContain('2 drafts re-anchored');
    expect(outcome.textContent).toContain('1 flagged');
    expect(onSession).toHaveBeenLastCalledWith(done);
    expect(screen.queryByText(/PR has new commits/)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/api/sessions/1/agents/security/run',
      expect.anything(),
    );

    await userEvent.click(within(outcome).getByRole('button', { name: 'Re-run Security' }));

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/agents/security/run',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(await within(outcome).findByText(/Security started/)).toBeTruthy();
  });

  it('says which step failed and that the session is still at its old head', async () => {
    const failed: Session = {
      ...session,
      rebase: {
        status: 'failed',
        fromHead: OLD,
        steps: steps(1, 'failed'),
        error: 'fatal: could not fetch',
        result: null,
      },
    };
    stubApi(failed);
    render(<SessionView session={session} onClosed={() => {}} />);

    await clickRebase();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Rebase failed at “Fetching PR head”');
    expect(alert.textContent).toContain('fatal: could not fetch');
    expect(alert.textContent).toContain('still at aaaaaaa');
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('flags drafts whose lines no longer match in the queue, and does not count them as posted', async () => {
    stubApi(session, [
      draft({ id: 1, stale: true, body: 'about a8' }),
      draft({ id: 2, line: 5, anchoredSha: OLD }),
    ]);
    render(<SessionView session={session} onClosed={() => {}} />);

    const queue = await screen.findByRole('list', { name: 'Draft queue' });
    const [flagged, fine] = await within(queue).findAllByRole('listitem');
    if (!flagged || !fine) throw new Error('expected two drafts in the queue');
    expect(flagged.textContent).toContain('Lines changed in the new commits');
    expect(fine.textContent).not.toContain('Lines changed');
    expect(screen.getByText(/1 of 2 drafts will be posted/)).toBeTruthy();
    // The header's Drafts badge counts the same way.
    expect(screen.getByRole('button', { name: /^Drafts/ }).textContent).toBe('Drafts 1/2');
  });
});
