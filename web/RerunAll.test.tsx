import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import type { AgentRun, RebaseState, Session } from './api';
import { SessionView } from './SessionView';
import { FakeEventSource } from './testing/fakeEventSource';

// #33 Re-run everything, from the Agents sidebar header: confirm what will run, rebase (PR, if
// the head moved) or refresh the snapshot (local) first, then re-run every agent with progress.

vi.mock('./DiffEditor', () => ({ DiffEditor: () => <div data-testid="diff-editor" /> }));

const OLD = 'a'.repeat(40);
const NEW = 'c'.repeat(40);

const pr: Session = {
  id: 1,
  kind: 'pr',
  repo: '/dev/widgets',
  prNumber: 7,
  baseRef: null,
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
  prUrl: null,
};
const local: Session = {
  ...pr,
  kind: 'local',
  prNumber: 0,
  baseRef: 'origin/main',
  title: 'Local changes on mywork',
};

const run = (
  id: number,
  agentKey: string,
  name: string,
  status: AgentRun['status'] = 'done',
): AgentRun => ({
  id,
  sessionId: 1,
  agentKey,
  name,
  model: 'sonnet',
  status,
  verdict: status === 'done' ? 'clean' : null,
  startedAt: '2026-11-28T12:00:00.000Z',
  finishedAt: null,
  inputTokens: 0,
  freshInputTokens: null,
  cacheReadTokens: null,
  cacheCreationTokens: null,
  numTurns: null,
  outputTokens: 0,
  costUsd: null,
  error: null,
  summary: null,
  findings: [],
  rulesUsed: [],
  rulesSent: [],
  extraInstructions: null,
  step: null,
});

const previous = [
  run(1, 'security', 'Security'),
  run(2, 'a11y', 'Accessibility'),
  run(3, 'cartographer', 'Cartographer'),
];
const rerun = [
  run(11, 'security', 'Security', 'queued'),
  run(12, 'a11y', 'Accessibility', 'queued'),
  run(13, 'cartographer', 'Cartographer', 'queued'),
];

const rebaseState = (status: RebaseState['status'], error: string | null = null): RebaseState => ({
  status,
  fromHead: OLD,
  steps: [],
  error,
  result:
    status === 'done'
      ? { toHead: NEW, reanchored: 2, flagged: 1, changedFiles: ['feature.ts'], rerun: [] }
      : null,
});

let fetchMock: Mock<(url: string, init?: RequestInit) => Promise<Response>>;

// `moved`: the PR head moved. `rebaseEnds`: what the rebase/refresh ends as.
interface Api {
  moved?: boolean;
  rebaseEnds?: RebaseState['status'];
}
function stubApi(session: Session, { moved = false, rebaseEnds = 'done' }: Api = {}) {
  let rebased = false;
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const route = `${init?.method ?? 'GET'} ${url}`;
    if (route === 'GET /api/sessions/1/remote-head')
      return Response.json({ headSha: moved ? NEW : OLD, changed: moved && !rebased });
    if (
      route === 'POST /api/sessions/1/rebase' ||
      route === 'POST /api/sessions/1/refresh-snapshot'
    ) {
      rebased = true;
      return Response.json({ ...session, rebase: rebaseState('running') });
    }
    if (route === 'GET /api/sessions/1') {
      const end = rebaseState(
        rebaseEnds,
        rebaseEnds === 'failed' ? 'fatal: could not fetch' : null,
      );
      return Response.json(
        rebased ? { ...session, headSha: rebaseEnds === 'done' ? NEW : OLD, rebase: end } : session,
      );
    }
    if (route === 'DELETE /api/sessions/1/rebase') return new Response(null, { status: 204 });
    if (route === 'POST /api/sessions/1/rerun-all') return Response.json(rerun);
    if (route === 'GET /api/sessions/1/drafts' || route === 'GET /api/sessions/1/files')
      return Response.json([]);
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
}

const calls = (route: string) =>
  fetchMock.mock.calls.filter(([u, init]) => `${init?.method ?? 'GET'} ${u}` === route);

function open(session: Session, runs: AgentRun[] = previous) {
  render(<SessionView session={session} onClosed={() => {}} />);
  const es = FakeEventSource.instances.find((e) => e.url === '/api/sessions/1/events');
  if (!es) throw new Error('the session event stream was not opened');
  es.emit('runs', runs);
  return es;
}

