import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AgentRun, type Draft, parseApiJson } from './api';
import { SessionView } from './SessionView';
import { FakeEventSource } from './testing/fakeEventSource';

// Monaco doesn't run in jsdom: the fake shows which file is open and the line it was asked to reveal.
vi.mock('./DiffEditor', () => ({
  DiffEditor: (p: { path: string; revealLine?: number }) => (
    <div data-testid="diff-editor" data-path={p.path} data-reveal={p.revealLine ?? ''} />
  ),
  CodeEditor: (p: { path: string; revealLine?: number }) => (
    <div data-testid="code-editor" data-path={p.path} data-reveal={p.revealLine ?? ''} />
  ),
}));

beforeEach(() => {
  Element.prototype.scrollIntoView = () => {}; // jsdom has none; the queue scrolls to the current draft
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  localStorage.clear(); // the panels remember being hidden
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const session = {
  id: 1,
  repo: '/dev/other',
  prNumber: 7,
  title: 'Add feature',
  baseSha: 'b'.repeat(40),
  headSha: 'h'.repeat(40),
  worktreePath: '/home/.review-boss/worktrees/other-7',
  status: 'open' as const,
  createdAt: '2026-11-28T12:00:00.000Z',
  closedAt: null,
  steps: [],
  error: null,
  worktreeOk: true,
  kind: 'pr' as const,
  rebase: null,
  baseRef: null,
  prUrl: null,
};

const files = [
  {
    path: 'auth.js',
    oldPath: null,
    status: 'added',
    additions: 2,
    deletions: 0,
    binary: false,
    hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 }],
  },
];

