import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentRun, ChatTurn, Diagram, LineRange } from './api';
import { SessionView } from './SessionView';
import { FakeEventSource } from './testing/fakeEventSource';
import { stubReactFlowGlobals } from './testing/reactFlowGlobals';

// Monaco doesn't run in jsdom: the fakes show what each editor was given.
vi.mock('./DiffEditor', () => ({
  DiffEditor: (p: { path: string; modified: string; revealLine?: number }) => (
    <div data-testid="diff-editor" data-path={p.path} data-reveal-line={p.revealLine}>
      {p.modified}
    </div>
  ),
  CodeEditor: (p: { path: string; content: string; onSelectLines: (r: LineRange) => void }) => (
    <div data-testid="code-editor" data-path={p.path}>
      <pre>{p.content}</pre>
      <button onClick={() => p.onSelectLines({ line: 2, endLine: 3 })}>select lines 2-3</button>
    </div>
  ),
}));

const session = {
  id: 1,
  repo: '/dev/widgets',
  prNumber: 7,
  title: 'Add feature',
  baseSha: 'b'.repeat(40),
  headSha: 'h'.repeat(40),
  worktreePath: '/home/.review-boss/worktrees/widgets-7',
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

const changed = (path: string) => ({
  path,
  oldPath: null,
  status: 'modified',
  additions: 1,
  deletions: 1,
  binary: false,
  hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }],
});
const files = [changed('src/app.ts'), changed('src/routes.ts')];

const graph: Diagram = {
  nodes: [
    // Changed node: two changed files plus one the PR didn't touch.
    {
      id: 'app',
      label: 'App routes',
      kind: 'controller',
      files: ['src/app.ts', 'src/routes.ts', 'src/types.ts'],
      changed: true,
    },
    { id: 'util', label: 'Util', kind: 'service', files: ['src/util.ts'], changed: false },
  ],
  edges: [{ from: 'app', to: 'util' }],
};

const cartographer: AgentRun = {
  id: 4,
  sessionId: 1,
  agentKey: 'cartographer',
  name: 'Cartographer',
  model: 'sonnet',
  status: 'done',
  verdict: 'clean',
  startedAt: '2026-11-28T12:00:00.000Z',
  finishedAt: '2026-11-28T12:01:00.000Z',
  inputTokens: 0,
  freshInputTokens: null,
  cacheReadTokens: null,
  cacheCreationTokens: null,
  numTurns: null,
  outputTokens: 0,
  costUsd: 0,
  summary: null,
  error: null,
  findings: [],
  rulesUsed: [],
  rulesSent: [],
  step: null,
  extraInstructions: null,
};

// The map the diagram GET returns (#63 cases add nodes to it).
let diagram: Diagram;
let expandResult: () => Promise<Response>;
// The list of nodes with a chat thread (#45), and the answer to each chat question.
let chatList: () => Promise<Response>;
let chatAnswer: (init: RequestInit) => Response;
// Each node's stored chat thread, as the thread GET returns it.
let chatThreads: Map<string, ChatTurn[]>;

// The JSON body of a request the UI sent.
const jsonBody = (init: RequestInit | undefined): unknown => {
  if (typeof init?.body !== 'string') throw new TypeError('expected a JSON request body');
  return JSON.parse(init.body);
};