async function confirmDialog() {
  await userEvent.click(screen.getByRole('button', { name: 'Re-run everything' }));
  return screen.findByRole('dialog', { name: 'Re-run everything' });
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Re-run everything', () => {
  it('confirms what will run, then re-runs every agent with overall progress', async () => {
    stubApi(pr);
    const es = open(pr);

    const dialog = await confirmDialog();
    expect(await within(dialog).findByText(/no new commits/)).toBeTruthy();
    expect(dialog.textContent).toContain('Re-run 2 reviewers: Security, Accessibility');
    expect(dialog.textContent).toContain('Regenerate the diagram');
    expect(dialog.textContent).toMatch(/accepted, edited and discarded drafts stay/);
    expect(dialog.textContent).toMatch(/layout is kept/);
    expect(within(dialog).queryByRole('checkbox', { name: /Rebase/ })).toBeNull();
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: /rebuild the base architecture map/ }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Re-run everything' }));

    expect(calls('POST /api/sessions/1/rebase')).toHaveLength(0);
    expect(
      calls('POST /api/sessions/1/rerun-all').map(([, init]): unknown => {
        if (typeof init?.body !== 'string') throw new TypeError('rerun-all sent no JSON body');
        return JSON.parse(init.body);
      }),
    ).toEqual([{ regenerateBaseMap: true }]);
    expect(screen.queryByRole('dialog')).toBeNull();

    es.emit('run', rerun[0]);
    const progress = await screen.findByRole('status', { name: 'Re-run progress' });
    expect(progress.textContent).toContain('0 of 3 agents finished');
    expect(screen.getByRole('button', { name: 'Re-run everything' })).toHaveProperty(
      'disabled',
      true,
    );

    es.emit('run', { ...rerun[0], status: 'done' });
    es.emit('run', { ...rerun[1], status: 'error', error: 'boom' });
    expect(progress.textContent).toContain('2 of 3 agents finished');
    es.emit('run', { ...rerun[2], status: 'done' });
    expect(progress.textContent).toMatch(/Re-run finished: 2 done, 1 failed/);
  });

  it('cancel closes the dialog without running anything', async () => {
    stubApi(pr);
    open(pr);
    const dialog = await confirmDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls('POST /api/sessions/1/rerun-all')).toHaveLength(0);
  });

  it('is disabled while an agent is running', async () => {
    stubApi(pr);
    open(pr, [run(1, 'security', 'Security', 'working'), run(3, 'cartographer', 'Cartographer')]);
    expect(screen.getByRole('button', { name: 'Re-run everything' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('offers to rebase first when the PR head moved, and re-runs after the rebase', async () => {
    stubApi(pr, { moved: true });
    open(pr);

    const dialog = await confirmDialog();
    const rebase = await within(dialog).findByRole('checkbox', {
      name: /Rebase onto the new commits first \(aaaaaaa → ccccccc\)/,
    });
    expect(rebase).toHaveProperty('checked', true);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Re-run everything' }));

    expect(calls('POST /api/sessions/1/rebase')).toHaveLength(1);
    const progress = await screen.findByRole('status', { name: 'Re-run progress' });
    await within(progress).findByText(/Rebased onto ccccccc: 2 drafts re-anchored, 1 flagged/);
    expect(calls('POST /api/sessions/1/rerun-all')).toHaveLength(1);
    expect(calls('DELETE /api/sessions/1/rebase')).toHaveLength(1); // its per-agent re-run offer is covered by this
  });

  it('skips the rebase when unticked', async () => {
    stubApi(pr, { moved: true });
    open(pr);
    const dialog = await confirmDialog();
    await userEvent.click(
      await within(dialog).findByRole('checkbox', { name: /Rebase onto the new commits/ }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Re-run everything' }));
    expect(calls('POST /api/sessions/1/rebase')).toHaveLength(0);
    expect(calls('POST /api/sessions/1/rerun-all')).toHaveLength(1);
  });

  it('stops, saying which step failed, when the rebase fails', async () => {
    stubApi(pr, { moved: true, rebaseEnds: 'failed' });
    open(pr);
    const dialog = await confirmDialog();
    await within(dialog).findByRole('checkbox', { name: /Rebase onto the new commits/ });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Re-run everything' }));

    const progress = await screen.findByRole('status', { name: 'Re-run progress' });
    expect(await within(progress).findByRole('alert')).toHaveProperty(
      'textContent',
      expect.stringMatching(/Rebasing onto the new commits failed: fatal: could not fetch/),
    );
    expect(calls('POST /api/sessions/1/rerun-all')).toHaveLength(0);
  });

  it('local sessions refresh the working-tree snapshot first and never ask GitHub', async () => {
    stubApi(local);
    open(local);
    const dialog = await confirmDialog();
    expect(dialog.textContent).toContain('Refresh the working-tree snapshot');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Re-run everything' }));

    expect(calls('POST /api/sessions/1/refresh-snapshot')).toHaveLength(1);
    const progress = await screen.findByRole('status', { name: 'Re-run progress' });
    await within(progress).findByText(/Snapshot refreshed to ccccccc/);
    expect(calls('POST /api/sessions/1/rerun-all')).toHaveLength(1);
    expect(calls('GET /api/sessions/1/remote-head')).toHaveLength(0);
  });
});
