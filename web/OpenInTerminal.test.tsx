import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentSidebar } from './AgentSidebar';
import type { AgentRun } from './api';
import { FakeEventSource } from './testing/fakeEventSource';

// "Open in terminal" on agent cards when agents run in hc terminals (spec §6.8).

const run: AgentRun = {
  id: 1,
  sessionId: 1,
  agentKey: 'security',
  name: 'Security',
  model: 'opus',
  status: 'working',
  step: null,
  verdict: null,
  startedAt: '2026-11-28T12:00:00.000Z',
  finishedAt: null,
  inputTokens: 0,
  freshInputTokens: null,
  cacheReadTokens: null,
  cacheCreationTokens: null,
  numTurns: null,
  outputTokens: 0,
  costUsd: null,
  summary: null,
  error: null,
  extraInstructions: null,
  findings: [],
  rulesUsed: [],
  rulesSent: [],
};

let terminals = true;
let openResponse: () => Response;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  terminals = true;
  openResponse = () => Response.json({ command: 'hc attach review-7-security' });
  vi.stubGlobal('EventSource', FakeEventSource);
  fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/runner') return Response.json({ terminals });
    if (url === '/api/sessions/1/agents/security/terminal') return openResponse();
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function card(r = run) {
  render(<AgentSidebar sessionId={1} />);
  FakeEventSource.at(-1).emit('runs', [r]);
  return screen.getByRole('article', { name: 'Security' });
}

describe('Open in terminal', () => {
  it('attaches a terminal to a running agent and shows the command', async () => {
    const c = await card();
    await userEvent.click(await within(c).findByRole('button', { name: 'Open in terminal' }));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/agents/security/terminal',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(await within(c).findByText('hc attach review-7-security')).toBeTruthy();
    // Clicking the button doesn't toggle the card's detail view.
    expect(c.getAttribute('aria-expanded')).toBe('false');
  });

  it('shows the error and the command to run by hand when no terminal could be opened', async () => {
    openResponse = () =>
      Response.json(
        {
          error: 'Could not open a terminal: spawn ENOENT',
          command: 'hc attach review-7-security',
        },
        { status: 502 },
      );
    const c = await card();
    await userEvent.click(await within(c).findByRole('button', { name: 'Open in terminal' }));
    const alert = await within(c).findByRole('alert');
    expect(alert.textContent).toContain('spawn ENOENT');
    expect(alert.textContent).toContain('hc attach review-7-security');
  });

  it('is not offered with the CLI backend, or once the agent has finished', async () => {
    terminals = false;
    const c = await card();
    await act(async () => {});
    expect(within(c).queryByRole('button', { name: 'Open in terminal' })).toBeNull();
    cleanup();

    terminals = true;
    const done = await card({ ...run, status: 'done', verdict: 'clean' });
    await act(async () => {});
    expect(within(done).queryByRole('button', { name: 'Open in terminal' })).toBeNull();
  });
});