function stubApi() {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions/1/files') return Response.json(files);
    if (url === '/api/sessions/1/diagram')
      return Response.json({
        runId: 4,
        createdAt: '2026-11-28T12:01:00.000Z',
        layout: { positions: {}, layers: {}, groups: {} },
        graph: diagram,
      });
    if (url === '/api/sessions/1/diagram/expand') return expandResult();
    if (url === '/api/sessions/1/diagram/chat' && init?.method === 'POST') return chatAnswer(init);
    if (url === '/api/sessions/1/diagram/chat') return chatList();
    const chatNode = /^\/api\/sessions\/1\/diagram\/chat\/(\w+)$/.exec(url)?.[1];
    if (chatNode !== undefined && init?.method === 'DELETE')
      return new Response(null, { status: 204 });
    if (chatNode !== undefined)
      return Response.json({ turns: chatThreads.get(chatNode) ?? [], headSha: 'h'.repeat(40) });
    if (url.startsWith('/api/sessions/1/diff?path=')) {
      const path = decodeURIComponent(url.split('=', 2)[1] ?? '');
      return Response.json({
        path,
        oldPath: null,
        base: 'old\n',
        head: `head of ${path}\n`,
        binary: false,
      });
    }
    if (url.startsWith('/api/sessions/1/file?path=')) {
      const path = decodeURIComponent(url.split('=', 2)[1] ?? '');
      return Response.json({ path, content: `contents of ${path}\n`, binary: false });
    }
    const method = init?.method ?? 'GET';
    if (url === '/api/sessions/1/drafts' && method === 'POST') {
      const body = jsonBody(init);
      if (typeof body !== 'object' || body === null)
        throw new TypeError('draft body is not an object');
      return Response.json({
        id: 9,
        sessionId: 1,
        origin: 'user',
        agentRunId: null,
        findingId: null,
        state: 'accepted',
        suggestedFix: null,
        anchoredSha: 'h'.repeat(40),
        onDiff: false,
        followUp: null,
        ...body,
      });
    }
    if (url === '/api/sessions/1/drafts') return Response.json([]);
    if (url === '/api/sessions/1/review-threads')
      return Response.json({ threads: [], toAnswer: [], error: null });
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  stubReactFlowGlobals();
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  diagram = graph;
  expandResult = async () => new Response('not found', { status: 404 });
  chatList = async () => Response.json({ nodeIds: [] });
  chatAnswer = () => new Response(`${JSON.stringify({ answer: 'It routes.' })}\n`);
  chatThreads = new Map();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function showDiagram(shown = diagram.nodes[0]?.label ?? '') {
  const fetchMock = stubApi();
  render(<SessionView session={session} onClosed={() => {}} />);
  for (const es of FakeEventSource.instances) es.emit('runs', [cartographer]);
  await screen.findByText(shown, {}, { timeout: 5000 });
  return fetchMock;
}

const openNode = (label: string) =>
  userEvent.click(screen.getByRole('button', { name: `Open ${label}` }));
const codePane = () => screen.getByRole('region', { name: /^Code of / });
// Opens a node's Chat tab from its 💬 and sends a question; returns the code pane.
async function askAbout(label: string, question: string) {
  await userEvent.click(screen.getByRole('button', { name: `Chat about ${label}` }));
  const pane = codePane();
  await userEvent.type(
    await within(pane).findByRole('textbox', { name: `Ask about ${label}` }),
    question,
  );
  await userEvent.click(within(pane).getByRole('button', { name: 'Send' }));
  return pane;
}

describe('diagram click-to-split (spec §7 Interaction)', () => {
  it('opens a changed node as diffs of its changed files, one tab each, next to the diagram', async () => {
    await showDiagram();

    await openNode('App routes');

    const pane = codePane();
    expect(pane.getAttribute('aria-label')).toBe('Code of App routes');
    const tabs = within(pane)
      .getAllByRole('tab')
      .map((t) => t.textContent);
    expect(tabs).toEqual(['src/app.ts', 'src/routes.ts']);
    expect((await within(pane).findByTestId('diff-editor')).dataset['path']).toBe('src/app.ts');
    expect(screen.getByRole('region', { name: 'System diagram' })).toBeTruthy();

    await userEvent.click(within(pane).getByRole('tab', { name: 'src/routes.ts' }));
    await vi.waitFor(() =>
      expect(within(pane).getByTestId('diff-editor').dataset['path']).toBe('src/routes.ts'),
    );
    expect(within(pane).getByTestId('diff-editor').textContent).toBe('head of src/routes.ts\n');
  });

  it('opens an unchanged node read-only, where a comment becomes an off-diff draft', async () => {
    const fetchMock = await showDiagram();

    await openNode('Util');

    const pane = codePane();
    const editor = await within(pane).findByTestId('code-editor');
    expect(editor.dataset['path']).toBe('src/util.ts');
    expect(editor.textContent).toContain('contents of src/util.ts');
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/sessions/1/file?path=${encodeURIComponent('src/util.ts')}`,
      undefined,
    );

    await userEvent.click(within(pane).getByRole('button', { name: 'select lines 2-3' }));
    await userEvent.type(
      within(pane).getByRole('textbox', { name: 'Comment on src/util.ts:2–3' }),
      'Why is this here?',
    );
    await userEvent.click(within(pane).getByRole('button', { name: 'Add comment' }));

    const post = fetchMock.mock.calls.find(
      ([u, i]) => u === '/api/sessions/1/drafts' && i?.method === 'POST',
    );
    if (!post) throw new Error('no draft was posted');
    expect(jsonBody(post[1])).toEqual({
      file: 'src/util.ts',
      line: 2,
      endLine: 3,
      body: 'Why is this here?',
    });
    const item = await within(screen.getByRole('list', { name: 'Draft queue' })).findByRole(
      'listitem',
    );
    expect(item.textContent).toContain('off-diff');
  });

  it('closing the split returns to the full diagram', async () => {
    await showDiagram();
    await openNode('Util');
    await userEvent.click(within(codePane()).getByRole('button', { name: 'Close code view' }));
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: /^Code of / })).toBeNull());
    expect(screen.getByRole('region', { name: 'System diagram' })).toBeTruthy();

    await openNode('Util');
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: /^Code of / })).toBeNull());
  });

  it("opening another node swaps the open pane's files", async () => {
    await showDiagram();
    await openNode('Util');
    await openNode('App routes');
    expect(codePane().getAttribute('aria-label')).toBe('Code of App routes');
    expect(
      within(codePane())
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['src/app.ts', 'src/routes.ts']);
  });

  it('the pane can be resized from its left edge with the keyboard too, and remembers the width', async () => {
    localStorage.removeItem('review-boss.codePaneWidth');
    await showDiagram();
    await openNode('Util');
    const handle = within(codePane()).getByRole('separator', { name: 'Resize code view' });
    handle.focus();
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    const wide = Number(handle.getAttribute('aria-valuenow'));
    await userEvent.keyboard('{ArrowRight}');
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(wide - 32);
    expect(codePane().style.width).toBe(`${wide - 32}px`);
    expect(localStorage.getItem('review-boss.codePaneWidth')).toBe(String(wide - 32));
  });
});

describe('findings on a node (#22)', () => {
  it("the popover's Go to code opens the finding's file at its line, without opening the node", async () => {
    stubApi();
    render(<SessionView session={session} onClosed={() => {}} />);
    const security: AgentRun = {
      ...cartographer,
      id: 5,
      agentKey: 'security',
      name: 'Security',
      verdict: 'blocker',
      findings: [
        {
          id: 31,
          severity: 'major',
          file: 'src/routes.ts',
          line: 42,
          endLine: null,
          title: 'Open redirect',
          body: 'b',
          suggestedFix: null,
        },
      ],
    };
    for (const es of FakeEventSource.instances) es.emit('runs', [cartographer, security]);
    await screen.findByText('App routes', {}, { timeout: 5000 });

    const node = screen.getByText('App routes').closest<HTMLElement>('.react-flow__node');
    if (!node) throw new Error('App routes is not in a diagram node');
    await userEvent.click(within(node).getByRole('button', { name: /1 finding/ }));
    expect(screen.queryByRole('region', { name: /^Code of / })).toBeNull();
    const list = screen.getByRole('list', { name: 'Findings in App routes' });
    await userEvent.click(within(list).getByRole('button', { name: 'Go to code' }));

    const pane = codePane();
    expect(pane.getAttribute('aria-label')).toBe('Code of src/routes.ts');
    const editor = await within(pane).findByTestId('diff-editor');
    expect(editor.dataset['path']).toBe('src/routes.ts');
    expect(editor.dataset['revealLine']).toBe('42');
    expect(screen.queryByRole('list', { name: 'Findings in App routes' })).toBeNull();
  });
});

describe('expanding a node (spec §7)', () => {
  it('shows progress while the neighbours are found, then adds them to the diagram', async () => {
    let resolve!: (r: Response) => void;
    expandResult = () => new Promise((r) => (resolve = r));
    const fetchMock = await showDiagram();

    await userEvent.click(screen.getByRole('button', { name: 'Expand neighbours of Util' }));

    const progress = screen.getByRole('status');
    expect(progress.textContent).toMatch(/Finding neighbours of Util/);
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Expand neighbours of Util' }).disabled,
    ).toBe(true);
    const call = fetchMock.mock.calls.find(([u]) => u === '/api/sessions/1/diagram/expand');
    if (!call) throw new Error('the node was not expanded');
    expect(jsonBody(call[1])).toEqual({ nodeId: 'util' });

    const grown: Diagram = {
      nodes: [
        ...graph.nodes,
        { id: 'cache', label: 'Cache', kind: 'db', files: [], changed: false },
      ],
      edges: [...graph.edges, { from: 'util', to: 'cache' }],
    };
    await act(async () =>
      resolve(
        Response.json({
          runId: 4,
          createdAt: '2026-11-28T12:01:00.000Z',
          layout: { positions: {}, layers: {}, groups: {} },
          graph: grown,
        }),
      ),
    );

    expect(await screen.findByText('Cache', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByText(/Finding neighbours of Util/)).toBeNull();
  });

  it('marks the 💬 of a node the expansion brings back that already has a chat thread', async () => {
    let listed: string[] = [];
    chatList = async () => Response.json({ nodeIds: listed });
    expandResult = async () => {
      listed = ['cache']; // the server lists it once it is on the map again
      return Response.json({
        runId: 4,
        createdAt: '2026-11-28T12:01:00.000Z',
        layout: { positions: {}, layers: {}, groups: {} },
        graph: {
          nodes: [
            ...graph.nodes,
            { id: 'cache', label: 'Cache', kind: 'db', files: [], changed: false },
          ],
          edges: [...graph.edges, { from: 'util', to: 'cache' }],
        },
      });
    };
    await showDiagram();
    await userEvent.click(screen.getByRole('button', { name: 'Expand neighbours of Util' }));
    expect(
      await screen.findByRole(
        'button',
        { name: 'Chat about Cache (has a conversation)' },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
  });

  it('says which node failed to expand and why', async () => {
    expandResult = async () =>
      Response.json({ error: 'Expanding failed: Timed out' }, { status: 502 });
    await showDiagram();

    await userEvent.click(screen.getByRole('button', { name: 'Expand neighbours of Util' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Could not expand Util/);
    expect(alert.textContent).toMatch(/Timed out/);
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Expand neighbours of Util' }).disabled,
    ).toBe(false);
  });
});

describe('chatting about a node (#42)', () => {
  it("💬 opens the node's code with the Chat tab selected, beside its file tabs", async () => {
    await showDiagram();

    await userEvent.click(screen.getByRole('button', { name: 'Chat about App routes' }));

    const pane = codePane();
    expect(pane.getAttribute('aria-label')).toBe('Code of App routes');
    const tabs = within(pane).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['src/app.ts', 'src/routes.ts', 'Chat']);
    expect(within(pane).getByRole('tab', { name: 'Chat' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(await within(pane).findByRole('textbox', { name: 'Ask about App routes' })).toBeTruthy();
    expect(within(pane).queryByTestId('diff-editor')).toBeNull();

    await userEvent.click(within(pane).getByRole('tab', { name: 'src/routes.ts' }));
    expect((await within(pane).findByTestId('diff-editor')).dataset['path']).toBe('src/routes.ts');
    expect(within(pane).queryByRole('textbox', { name: 'Ask about App routes' })).toBeNull();

    await userEvent.click(within(pane).getByRole('tab', { name: 'Chat' }));
    expect(await within(pane).findByRole('textbox', { name: 'Ask about App routes' })).toBeTruthy();
  });

  it('marks the 💬 of each node that has a chat thread', async () => {
    chatList = async () => Response.json({ nodeIds: ['util'] });
    await showDiagram();
    expect(
      await screen.findByRole('button', { name: 'Chat about Util (has a conversation)' }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Chat about App routes' })).toBeTruthy();
  });

  it("marks a node's 💬 after its first answer, and unmarks it after Clear", async () => {
    await showDiagram();
    await userEvent.click(screen.getByRole('button', { name: 'Chat about App routes' }));
    const pane = codePane();
    await userEvent.type(
      await within(pane).findByRole('textbox', { name: 'Ask about App routes' }),
      'What does it do?',
    );
    await userEvent.click(within(pane).getByRole('button', { name: 'Send' }));
    expect(await within(pane).findByText('It routes.')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Chat about App routes (has a conversation)' }),
    ).toBeTruthy();

    await userEvent.click(within(pane).getByRole('button', { name: 'Clear' }));
    expect(await screen.findByRole('button', { name: 'Chat about App routes' })).toBeTruthy();
  });

  it('marks no 💬 when the first question fails', async () => {
    chatAnswer = () => new Response(`${JSON.stringify({ error: 'Timed out' })}\n`);
    await showDiagram();
    const pane = await askAbout('App routes', 'Why?');
    expect((await within(pane).findByRole('alert')).textContent).toMatch('Timed out');
    expect(screen.getByRole('button', { name: 'Chat about App routes' })).toBeTruthy();
  });

  it("keeps a node's new mark when an older list of the nodes with a thread arrives after it", async () => {
    let releaseList!: () => void;
    const listed = new Promise<void>((r) => (releaseList = r));
    chatList = () => listed.then(() => Response.json({ nodeIds: [] }));
    await showDiagram();
    const pane = await askAbout('App routes', 'Why?');
    expect(await within(pane).findByText('It routes.')).toBeTruthy();
    await act(async () => {
      releaseList();
      await listed;
    });
    expect(
      screen.getByRole('button', { name: 'Chat about App routes (has a conversation)' }),
    ).toBeTruthy();
  });

  // #63: a node's 💬 shows that node's file tabs only, whatever was open before.
  const tabNames = () =>
    within(codePane())
      .getAllByRole('tab')
      .map((t) => t.textContent);
  const chatAbout = (label: string) =>
    userEvent.click(screen.getByRole('button', { name: `Chat about ${label}` }));
  // B's 💬 left the pane on B's Chat tab, beside exactly B's file tabs.
  async function expectChatOn(label: string, fileTabs: string[]) {
    const pane = codePane();
    expect(pane.getAttribute('aria-label')).toBe(`Code of ${label}`);
    expect(tabNames()).toEqual([...fileTabs, 'Chat']);
    expect(within(pane).getByRole('tab', { name: 'Chat' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(await within(pane).findByRole('textbox', { name: `Ask about ${label}` })).toBeTruthy();
  }

  it("💬 on another changed node shows only that node's file tabs, and its tab shows its file (#63)", async () => {
    diagram = {
      nodes: [
        {
          id: 'routes',
          label: 'Routes',
          kind: 'controller',
          files: ['src/routes.ts'],
          changed: true,
        },
        {
          id: 'app',
          label: 'App',
          kind: 'service',
          files: ['src/app.ts', 'src/types.ts'],
          changed: true,
        },
      ],
      edges: [{ from: 'routes', to: 'app' }],
    };
    await showDiagram('Routes');
    await openNode('Routes');
    expect(tabNames()).toEqual(['src/routes.ts']);

    await chatAbout('App');

    await expectChatOn('App', ['src/app.ts']);
    await userEvent.click(within(codePane()).getByRole('tab', { name: 'src/app.ts' }));
    const editor = await within(codePane()).findByTestId('diff-editor');
    expect(editor.dataset['path']).toBe('src/app.ts');
    expect(editor.textContent).toBe('head of src/app.ts\n');
  });

  it('💬 on an unchanged node pulled in by Expand shows only its read-only file tabs (#63)', async () => {
    expandResult = async () =>
      Response.json({
        runId: 4,
        createdAt: '2026-11-28T12:01:00.000Z',
        layout: { positions: {}, layers: {}, groups: {} },
        graph: {
          nodes: [
            ...graph.nodes,
            { id: 'cache', label: 'Cache', kind: 'db', files: ['src/cache.ts'], changed: false },
            {
              id: 'store',
              label: 'Store',
              kind: 'db',
              files: ['src/store.ts', 'src/schema.ts'],
              changed: false,
            },
          ],
          edges: [...graph.edges, { from: 'util', to: 'cache' }, { from: 'util', to: 'store' }],
        },
      });
    await showDiagram();
    await userEvent.click(screen.getByRole('button', { name: 'Expand neighbours of Util' }));
    await screen.findByText('Store', {}, { timeout: 5000 });
    await openNode('Cache');
    expect(tabNames()).toEqual(['src/cache.ts']);

    await chatAbout('Store');

    await expectChatOn('Store', ['src/store.ts', 'src/schema.ts']);
    await userEvent.click(within(codePane()).getByRole('tab', { name: 'src/schema.ts' }));
    const editor = await within(codePane()).findByTestId('code-editor');
    expect(editor.dataset['path']).toBe('src/schema.ts');
    expect(editor.textContent).toContain('contents of src/schema.ts');
  });

  it("💬 on B while A's chat is open keeps the Chat tab selected and replaces A's tabs with B's (#63)", async () => {
    await showDiagram();
    await chatAbout('App routes');
    await expectChatOn('App routes', ['src/app.ts', 'src/routes.ts']);

    await chatAbout('Util');
    await expectChatOn('Util', ['src/util.ts']);

    await chatAbout('App routes');
    await expectChatOn('App routes', ['src/app.ts', 'src/routes.ts']);
    await userEvent.click(within(codePane()).getByRole('tab', { name: 'src/routes.ts' }));
    expect((await within(codePane()).findByTestId('diff-editor')).dataset['path']).toBe(
      'src/routes.ts',
    );
  });

  it('💬 on a node with no files, after another node was open, shows only the Chat tab (#63)', async () => {
    diagram = {
      nodes: [
        ...graph.nodes,
        { id: 'queue', label: 'Queue', kind: 'external', files: [], changed: false },
      ],
      edges: [...graph.edges, { from: 'app', to: 'queue' }],
    };
    await showDiagram();
    await openNode('App routes');

    await chatAbout('Queue');

    await expectChatOn('Queue', []);
    expect(within(codePane()).queryByTestId('diff-editor')).toBeNull();
    expect(within(codePane()).queryByTestId('code-editor')).toBeNull();
  });

  it("💬 after a single file was opened from the file list shows only the node's tabs (#63)", async () => {
    await showDiagram();
    const list = await screen.findByRole('list', { name: 'Changed files' });
    await userEvent.click(within(list).getByTitle('src/app.ts'));
    expect(codePane().getAttribute('aria-label')).toBe('Code of src/app.ts');
    expect(tabNames()).toEqual(['src/app.ts']);

    await chatAbout('Util');

    await expectChatOn('Util', ['src/util.ts']);
    await userEvent.click(within(codePane()).getByRole('tab', { name: 'src/util.ts' }));
    expect((await within(codePane()).findByTestId('code-editor')).dataset['path']).toBe(
      'src/util.ts',
    );
  });

  it('clicking the node itself still opens its code, without a Chat tab', async () => {
    await showDiagram();
    await openNode('App routes');
    const pane = codePane();
    expect(within(pane).queryByRole('tab', { name: 'Chat' })).toBeNull();
    expect((await within(pane).findByTestId('diff-editor')).dataset['path']).toBe('src/app.ts');
  });
});

// Each chat question waits until the test answers it; the answer is then stored in the node's
// thread, as the server does. Returns the node's question: its request signal and `answer`.
function heldAnswers() {
  const held = new Map<string, { signal: AbortSignal; answer: (text: string) => void }>();
  chatAnswer = (init) => {
    const body = jsonBody(init);
    if (typeof body !== 'object' || body === null || !('nodeId' in body) || !('message' in body))
      throw new TypeError('expected a chat question');
    if (!init.signal) throw new TypeError('expected a request signal');
    const nodeId = String(body.nodeId);
    const question = String(body.message);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({ start: (c) => (stream = c) }));
    held.set(nodeId, {
      signal: init.signal,
      answer: (text) => {
        const at = '2026-11-30T10:00:00.000Z';
        const head = 'h'.repeat(40);
        chatThreads.set(nodeId, [
          ...(chatThreads.get(nodeId) ?? []),
          { role: 'user', text: question, headSha: head, createdAt: at },
          { role: 'assistant', text, headSha: head, createdAt: at },
        ]);
        stream.enqueue(new TextEncoder().encode(`${JSON.stringify({ answer: text })}\n`));
        stream.close();
      },
    });
    return response;
  };
  return (nodeId: string) => {
    const question = held.get(nodeId);
    if (!question) throw new Error(`no question about ${nodeId}`);
    return question;
  };
}

const answer = (question: { answer: (text: string) => void }, text: string) =>
  act(async () => question.answer(text));
const stopShown = () => within(codePane()).findByRole('button', { name: 'Stop' });

describe('chat turns outlive the Chat tab (integration B1)', () => {
  it('keeps a turn running while a file tab is shown, and shows its answer back on the Chat tab', async () => {
    const asked = heldAnswers();
    await showDiagram();
    const pane = await askAbout('App routes', 'Why?');
    await stopShown();

    await userEvent.click(within(pane).getByRole('tab', { name: 'src/routes.ts' }));
    expect(await within(pane).findByTestId('diff-editor')).toBeTruthy();
    expect(asked('app').signal.aborted).toBe(false);

    await userEvent.click(within(pane).getByRole('tab', { name: 'Chat' }));
    await stopShown();
    expect(within(pane).getByText('Why?')).toBeTruthy();
    expect(within(pane).getByRole('status').textContent).toMatch(/Sending/);

    await answer(asked('app'), 'Because.');
    expect(await within(pane).findByText('Because.')).toBeTruthy();
    expect(within(pane).queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it("keeps node A's turn when node B's chat opens; A's answer marks A and shows when A reopens", async () => {
    const asked = heldAnswers();
    await showDiagram();
    await askAbout('App routes', 'Why?');
    await stopShown();

    await userEvent.click(screen.getByRole('button', { name: 'Chat about Util' }));
    expect(await within(codePane()).findByRole('textbox', { name: 'Ask about Util' })).toBeTruthy();
    expect(asked('app').signal.aborted).toBe(false);

    await answer(asked('app'), 'Because.');
    const mark = await screen.findByRole('button', {
      name: 'Chat about App routes (has a conversation)',
    });
    await userEvent.click(mark);
    expect(await within(codePane()).findByText('Because.')).toBeTruthy();
    expect(within(codePane()).getByText('Why?')).toBeTruthy();
  });

  it("keeps node A's turn when node B is clicked, and shows it still running when A's chat reopens", async () => {
    const asked = heldAnswers();
    await showDiagram();
    await askAbout('App routes', 'Why?');
    await stopShown();

    await openNode('Util');
    expect(await within(codePane()).findByTestId('code-editor')).toBeTruthy();
    expect(asked('app').signal.aborted).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: 'Chat about App routes' }));
    await stopShown();
    expect(within(codePane()).getByText('Why?')).toBeTruthy();
  });

  it('runs turns on two nodes at once, each with its own progress and thread', async () => {
    const asked = heldAnswers();
    await showDiagram();
    await askAbout('App routes', 'About the app?');
    await stopShown();
    await askAbout('Util', 'About util?');
    await stopShown();
    expect(asked('app').signal.aborted).toBe(false);
    expect(asked('util').signal.aborted).toBe(false);
    expect(within(codePane()).queryByText('About the app?')).toBeNull();

    await answer(asked('util'), 'Util answer.');
    expect(await within(codePane()).findByText('Util answer.')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Chat about App routes' }));
    await stopShown();
    expect(within(codePane()).getByText('About the app?')).toBeTruthy();
    expect(within(codePane()).queryByText('Util answer.')).toBeNull();
    await answer(asked('app'), 'App answer.');
    expect(await within(codePane()).findByText('App answer.')).toBeTruthy();
    expect(within(codePane()).queryByText('Util answer.')).toBeNull();
  });

  it("Stop aborts only that node's turn", async () => {
    const asked = heldAnswers();
    await showDiagram();
    await askAbout('App routes', 'About the app?');
    await stopShown();
    await askAbout('Util', 'About util?');
    await userEvent.click(await stopShown());
    expect(asked('util').signal.aborted).toBe(true);
    expect(asked('app').signal.aborted).toBe(false);
  });

  it('leaving the session aborts every running turn', async () => {
    const asked = heldAnswers();
    await showDiagram();
    await askAbout('App routes', 'About the app?');
    await stopShown();
    await askAbout('Util', 'About util?');
    await stopShown();
    cleanup();
    expect(asked('app').signal.aborted).toBe(true);
    expect(asked('util').signal.aborted).toBe(true);
  });
});

// The #49 harness: the viewport and the nodes as React Flow draws them.
// `12px, 3.5px` as numbers.
const px = (s: string) => s.split(',').map((v) => Number(v.trim().replace(/px$/, '')));
// The viewport as drawn: React Flow's `translate(x, y) scale(k)` on its viewport element.
const viewport = () => {
  const t = document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform ?? '';
  const m = /translate\(([^)]*)\) scale\(([^)]*)\)/.exec(t);
  if (!m) throw new Error(`no viewport transform in "${t}"`);
  const [x = 0, y = x] = px(m[1] ?? '');
  return { x, y, k: Number(m[2]), raw: t };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Waits until the viewport (and whatever else `read` shows) has stopped moving, and returns it.
async function settled(read = () => '') {
  let last = '';
  await vi.waitFor(
    () => {
      const now = viewport().raw + read();
      const same = now === last;
      last = now;
      if (!same) throw new Error('still moving');
    },
    { timeout: 3000, interval: 100 },
  );
  return viewport();
}
// Where a node is drawn on the map.
const boxOf = (node: HTMLElement | null, id: string) => {
  const at = /translate\(([^)]*)\)/.exec(node?.style.transform ?? '')?.[1];
  if (!node || at === undefined) throw new Error(`${id} is not drawn`);
  const [left = 0, top = 0] = px(at);
  const [width = 0, height = 0] = px(`${node.style.width}, ${node.style.height}`);
  return { left, top, width, height };
};
const nodeEl = (id: string) =>
  document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`);
// A node's centre on the map, from where it is drawn.
const centreOf = (id: string) => {
  const { left, top, width, height } = boxOf(nodeEl(id), id);
  return { cx: left + width / 2, cy: top + height / 2 };
};
// The diagram on an 800×600 canvas, framed.
async function onCanvas() {
  // A browser's ResizeObserver reports the canvas once when it starts observing: d3 needs that
  // size to animate, and a fit from it must not follow the pan.
  vi.stubGlobal(
    'ResizeObserver',
    class implements ResizeObserver {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(target: Element) {
        const contentRect = DOMRectReadOnly.fromRect({ width: 800, height: 600 });
        const sizes = { target, contentRect, borderBoxSize: [], contentBoxSize: [] };
        queueMicrotask(() => {
          this.cb([{ ...sizes, devicePixelContentBoxSize: [] }], this);
        });
      }
      unobserve() {}
      disconnect() {}
    },
  );
  await showDiagram();
  const renderer = document.querySelector<HTMLElement>('.react-flow__renderer');
  if (!renderer) throw new Error('no React Flow renderer');
  Object.defineProperties(renderer, {
    offsetWidth: { value: 800 },
    offsetHeight: { value: 600 },
  });
  // The fit reads the size of the canvas it frames (the box React Flow fills).
  const box = document.querySelector<HTMLElement>('.diagram-flow');
  if (!box) throw new Error('no diagram canvas');
  Object.defineProperties(box, {
    clientWidth: { value: 800 },
    clientHeight: { value: 600 },
  });
  await act(async () => {
    window.dispatchEvent(new Event('resize'));
  });
  return settled();
}
// The same, with App routes open and framed.
async function openOnCanvas() {
  await onCanvas();
  await openNode('App routes');
  return settled();
}
// Where the viewport is with the node's centre in the canvas's centre at zoom `k`.
const centredOn = (id: string, k: number) => {
  const { cx, cy } = centreOf(id);
  return { x: 400 - cx * k, y: 300 - cy * k };
};

describe('switching the open node (#49)', () => {
  it('pans to the new node at the zoom set by hand, without a second fit', async () => {
    await openOnCanvas();
    // Zoomed in by hand past the zoom a fit on an open node allows (at most 1).
    await userEvent.click(screen.getByRole('button', { name: /zoom in/i }));
    await userEvent.click(screen.getByRole('button', { name: /zoom in/i }));
    const { k } = await settled();
    expect(k).toBeGreaterThan(1);
    const target = centredOn('util', k);

    const start = viewport();
    await openNode('Util');
    // Frames over the pan (two frames' wait, then 300 ms), then where it stops.
    const frames = [start];
    for (let i = 0; i < 25; i++) {
      await sleep(20);
      frames.push(viewport());
    }
    const end = await settled();
    expect(end.x).toBeCloseTo(target.x, 1);
    expect(end.y).toBeCloseTo(target.y, 1);
    // Animated: part way, not there yet; at the same zoom throughout.
    const partWay = (f: typeof start) =>
      Math.abs(f.x - start.x) > 1 && Math.abs(f.x - target.x) > 1;
    expect(frames.some(partWay)).toBe(true);
    expect(frames.map((f) => f.k)).toEqual(frames.map(() => k));
    // No second fit, nor a late one from the canvas's ResizeObserver.
    await sleep(700);
    expect(viewport().raw).toBe(end.raw);
  });

  it('keeps a zoom set by hand below the one a fit on an open node allows', async () => {
    await openOnCanvas();
    for (let i = 0; i < 4; i++)
      await userEvent.click(screen.getByRole('button', { name: /zoom out/i }));
    const { k } = await settled();
    expect(k).toBeLessThan(0.65);

    await openNode('Util');
    const end = await settled();
    expect(end.k).toBe(k);
    expect(end.x).toBeCloseTo(centredOn('util', k).x, 1);
    expect(end.y).toBeCloseTo(centredOn('util', k).y, 1);
    await sleep(700);
    expect(viewport().raw).toBe(end.raw);
  });

  it('a switch during the pan ends on the last node opened, at the same zoom', async () => {
    const { k } = await openOnCanvas();
    await openNode('Util');
    await sleep(120);
    await openNode('App routes');
    const end = await settled();
    expect(end.k).toBe(k);
    expect(end.x).toBeCloseTo(centredOn('app', k).x, 1);
    expect(end.y).toBeCloseTo(centredOn('app', k).y, 1);
  });
});

describe('Expand all / Collapse all re-frame the map (#64)', () => {
  // Two layers; a group of two components inside a top-level group, and a group of controllers.
  const grouped: Diagram = {
    version: 3,
    layers: [
      { id: 'views', label: 'Views' },
      { id: 'controllers', label: 'Controllers' },
    ],
    groups: [
      { id: 'ui', label: 'Parcels UI', layer: 'views' },
      { id: 'page', label: 'Parcels page', layer: 'views', parent: 'ui' },
      { id: 'ctrls', label: 'Parcel controllers', layer: 'controllers' },
    ],
    nodes: [
      {
        id: 'show',
        label: 'Parcel show',
        kind: 'ui',
        layer: 'views',
        group: 'page',
        files: ['src/app.ts'],
        changed: true,
      },
      {
        id: 'table',
        label: 'Parcels table',
        kind: 'ui',
        layer: 'views',
        group: 'page',
        files: ['src/table.ts'],
        changed: false,
      },
      {
        id: 'c1',
        label: 'ParcelController',
        kind: 'controller',
        layer: 'controllers',
        group: 'ctrls',
        files: ['src/routes.ts'],
        changed: true,
      },
      {
        id: 'c2',
        label: 'BulkController',
        kind: 'controller',
        layer: 'controllers',
        group: 'ctrls',
        files: ['src/bulk.ts'],
        changed: false,
      },
    ],
    edges: [
      { from: 'show', to: 'table' },
      { from: 'c1', to: 'show' },
      { from: 'c2', to: 'show' },
    ],
  };
  // The box drawn boxes span on screen, through the viewport.
  const onScreen = (boxes: ReturnType<typeof boxOf>[]) => {
    const { x, y, k } = viewport();
    const left = Math.min(...boxes.map((b) => b.left));
    const top = Math.min(...boxes.map((b) => b.top));
    const right = Math.max(...boxes.map((b) => b.left + b.width));
    const bottom = Math.max(...boxes.map((b) => b.top + b.height));
    return { left: x + left * k, top: y + top * k, right: x + right * k, bottom: y + bottom * k };
  };
  // The map on screen: the box its lanes span.
  const mapOnScreen = () => {
    const lanes = [
      ...document.querySelectorAll<HTMLElement>('.react-flow__node[data-id^="lane:"]'),
    ];
    if (lanes.length === 0) throw new Error('no lanes drawn');
    return onScreen(lanes.map((l) => boxOf(l, 'lane')));
  };
  const press = (name: 'Expand all' | 'Collapse all') =>
    userEvent.click(screen.getByRole('button', { name }));

  // Eight layers, each a group of two: too wide to fit at the zoom floor.
  const wide: Diagram = {
    version: 3,
    layers: Array.from({ length: 8 }, (_, i) => ({ id: `l${i}`, label: `Layer ${i}` })),
    groups: Array.from({ length: 8 }, (_, i) => ({
      id: `g${i}`,
      label: `Group ${i}`,
      layer: `l${i}`,
    })),
    nodes: Array.from({ length: 16 }, (_, i) => ({
      id: `n${i}`,
      label: `Node ${i}`,
      kind: 'service' as const,
      layer: `l${i >> 1}`,
      group: `g${i >> 1}`,
      files: [`src/n${i}.ts`],
      changed: i === 0,
    })),
    edges: Array.from({ length: 15 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
  };
  // Settled: the viewport, and the map in it (the boxes glide to their new places).
  const mapSettled = async () => {
    await settled(() => JSON.stringify(mapOnScreen()));
    return mapOnScreen();
  };
  const expectCentred = (m: { left: number; top: number; right: number; bottom: number }) => {
    expect((m.left + m.right) / 2).toBeCloseTo(400, 0);
    expect((m.top + m.bottom) / 2).toBeCloseTo(300, 0);
  };
  const summaries = () =>
    [...document.querySelectorAll('.diagram-summary-label')].map((l) => l.textContent);
  const groupLabels = () =>
    [...document.querySelectorAll('.diagram-group-label')].map((l) => l.textContent);

  it('with no node open, each press frames the whole map, centred, and keeps the groups as the button set them', async () => {
    diagram = grouped;
    await onCanvas();
    await press('Collapse all');
    expectCentred(await mapSettled());
    expect(summaries()).toEqual(['Parcels UI', 'Parcel controllers']);

    await press('Expand all');
    expectCentred(await mapSettled());
    expect(summaries()).toEqual([]);
    expect(groupLabels()).toEqual(['Parcels UI', 'Parcels page', 'Parcel controllers']);
  });

  it('pins a map too big to fit at the zoom floor top-left; the fit keeps the groups the button opened', async () => {
    diagram = wide;
    await onCanvas();
    await press('Expand all');
    const m = await mapSettled();
    expect(viewport().k).toBeCloseTo(0.45, 5);
    expect(m.left).toBeCloseTo(32, 0);
    expect(m.top).toBeCloseTo(32, 0);
    // At this zoom the level of detail would draw each group as one box: Expand all wins.
    expect(summaries()).toEqual([]);
    expect(groupLabels()).toHaveLength(8);

    await press('Collapse all');
    const c = await mapSettled();
    expect(c.left).toBeCloseTo(32, 0);
    expect(c.top).toBeCloseTo(32, 0);
    expect(summaries()).toHaveLength(8);
  });

  it('re-frames on a press that changes nothing', async () => {
    diagram = grouped;
    await onCanvas();
    await press('Expand all');
    const framed = await mapSettled();
    await userEvent.click(screen.getByRole('button', { name: /zoom in/i }));
    expect(await mapSettled()).not.toEqual(framed);

    await press('Expand all');
    const again = await mapSettled();
    expectCentred(again);
    expect(again.left).toBeCloseTo(framed.left, 0);
    expect(again.right).toBeCloseTo(framed.right, 0);
  });

  // Parcel show open, then zoomed in by hand.
  async function openAndZoomIn() {
    diagram = grouped;
    await onCanvas();
    await openNode('Parcel show');
    await mapSettled();
    await userEvent.click(screen.getByRole('button', { name: /zoom in/i }));
    await mapSettled();
    expect(viewport().k).toBeGreaterThan(1);
  }
  // The boxes `ids` on screen, together.
  const boxesOnScreen = (ids: string[]) => onScreen(ids.map((id) => boxOf(nodeEl(id), id)));

  it('with a node open, frames the open node and its neighbours', async () => {
    await openAndZoomIn();
    await press('Collapse all');
    await mapSettled();
    // Parcel show's group stays open; its controllers are one box.
    expect(summaries()).toEqual(['Parcel controllers']);
    expect(viewport().k).toBeLessThanOrEqual(1);
    expectCentred(boxesOnScreen(['show', 'table', 'group:ctrls']));
  });

  it('with a node open, a press that changes nothing frames it too', async () => {
    await openAndZoomIn();
    await press('Expand all');
    await mapSettled();
    expect(viewport().k).toBeLessThanOrEqual(1);
    expectCentred(boxesOnScreen(['show', 'table', 'c1', 'c2']));
  });
});