const draft = (over: Partial<Draft>): Draft => ({
  id: 1,
  sessionId: 1,
  origin: 'agent',
  agentRunId: 5,
  findingId: 1,
  severity: 'blocker',
  agentKey: 'security',
  agentName: 'Security',
  state: 'suggested',
  file: 'auth.js',
  line: 2,
  endLine: 2,
  body: '**SQL injection**\n\nBind it.',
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

const run: AgentRun = {
  id: 5,
  sessionId: 1,
  agentKey: 'security',
  name: 'Security',
  model: 'opus',
  status: 'done',
  step: null,
  verdict: 'blocker',
  startedAt: '2026-11-28T12:00:00.000Z',
  finishedAt: '2026-11-28T12:01:00.000Z',
  inputTokens: 1000,
  freshInputTokens: null,
  cacheReadTokens: null,
  cacheCreationTokens: null,
  numTurns: null,
  outputTokens: 100,
  costUsd: 0.01,
  summary: 'One injectable query.',
  error: null,
  extraInstructions: null,
  rulesSent: [],
  findings: [
    {
      id: 1,
      severity: 'blocker',
      file: 'auth.js',
      line: 2,
      endLine: null,
      title: 'SQL injection',
      body: 'Bind it.',
      suggestedFix: null,
    },
    {
      id: 2,
      severity: 'nit',
      file: 'README.md',
      line: 1,
      endLine: 3,
      title: 'Typo',
      body: 'teh',
      suggestedFix: null,
    },
  ],
  rulesUsed: [
    { name: 'CLAUDE.md', source: 'project' },
    { name: 'OWASP basics', source: 'default' },
  ],
};

const runDrafts = () => [
  draft({ id: 1 }),
  draft({
    id: 2,
    findingId: 2,
    severity: 'nit',
    file: 'README.md',
    line: 1,
    endLine: 3,
    body: '**Typo**\n\nteh',
    onDiff: false,
  }),
];

// In-memory drafts API. `drafts` can be swapped by a test (e.g. when a run finishes).
function stubApi(initial: Draft[]) {
  const api = { drafts: [...initial] };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions/1/files') return Response.json(files);
    const [, encodedPath = ''] = url.split('=', 2);
    if (url.startsWith('/api/sessions/1/diff?path=')) {
      const path = decodeURIComponent(encodedPath);
      return Response.json({ path, oldPath: null, base: '', head: 'a\nb\n', binary: false });
    }
    if (url.startsWith('/api/sessions/1/file?path='))
      return Response.json({
        path: decodeURIComponent(encodedPath),
        content: 'a\nb\nc\n',
        binary: false,
      });
    const method = init?.method ?? 'GET';
    if (url === '/api/sessions/1/drafts' && method === 'GET') return Response.json(api.drafts);
    const m = /^\/api\/sessions\/1\/drafts\/(\d+)$/.exec(url);
    if (m && method === 'PATCH') {
      const d = api.drafts.find((x) => x.id === Number(m[1]));
      if (!d || typeof init?.body !== 'string') throw new Error(`unexpected PATCH ${url}`);
      Object.assign(d, parseApiJson<Partial<Draft>>(init.body));
      return Response.json(d);
    }
    if (url.endsWith('review-threads'))
      return Response.json({ threads: [], toAnswer: [], error: null });
    return Response.json([], { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, api };
}

const queue = () => screen.getByRole('list', { name: 'Draft queue' });
// The first of `items` whose text contains `text`.
function itemWith(items: HTMLElement[], text: string) {
  const item = items.find((li) => li.textContent.includes(text));
  if (!item) throw new Error(`no item containing "${text}"`);
  return item;
}
// A draft anywhere in the drafts panel, decided ones included.
const draftItem = async (text: string) =>
  itemWith(
    await within(await screen.findByRole('complementary', { name: 'Drafts' })).findAllByRole(
      'listitem',
    ),
    text,
  );
const queueItem = async (text: string) =>
  itemWith(
    await within(await screen.findByRole('list', { name: 'Draft queue' })).findAllByRole(
      'listitem',
    ),
    text,
  );

describe('suggested drafts in the queue', () => {
  it('shares one SSE stream between the sidebar, the diagram and posting', async () => {
    stubApi(runDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    await queueItem('auth.js:2');
    expect(FakeEventSource.instances.map((es) => es.url)).toEqual(['/api/sessions/1/events']);
  });

  it('accepts, edits and discards suggested drafts; only accepted ones will be posted', async () => {
    const { fetchMock } = stubApi(runDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);

    const blocker = await queueItem('auth.js:2');
    expect(blocker.textContent).toContain('suggested');
    expect(blocker.textContent).toContain('Security');
    expect(screen.getByText('0 of 2 drafts will be posted')).toBeTruthy();

    await userEvent.click(within(blocker).getByRole('button', { name: 'Edit' }));
    const box = within(blocker).getByRole('textbox', { name: 'Edit draft' });
    await userEvent.clear(box);
    await userEvent.type(box, 'Use bind parameters.');
    await userEvent.click(within(blocker).getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(blocker.textContent).toContain('Use bind parameters.'));
    expect(blocker.textContent).toContain('suggested');

    await userEvent.click(within(blocker).getByRole('button', { name: 'Accept' }));
    await vi.waitFor(async () =>
      expect((await draftItem('auth.js:2')).textContent).toContain('accepted'),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/drafts/1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ state: 'accepted' }),
      }),
    );

    const nit = await queueItem('README.md:1–3');
    await userEvent.click(within(nit).getByRole('button', { name: 'Discard' }));
    await vi.waitFor(async () =>
      expect((await draftItem('README.md:1–3')).textContent).toContain('discarded'),
    );
    expect(screen.getByText('1 of 2 drafts will be posted')).toBeTruthy();
    // Agent drafts are discarded (kept in the queue), not deleted.
    expect(within(queue()).queryByRole('button', { name: 'Delete' })).toBeNull();
  });
});

describe('how a draft reads in the queue', () => {
  const items = () =>
    within(queue())
      .getAllByRole('listitem')
      .filter((li) => li.parentElement === queue());

  it('lists blockers first, then lower severities, then your own drafts', async () => {
    stubApi([
      draft({
        id: 3,
        origin: 'user',
        agentRunId: null,
        findingId: null,
        severity: null,
        state: 'accepted',
        file: 'a.js',
        line: 1,
        body: 'Mine',
      }),
      ...runDrafts(),
      draft({
        id: 4,
        findingId: 4,
        severity: 'major',
        file: 'b.js',
        body: '**Slow loop**\n\nN+1.',
      }),
    ]);
    render(<SessionView session={session} onClosed={() => {}} />);
    await queueItem('auth.js:2');
    expect(items().map((li) => li.querySelector('.badge')?.textContent)).toEqual([
      'blocker',
      'major',
      'nit',
      'yours',
    ]);
  });

  it('shows the severity, the title as a heading and the body as Markdown', async () => {
    stubApi([draft({ body: '**SQL injection**\n\nConcatenated `name`.\nUse **bind** params.' })]);
    render(<SessionView session={session} onClosed={() => {}} />);
    const item = await queueItem('auth.js:2');
    expect(item.className).toContain('sev-blocker');
    expect(within(item).getByRole('heading', { name: 'SQL injection' })).toBeTruthy();
    expect(item.textContent).not.toContain('**');
    expect(within(item).getByText('name').tagName).toBe('CODE');
    expect(within(item).getByText('bind').tagName).toBe('STRONG');
  });

  it('shows the suggested fix as its own labelled, highlighted block', async () => {
    stubApi([draft({ suggestedFix: 'Bind it:\n\n```\nconst x = db.query(sql, [name]);\n```' })]);
    render(<SessionView session={session} onClosed={() => {}} />);
    const fix = within(await queueItem('auth.js:2')).getByRole('figure', { name: 'Suggested fix' });
    expect(fix.querySelector(':scope pre code')?.className).toContain('language-javascript');
    expect(fix.querySelector('.hljs-keyword')?.textContent).toBe('const');
  });

  it('collapses long bodies behind Show more', async () => {
    stubApi([draft({ body: `**Long**\n\n${'Many words here. '.repeat(80)}` })]);
    render(<SessionView session={session} onClosed={() => {}} />);
    const item = await queueItem('auth.js:2');
    const more = within(item).getByRole('button', { name: 'Show more' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(more);
    expect(
      within(item).getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded'),
    ).toBe('true');
  });
});

const detail = () => screen.getByRole('region', { name: 'Security details' });

async function openDetail() {
  FakeEventSource.all.emit('runs', [run]);
  await userEvent.click(screen.getByRole('article', { name: 'Security' }));
  return detail();
}

describe('agent detail view', () => {
  it('shows the verdict, summary, findings grouped by severity and the rules used', async () => {
    stubApi(runDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    await queueItem('auth.js:2');
    const view = await openDetail();

    const verdict = within(view).getByText('Blocker found');
    expect(verdict.closest('p')?.classList).toContain('status-blocker');
    expect(view.textContent).toContain('One injectable query.');

    const groups = within(view)
      .getAllByRole('region')
      .map((g) => g.getAttribute('aria-label'));
    expect(groups).toEqual(['Blocker findings', 'Nit findings']);
    const blockers = within(view).getByRole('region', { name: 'Blocker findings' });
    expect(blockers.textContent).toContain('SQL injection');
    expect(blockers.textContent).toContain('auth.js:2');

    const rules = within(view).getByRole('list', { name: 'Rules used' });
    expect(
      within(rules)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['CLAUDE.md project', 'OWASP basics default']);

    // Clicking the card again closes it.
    await userEvent.click(screen.getByRole('article', { name: 'Security' }));
    expect(screen.queryByRole('region', { name: 'Security details' })).toBeNull();
  });

  it('lists the rules the server sent, with scope, truncated/skipped and which the model cited', async () => {
    stubApi(runDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    await queueItem('auth.js:2');
    FakeEventSource.all.emit('runs', [
      {
        ...run,
        rulesSent: [
          {
            name: 'app/models/AGENTS.md',
            source: 'project',
            scope: 'app/models/',
            truncated: true,
          },
          { name: 'CLAUDE.md', source: 'project' },
          { name: 'app/AGENTS.md', source: 'project', scope: 'app/', skipped: true },
        ],
      },
    ]);
    await userEvent.click(screen.getByRole('article', { name: 'Security' }));
    const view = detail();
    const sent = within(view).getByRole('list', { name: 'Rules sent' });
    expect(
      within(sent)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'app/models/AGENTS.md project app/models/ truncated',
      'CLAUDE.md project cited',
      'app/AGENTS.md project app/ skipped',
    ]);
    // Cited rules the server didn't send (a general checklist) are listed on their own.
    const cited = within(view).getByRole('list', { name: 'Rules used' });
    expect(
      within(cited)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['OWASP basics default']);
  });

  it('accepts, edits and discards from the detail view, in step with the queue', async () => {
    stubApi(runDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    await queueItem('auth.js:2');
    const view = await openDetail();
    const blockers = within(view).getByRole('region', { name: 'Blocker findings' });
    const nits = within(view).getByRole('region', { name: 'Nit findings' });

    await userEvent.click(within(blockers).getByRole('button', { name: 'Edit' }));
    const box = within(blockers).getByRole('textbox', { name: 'Edit draft' });
    await userEvent.clear(box);
    await userEvent.type(box, 'Bind params.');
    await userEvent.click(within(blockers).getByRole('button', { name: 'Save' }));
    await userEvent.click(await within(blockers).findByRole('button', { name: 'Accept' }));
    await userEvent.click(within(nits).getByRole('button', { name: 'Discard' }));

    await vi.waitFor(() => expect(blockers.textContent).toContain('accepted'));
    expect(nits.textContent).toContain('discarded');
    expect((await draftItem('auth.js:2')).textContent).toContain('accepted');
    expect((await draftItem('README.md')).textContent).toContain('discarded');
    // Rolled up in the queue; opened, it shows the edit.
    await userEvent.click(
      within(await draftItem('auth.js:2')).getByRole('button', { name: 'Expand auth.js:2' }),
    );
    expect((await draftItem('auth.js:2')).textContent).toContain('Bind params.');
  });

  it('reloads the drafts when a run finishes', async () => {
    const { api } = stubApi([]);
    render(<SessionView session={session} onClosed={() => {}} />);
    const es = FakeEventSource.all;
    es.emit('runs', [{ ...run, status: 'working', verdict: null, findings: [], rulesUsed: [] }]);
    api.drafts = runDrafts();
    es.emit('run', run);
    await queueItem('auth.js:2');
    expect(within(queue()).getAllByRole('listitem')).toHaveLength(2);
  });

  it('reloads the drafts when a run finishes while the agents rail is hidden', async () => {
    const { api } = stubApi([]);
    render(<SessionView session={session} onClosed={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Agents and files' }));
    expect(screen.queryByRole('complementary', { name: 'Agents' })).toBeNull();
    const es = FakeEventSource.all;
    es.emit('runs', [{ ...run, status: 'working', verdict: null, findings: [], rulesUsed: [] }]);
    api.drafts = runDrafts();
    es.emit('run', run);
    await queueItem('auth.js:2');
    expect(within(queue()).getAllByRole('listitem')).toHaveLength(2);
  });
});

describe('jump to code', () => {
  it('opens the finding’s file at its line from the detail view and the queue', async () => {
    stubApi(runDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    await queueItem('auth.js:2');
    const view = await openDetail();

    await userEvent.click(
      within(within(view).getByRole('region', { name: 'Blocker findings' })).getByRole('button', {
        name: 'Go to auth.js:2',
      }),
    );
    const editor = await screen.findByTestId('diff-editor');
    expect(editor.dataset['path']).toBe('auth.js');
    expect(editor.dataset['reveal']).toBe('2');

    // README.md isn't in the PR: it opens read-only at the PR head, at the draft's line.
    const nit = await queueItem('README.md');
    await userEvent.click(within(nit).getByRole('button', { name: 'Go to README.md:1–3' }));
    const readOnly = await screen.findByTestId('code-editor');
    expect(readOnly.dataset['path']).toBe('README.md');
    expect(readOnly.dataset['reveal']).toBe('1');
  });
});

// #41: decided drafts roll up so the next suggestion is the next thing to look at.
describe('a suppressed finding in the detail view (#22)', () => {
  it('rolls up marked suppressed and, opened, offers only Restore', async () => {
    const { fetchMock } = stubApi([
      draft({ state: 'suppressed', duplicateOfThreadId: '11' }),
      ...runDrafts().slice(1),
    ]);
    render(<SessionView session={session} onClosed={() => {}} />);
    const view = await openDetail();
    const card = (await within(view).findByText('SQL injection')).closest<HTMLElement>('article');
    if (!card) throw new Error('no finding card');
    await vi.waitFor(() => expect(card.textContent).toContain('suppressed'));
    expect(card.textContent).not.toContain('Bind it.');

    await userEvent.click(within(card).getByRole('button', { name: 'Expand SQL injection' }));
    expect(
      within(card).queryAllByRole('button', { name: /^(Accept|Discard|Edit|Undo|Delete)$/ }),
    ).toEqual([]);
    await userEvent.click(within(card).getByRole('button', { name: 'Restore' }));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/drafts/1',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ state: 'suggested' }) }),
    );
  });
});

describe('rolling up decided drafts', () => {
  const decided = () => screen.getByRole<HTMLDetailsElement>('group', { name: /^Decided/ });
  const rowOf = (el: HTMLElement, text: string) =>
    itemWith(within(el).getAllByRole('listitem'), text);

  it('collapses an accepted draft to one line in a folded Decided group; the row opens again', async () => {
    stubApi(runDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    const blocker = await queueItem('auth.js:2');
    await userEvent.click(within(blocker).getByRole('button', { name: 'Accept' }));

    await vi.waitFor(() => expect(decided().textContent).toContain('Decided (1)'));
    expect(decided().open).toBe(false);
    const row = rowOf(decided(), 'auth.js:2');
    expect(row.textContent).toContain('blocker');
    expect(row.textContent).toContain('SQL injection');
    expect(row.textContent).toContain('accepted');
    expect(row.textContent).not.toContain('Bind it.');
    expect(within(row).queryByRole('button', { name: 'Edit' })).toBeNull();

    expect(
      within(row)
        .getByRole('button', { name: 'Expand SQL injection' })
        .getAttribute('aria-expanded'),
    ).toBe('false');
    const title = row.querySelector('.review-card-title');
    if (!title) throw new Error('the row has no title');
    await userEvent.click(title);
    expect(row.textContent).toContain('Bind it.');
    expect(within(row).getByRole('button', { name: 'Edit' })).toBeTruthy();
    expect(
      within(row)
        .getByRole('button', { name: 'Collapse SQL injection' })
        .getAttribute('aria-expanded'),
    ).toBe('true');
  });

  it('Undo puts a decided suggestion back in the queue, undecided', async () => {
    const { fetchMock } = stubApi([draft({ state: 'discarded' })]);
    render(<SessionView session={session} onClosed={() => {}} />);
    await userEvent.click(
      within(await draftItem('auth.js:2')).getByRole('button', { name: 'Expand SQL injection' }),
    );
    await userEvent.click(
      within(await draftItem('auth.js:2')).getByRole('button', { name: 'Undo' }),
    );
    await vi.waitFor(async () =>
      expect((await queueItem('auth.js:2')).textContent).toContain('suggested'),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/drafts/1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ state: 'suggested' }),
      }),
    );
    expect(screen.queryByRole('group', { name: /^Decided/ })).toBeNull();
  });

  it('moves on to the next undecided suggestion, in the queue and the open code, until none are left', async () => {
    stubApi([
      ...runDrafts(),
      draft({
        id: 3,
        findingId: 3,
        severity: 'major',
        file: 'auth.js',
        line: 1,
        body: '**Slow**\n\nN+1.',
      }),
    ]);
    render(<SessionView session={session} onClosed={() => {}} />);
    // Open the blocker's code: the code follows the current draft from here on.
    await userEvent.click(
      within(await queueItem('auth.js:2')).getByRole('button', { name: 'Go to auth.js:2' }),
    );
    expect((await screen.findByTestId('diff-editor')).dataset['reveal']).toBe('2');

    await userEvent.click(
      within(await queueItem('auth.js:2')).getByRole('button', { name: 'Accept' }),
    );
    // Next in queue order: the major on auth.js:1.
    await vi.waitFor(async () =>
      expect((await queueItem('auth.js:1')).getAttribute('aria-current')).toBe('true'),
    );
    expect(document.activeElement).toBe(await queueItem('auth.js:1'));
    expect(screen.getByTestId('diff-editor').dataset['reveal']).toBe('1');

    await userEvent.click(
      within(await queueItem('auth.js:1')).getByRole('button', { name: 'Discard' }),
    );
    await vi.waitFor(async () =>
      expect((await queueItem('README.md')).getAttribute('aria-current')).toBe('true'),
    );
    expect((await screen.findByTestId('code-editor')).dataset['path']).toBe('README.md');

    await userEvent.click(
      within(await queueItem('README.md')).getByRole('button', { name: 'Discard' }),
    );
    expect(await screen.findByText('All suggestions reviewed')).toBeTruthy();
  });

  it('moves on without opening code when none is open', async () => {
    stubApi(runDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    await userEvent.click(
      within(await queueItem('auth.js:2')).getByRole('button', { name: 'Accept' }),
    );
    await vi.waitFor(async () =>
      expect((await queueItem('README.md')).getAttribute('aria-current')).toBe('true'),
    );
    expect(screen.queryByTestId('diff-editor')).toBeNull();
    expect(screen.queryByTestId('code-editor')).toBeNull();
  });

  it('rolls up decided findings in the agent detail view too', async () => {
    stubApi(runDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    await queueItem('auth.js:2');
    const view = await openDetail();
    const blockers = within(view).getByRole('region', { name: 'Blocker findings' });
    await userEvent.click(within(blockers).getByRole('button', { name: 'Accept' }));

    await vi.waitFor(() => expect(blockers.textContent).toContain('accepted'));
    expect(blockers.textContent).toContain('SQL injection');
    expect(blockers.textContent).not.toContain('Bind it.');
    expect(within(blockers).queryByRole('button', { name: 'Edit' })).toBeNull();
    await userEvent.click(within(blockers).getByRole('button', { name: 'Expand SQL injection' }));
    expect(blockers.textContent).toContain('Bind it.');
    expect(within(blockers).getByRole('button', { name: 'Undo' })).toBeTruthy();
  });
});

describe('keyboard in the drafts panel (#41)', () => {
  const threeDrafts = () => [
    ...runDrafts(),
    draft({
      id: 3,
      origin: 'user',
      agentRunId: null,
      findingId: null,
      severity: null,
      state: 'accepted',
      file: 'a.js',
      line: 1,
      body: 'Mine',
    }),
  ];
  const current = () =>
    within(queue())
      .getAllByRole('listitem')
      .find((li) => li.getAttribute('aria-current') === 'true');

  it('j / k step through the drafts, focusing each', async () => {
    stubApi(threeDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    await userEvent.click(within(await queueItem('auth.js:2')).getByRole('heading'));

    await userEvent.keyboard('j');
    expect(current()?.textContent).toContain('README.md');
    expect(document.activeElement).toBe(current());
    await userEvent.keyboard('j');
    expect(current()?.textContent).toContain('Mine');
    await userEvent.keyboard('j'); // stays on the last
    expect(current()?.textContent).toContain('Mine');
    await userEvent.keyboard('k');
    expect(current()?.textContent).toContain('README.md');
  });

  it('a accepts and d discards the current draft, moving on each time', async () => {
    const { fetchMock } = stubApi(threeDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    await userEvent.click(within(await queueItem('auth.js:2')).getByRole('heading'));

    await userEvent.keyboard('a');
    await vi.waitFor(() => expect(current()?.textContent).toContain('README.md'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/drafts/1',
      expect.objectContaining({ body: JSON.stringify({ state: 'accepted' }) }),
    );
    await userEvent.keyboard('d');
    expect(await screen.findByText('All suggestions reviewed')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/1/drafts/2',
      expect.objectContaining({ body: JSON.stringify({ state: 'discarded' }) }),
    );
  });

  it('does nothing while typing, or when the drafts panel doesn’t have focus', async () => {
    const { fetchMock } = stubApi(threeDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    const blocker = await queueItem('auth.js:2');
    await userEvent.click(within(blocker).getByRole('heading'));
    await userEvent.click(within(blocker).getByRole('button', { name: 'Edit' }));
    await userEvent.type(within(blocker).getByRole('textbox', { name: 'Edit draft' }), 'adjk');
    expect(current()?.textContent).toContain('auth.js:2');
    await userEvent.click(within(blocker).getByRole('button', { name: 'Cancel' }));

    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement)) throw new TypeError('nothing is focused');
    focused.blur();
    await userEvent.keyboard('jad');
    expect(current()?.textContent).toContain('auth.js:2');
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringMatching(/drafts\/\d+$/),
      expect.objectContaining({ method: 'PATCH' }),
    );
  });
});

describe('code links toggle the code (#41)', () => {
  it('the file:line chip opens the code, and closes it when clicked again', async () => {
    stubApi(runDrafts());
    render(<SessionView session={session} onClosed={() => {}} />);
    const chip = () => within(queue()).getByRole('button', { name: 'Go to auth.js:2' });
    await queueItem('auth.js:2');
    expect(chip().getAttribute('aria-expanded')).toBe('false');
    expect(chip().title).toBe('Open code');

    await userEvent.click(chip());
    expect(await screen.findByTestId('diff-editor')).toBeTruthy();
    expect(chip().getAttribute('aria-expanded')).toBe('true');
    expect(chip().title).toBe('Close code');

    await userEvent.click(chip());
    await vi.waitFor(() => expect(screen.queryByTestId('diff-editor')).toBeNull());
    expect(chip().getAttribute('aria-expanded')).toBe('false');

    // Another draft's chip switches the code instead of closing it.
    await userEvent.click(chip());
    await userEvent.click(within(queue()).getByRole('button', { name: 'Go to README.md:1–3' }));
    expect((await screen.findByTestId('code-editor')).dataset['path']).toBe('README.md');
  });

  it('a path:line link in a body does the same', async () => {
    stubApi([draft({ body: '**SQL injection**\n\nSee `auth.js:1`.' })]);
    render(<SessionView session={session} onClosed={() => {}} />);
    const link = () => within(queue()).getByRole('button', { name: 'auth.js:1' });
    await queueItem('auth.js:2');

    await userEvent.click(link());
    expect((await screen.findByTestId('diff-editor')).dataset['reveal']).toBe('1');
    expect(link().getAttribute('aria-expanded')).toBe('true');
    await userEvent.click(link());
    await vi.waitFor(() => expect(screen.queryByTestId('diff-editor')).toBeNull());
  });
});
