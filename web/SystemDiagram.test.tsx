import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type * as XyFlow from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import type { AgentRun, Diagram, DiagramGroup, Draft, Finding } from './api';
import { type ReviewFocus, ReviewFocusProvider } from './reviewFocus';
import { SystemDiagram } from './SystemDiagram';
import { FakeEventSource } from './testing/fakeEventSource';
import { stubReactFlowGlobals } from './testing/reactFlowGlobals';

// The real React Flow, recording each `nodes` it is given.
const flowNodes: unknown[] = [];
vi.mock('@xyflow/react', async (importOriginal) => {
  const m = await importOriginal<typeof XyFlow>();
  const ReactFlow = (p: Parameters<typeof m.ReactFlow>[0]) => {
    flowNodes.push(p.nodes);
    return <m.ReactFlow {...p} />;
  };
  return { ...m, ReactFlow };
});

// The element around `el` matching `selector`, or the element in the page matching it; the test
// fails if there is none.
const closest = (el: Element, selector: string): HTMLElement => {
  const found = el.closest<HTMLElement>(selector);
  if (!found) throw new Error(`no ${selector} around this <${el.tagName.toLowerCase()}>`);
  return found;
};
const query = (selector: string): Element => {
  const found = document.querySelector(selector);
  if (!found) throw new Error(`no ${selector}`);
  return found;
};
// A drawn edge, by the start of its aria-label ("from → to").
const edgeEl = (name: string): Element => {
  const found = [...document.querySelectorAll('.react-flow__edge')].find((e) =>
    e.getAttribute('aria-label')?.startsWith(name),
  );
  if (!found) throw new Error(`no edge ${name}`);
  return found;
};

// What a review focus provides; the diagram only uses canJump and jumpTo.
const reviewFocus = (over: Partial<ReviewFocus>): ReviewFocus => ({
  current: null,
  code: null,
  reveal: null,
  full: false,
  canJump: () => false,
  select: () => {},
  jumpTo: () => {},
  origin: null,
  follow: () => {},
  explainJump: () => ({ canJump: () => false, jumpTo: () => {} }),
  reopen: null,
  back: () => {},
  reopened: () => {},
  dismissBack: () => {},
  explainStarted: () => {},
  openInCodeView: () => {},
  isShowing: () => false,
  close: () => {},
  next: () => {},
  prev: () => {},
  decide: async () => {},
  open: () => {},
  toggleFull: () => {},
  ...over,
});

const run = (over: Partial<AgentRun>): AgentRun => ({
  id: 4,
  sessionId: 1,
  agentKey: 'cartographer',
  name: 'Cartographer',
  model: 'sonnet',
  status: 'working',
  step: 'slice',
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
  ...over,
});
const security = run({
  id: 3,
  agentKey: 'security',
  name: 'Security',
  status: 'done',
  verdict: 'clean',
});

const graph: Diagram = {
  nodes: [
    {
      id: 'banner',
      label: 'NewCommitsBanner',
      kind: 'ui',
      files: ['web/NewCommitsBanner.tsx'],
      changed: true,
    },
    {
      id: 'app',
      label: 'Fastify routes',
      kind: 'controller',
      files: ['server/app.ts'],
      changed: true,
    },
    { id: 'gh', label: 'GitHub via gh', kind: 'external', files: [], changed: false },
  ],
  edges: [
    {
      from: 'banner',
      to: 'app',
      label: 'GET remote-head',
      why: "The banner polls the API for the PR's remote head.",
    },
    { from: 'app', to: 'gh' },
  ],
};

let fetchMock: Mock<(url: string) => Promise<Response>>;

beforeEach(() => {
  stubReactFlowGlobals();
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/sessions/1/diagram')
      return Response.json({
        runId: 4,
        createdAt: '2026-11-28T12:01:00.000Z',
        layout: { positions: {}, layers: {}, groups: {} },
        graph,
      });
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const events = () => FakeEventSource.at(0);

describe('SystemDiagram', () => {
  it('waits for the session events before saying anything about the diagram', () => {
    render(<SystemDiagram sessionId={1} />);
    expect(events().url).toBe('/api/sessions/1/events');
    expect(screen.getByRole('status').textContent).toMatch(/Loading the system diagram/);
  });

  it('says how to get a diagram when the Cartographer has not run', () => {
    render(<SystemDiagram sessionId={1} />);
    events().emit('runs', [security]);
    expect(screen.getByText('No system diagram yet')).toBeTruthy();
    expect(screen.getByText(/Start review/)).toBeTruthy();
  });

  it('shows the Cartographer step and its elapsed time while it maps the change', () => {
    vi.useFakeTimers({
      now: new Date('2026-11-28T12:01:05.000Z'),
      toFake: ['Date', 'setInterval', 'clearInterval'],
    });
    render(<SystemDiagram sessionId={1} />);
    events().emit('runs', [security, run({ status: 'working' })]);
    const progress = screen.getByRole('status');
    expect(progress.textContent).toMatch(/Mapping the change/);
    expect(progress.textContent).toMatch('1:05');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(progress.textContent).toMatch('1:07');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says when it is building the base architecture map first', () => {
    render(<SystemDiagram sessionId={1} />);
    events().emit('runs', [run({ status: 'working', step: 'base-map' })]);
    expect(screen.getByRole('status').textContent).toMatch(/Building the base architecture map/);
    events().emit('run', run({ status: 'working', step: 'slice' }));
    expect(screen.getByRole('status').textContent).toMatch(/Mapping the change/);
  });

  it('offers Regenerate map once the Cartographer has finished, not while it runs', async () => {
    render(<SystemDiagram sessionId={1} />);
    events().emit('runs', [run({ status: 'working' })]);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Regenerate map/ }).disabled).toBe(
      true,
    );
    events().emit('run', run({ status: 'done', verdict: 'clean' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Regenerate map/ }).disabled).toBe(
      false,
    );
  });

  it('renders the stored diagram once the Cartographer is done, with changed nodes marked', async () => {
    render(<SystemDiagram sessionId={1} />);
    events().emit('runs', [security, run({ status: 'working' })]);
    events().emit('run', run({ status: 'done', verdict: 'clean' }));

    const banner = await screen.findByText('NewCommitsBanner', {}, { timeout: 5000 });
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/1/diagram', undefined);
    const card = (label: string) => closest(screen.getByText(label), '.card');
    expect(closest(banner, '.card').textContent).toMatch(/ui · changed/);
    expect(card('Fastify routes').textContent).toMatch(/controller · changed/);
    expect(card('GitHub via gh').textContent).toMatch('external');
    expect(card('GitHub via gh').textContent).not.toMatch('changed');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows the diagram straight away on resume (Cartographer already done)', async () => {
    render(<SystemDiagram sessionId={1} />);
    events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
    expect(await screen.findByText('Fastify routes', {}, { timeout: 5000 })).toBeTruthy();
  });

  it('shows which step failed when the Cartographer errors', () => {
    render(<SystemDiagram sessionId={1} />);
    events().emit('runs', [
      run({ status: 'error', error: 'Malformed output: edge a -> b refers to a missing node' }),
    ]);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toMatch(/Cartographer failed/);
    expect(alert.textContent).toMatch('edge a -> b refers to a missing node');
    expect(alert.textContent).toMatch(/Retry/);
  });

  it('says so when the stored diagram cannot be loaded', async () => {
    fetchMock.mockImplementation(async () => new Response('boom', { status: 500 }));
    render(<SystemDiagram sessionId={1} />);
    events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not load the diagram/);
  });

  describe('review findings on nodes', () => {
    const finding = (
      id: number,
      severity: Finding['severity'],
      file: string,
      title: string,
    ): Finding => ({
      id,
      severity,
      file,
      line: 12,
      endLine: null,
      title,
      body: 'details',
      suggestedFix: null,
    });
    const cartographer = run({ status: 'done', verdict: 'clean' });
    const reviewed = run({
      id: 5,
      agentKey: 'security',
      name: 'Security',
      status: 'done',
      verdict: 'blocker',
      findings: [
        finding(21, 'major', 'server/app.ts', 'Unvalidated redirect'),
        finding(22, 'nit', 'server/app.ts', 'Typo in log line'),
        finding(23, 'minor', 'server/app.ts', 'Missing rate limit'),
      ],
    });
    const card = (label: string) => closest(screen.getByText(label), '.card');
    // The badges sit beside the card button (no nested buttons), inside the React Flow node.
    const node = (label: string) => closest(screen.getByText(label), '.react-flow__node');
    const discarded = (findingId: number): Draft => ({
      id: 100 + findingId,
      sessionId: 1,
      origin: 'agent',
      agentRunId: 5,
      findingId,
      severity: null,
      agentKey: 'security',
      agentName: 'Security',
      state: 'discarded',
      file: 'server/app.ts',
      line: 12,
      endLine: 12,
      body: 'details',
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
    });

    it("marks a node with its worst severity and a count per severity, keeping 'changed' visible", async () => {
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [cartographer, reviewed]);
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });

      const app = card('Fastify routes');
      expect(app.className).toMatch('sev-major');
      expect(app.textContent).toMatch(/controller · changed/);
      const badges = within(node('Fastify routes')).getByRole('button', { name: /findings/ });
      expect(badges.getAttribute('aria-label')).toBe('3 findings: 1 major, 1 minor, 1 nit');
      expect(card('NewCommitsBanner').className).not.toMatch('sev-');
      expect(
        within(node('NewCommitsBanner')).queryByRole('button', { name: /findings/ }),
      ).toBeNull();
    });

    it('lists the findings from the badges and jumps to their code', async () => {
      const jumpTo = vi.fn();
      const jump = reviewFocus({ canJump: (f: string) => f === 'server/app.ts', jumpTo });
      render(
        <ReviewFocusProvider value={jump}>
          <SystemDiagram sessionId={1} />
        </ReviewFocusProvider>,
      );
      events().emit('runs', [cartographer, reviewed]);
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });

      fireEvent.click(within(node('Fastify routes')).getByRole('button', { name: /findings/ }));
      const list = screen.getByRole('list', { name: 'Findings in Fastify routes' });
      const items = within(list).getAllByRole('listitem');
      expect(items.map((li) => li.textContent)).toEqual([
        expect.stringMatching(/major.*Unvalidated redirect.*Security.*server\/app.ts:12/),
        expect.stringMatching(/minor.*Missing rate limit/),
        expect.stringMatching(/nit.*Typo in log line/),
      ]);
      const [first] = items;
      if (!first) throw new Error('no findings listed');
      fireEvent.click(within(first).getByRole('button', { name: /Go to code/ }));
      expect(jumpTo).toHaveBeenCalledWith('server/app.ts', 12, { findingId: 21 });
    });

    it('keeps its nodes when the page around it re-renders, even with a new review focus', async () => {
      const drafts: Draft[] = [];
      const ui = () => (
        <ReviewFocusProvider value={reviewFocus({ canJump: () => true, jumpTo: vi.fn() })}>
          <SystemDiagram sessionId={1} drafts={drafts} />
        </ReviewFocusProvider>
      );
      const { rerender } = render(ui());
      events().emit('runs', [cartographer, reviewed]);
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });
      const before = flowNodes.length;
      const nodes = flowNodes.at(-1);
      rerender(ui());
      expect(flowNodes.length).toBeGreaterThan(before);
      expect(flowNodes.at(-1)).toBe(nodes);
    });

    it('opens one findings list at a time, closing it on Esc or a click elsewhere', async () => {
      const both = {
        ...reviewed,
        findings: [
          ...reviewed.findings,
          finding(24, 'blocker', 'web/NewCommitsBanner.tsx', 'XSS in banner'),
        ],
      };
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [cartographer, both]);
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });
      const badges = (label: string) =>
        within(node(label)).getByRole('button', { name: /findings?:/ });
      const list = (label: string) => screen.queryByRole('list', { name: `Findings in ${label}` });

      fireEvent.click(badges('Fastify routes'));
      expect(list('Fastify routes')).not.toBeNull();
      fireEvent.click(badges('NewCommitsBanner'));
      expect(list('NewCommitsBanner')).not.toBeNull();
      expect(list('Fastify routes')).toBeNull();
      expect(badges('Fastify routes').getAttribute('aria-expanded')).toBe('false');

      fireEvent.click(badges('NewCommitsBanner'));
      expect(list('NewCommitsBanner')).toBeNull();

      fireEvent.click(badges('Fastify routes'));
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(list('Fastify routes')).toBeNull();

      fireEvent.click(badges('Fastify routes'));
      fireEvent.pointerDown(query('.react-flow__pane'));
      expect(list('Fastify routes')).toBeNull();
    });

    it('leaves Esc to a modal that is open, keeping its findings list (#15)', async () => {
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [cartographer, reviewed]);
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });
      fireEvent.click(within(node('Fastify routes')).getByRole('button', { name: /findings?:/ }));
      const modal = document.createElement('dialog');
      document.body.append(modal);
      modal.showModal(); // e.g. posting the review

      const handled = !fireEvent.keyDown(window, { key: 'Escape' });

      expect(handled).toBe(false); // the modal's Esc
      expect(screen.getByRole('list', { name: 'Findings in Fastify routes' })).toBeTruthy();
      modal.remove();
    });

    it('updates live as reviewers finish and drafts are discarded', async () => {
      const { rerender } = render(<SystemDiagram sessionId={1} drafts={[]} />);
      events().emit('runs', [
        cartographer,
        { ...reviewed, status: 'working', verdict: null, findings: [] },
      ]);
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });
      expect(card('Fastify routes').className).not.toMatch('sev-');

      events().emit('run', reviewed);
      expect(card('Fastify routes').className).toMatch('sev-major');

      rerender(<SystemDiagram sessionId={1} drafts={[discarded(21)]} />);
      expect(card('Fastify routes').className).toMatch('sev-minor');
    });

    it('shows a legend for the severity colours', async () => {
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [cartographer, reviewed]);
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });
      const legend = screen.getByRole('list', { name: 'Legend' });
      expect(legend.textContent).toMatch(/changed.*blocker.*major.*minor.*nit/);
    });
  });

  describe("lanes, groups and the user's layout (#23)", () => {
    const layered: Diagram = {
      layers: [
        { id: 'views', label: 'Views' },
        { id: 'controllers', label: 'Controllers' },
        { id: 'services', label: 'Services' },
      ],
      groups: [{ id: 'fdn', label: 'FDN page', layer: 'views' }],
      nodes: [
        {
          id: 'fdn-show',
          label: 'FDN show',
          kind: 'ui',
          layer: 'views',
          group: 'fdn',
          files: ['app/views/fdn/show.html.erb'],
          changed: true,
        },
        {
          id: 'fdn-chart',
          label: 'FDN chart',
          kind: 'ui',
          layer: 'views',
          group: 'fdn',
          files: ['app/components/fdn_chart.rb'],
          changed: false,
        },
        {
          id: 'fdn-ctrl',
          label: 'FdnController',
          kind: 'controller',
          layer: 'controllers',
          files: ['app/controllers/fdn_controller.rb'],
          changed: true,
        },
        {
          id: 'fdn-calc',
          label: 'Fdn::Calculator',
          kind: 'service',
          layer: 'services',
          files: ['app/services/fdn/calculator.rb'],
          changed: false,
        },
      ],
      edges: [
        { from: 'fdn-show', to: 'fdn-ctrl' },
        { from: 'fdn-ctrl', to: 'fdn-calc' },
      ],
    };
    const serve = (g: Diagram, layout?: object) =>
      fetchMock.mockImplementation(async (url: string) => {
        if (url === '/api/sessions/1/diagram/layout') return new Response(null, { status: 204 });
        if (url === '/api/sessions/1/diagram')
          return Response.json({
            runId: 4,
            createdAt: '2026-11-28T12:01:00.000Z',
            graph: g,
            layout: layout ?? { positions: {}, layers: {}, groups: {} },
          });
        return new Response('not found', { status: 404 });
      });
    const laneLabels = () =>
      [...document.querySelectorAll('.diagram-lane-label')].map((l) => l.textContent);

    it('draws the layers as labelled lanes, left to right, and groups as labelled boxes', async () => {
      serve(layered);
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
      await screen.findByText('FDN show', {}, { timeout: 5000 });
      expect(laneLabels()).toEqual(['Views', 'Controllers', 'Services']);
      expect(
        [...document.querySelectorAll('.diagram-group-label')].map((l) => l.textContent),
      ).toEqual(['FDN page']);
      // Every lane after the first starts with a dashed separator.
      expect(document.querySelectorAll('.diagram-lane.separated')).toHaveLength(2);
    });

    it('lays out a map stored before lanes existed in lanes by kind', async () => {
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });
      expect(laneLabels()).toEqual(['UI', 'Controllers', 'External']);
    });

    const resetLayout = () => screen.getByRole('button', { name: /Reset layout/ });
    const nothingMoved = 'Drag boxes to rearrange the map. This puts them back.';

    it('shows Reset layout disabled, saying what it does, before any box was moved (#65)', async () => {
      serve(layered);
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
      await screen.findByText('FDN show', {}, { timeout: 5000 });
      expect(resetLayout()).toHaveProperty('disabled', true);
      expect(resetLayout()).toHaveProperty('title', nothingMoved);
    });

    it('enables Reset layout once nodes were moved, and pressing it clears the saved layout', async () => {
      serve(layered, { positions: { 'fdn-calc': { x: 900, y: 300 } }, layers: {}, groups: {} });
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
      await screen.findByText('FDN show', {}, { timeout: 5000 });
      expect(resetLayout()).toHaveProperty('disabled', false);
      expect(resetLayout()).toHaveProperty(
        'title',
        'Forget the boxes you moved and lay the map out again',
      );
      fireEvent.click(resetLayout());
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/sessions/1/diagram/layout',
        expect.objectContaining({ method: 'DELETE' }),
      );
      await vi.waitFor(() => expect(resetLayout()).toHaveProperty('title', nothingMoved));
      expect(resetLayout()).toHaveProperty('disabled', true);
    });

    it('offers no Reset layout without a map: none drawn yet, or nothing to map (#65)', async () => {
      serve({ nodes: [], edges: [] });
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [run({ status: 'working' })]);
      expect(screen.queryByRole('button', { name: /Reset layout/ })).toBeNull();
      events().emit('run', run({ status: 'done', verdict: 'clean' }));
      await screen.findByText('Nothing to map', {}, { timeout: 5000 });
      expect(screen.queryByRole('button', { name: /Reset layout/ })).toBeNull();
    });

    it('offers no Reset layout while the Cartographer re-runs and no map is drawn (#65)', async () => {
      serve(layered);
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
      await screen.findByText('FDN show', {}, { timeout: 5000 });
      events().emit('run', run({ status: 'working' }));
      expect(screen.queryByText('FDN show')).toBeNull();
      expect(screen.queryByRole('button', { name: /Reset layout/ })).toBeNull();
    });

    it('keeps Reset layout disabled, saying what it forgets, while a reset runs (#65)', async () => {
      serve(layered, { positions: { 'fdn-calc': { x: 900, y: 300 } }, layers: {}, groups: {} });
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
      await screen.findByText('FDN show', {}, { timeout: 5000 });
      fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
      fireEvent.click(resetLayout());
      await vi.waitFor(() => expect(resetLayout()).toHaveProperty('disabled', true));
      expect(resetLayout()).toHaveProperty(
        'title',
        'Forget the boxes you moved and lay the map out again',
      );
    });

    it('says so when the layout cannot be reset', async () => {
      serve(layered, { positions: { 'fdn-calc': { x: 900, y: 300 } }, layers: {}, groups: {} });
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
      await screen.findByText('FDN show', {}, { timeout: 5000 });
      fetchMock.mockImplementation(async () =>
        Response.json({ error: 'disk full' }, { status: 500 }),
      );
      fireEvent.click(screen.getByRole('button', { name: /Reset layout/ }));
      expect((await screen.findByRole('alert')).textContent).toMatch(
        /Could not reset the layout: disk full/,
      );
      expect(screen.getByRole('button', { name: /Reset layout/ })).toBeTruthy();
    });
    // Dragging itself (React Flow's d3-drag) doesn't run in jsdom: the drop rules are tested in
    // diagramLayout.test.tsx, saving a drop in mapView.test.tsx, and the drag was checked in headless Chromium.
  });

  describe('reading the map: stale maps, focus and why (#28)', () => {
    const done = () => events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
    const serve = (body: object) =>
      fetchMock.mockImplementation(async (url: string) => {
        if (url === '/api/sessions/1/diagram')
          return Response.json({
            runId: 4,
            createdAt: '2026-11-28T12:01:00.000Z',
            layout: { positions: {}, layers: {}, groups: {} },
            graph,
            ...body,
          });
        if (url === '/api/sessions/1/agents/cartographer/run') return Response.json({});
        return new Response('not found', { status: 404 });
      });
    const flowNode = (label: string) => closest(screen.getByText(label), '.react-flow__node');
    const dimmed = () =>
      [...document.querySelectorAll('.react-flow__node-component.dimmed')].map(
        (n) => n.querySelector('.card-label')?.textContent,
      );

    it('offers one-click Regenerate on a map that predates layers and groups', async () => {
      serve({ stale: true });
      render(<SystemDiagram sessionId={1} />);
      done();
      const banner = await screen.findByText(
        /This map predates layers and groups/,
        {},
        { timeout: 5000 },
      );
      // Only the notice's button shows; the toolbar's Regenerate map is hidden while the notice is up.
      expect(screen.getAllByRole('button', { name: /Regenerate/ })).toHaveLength(1);
      fireEvent.click(
        within(closest(banner, '[role=status]')).getByRole('button', {
          name: /Regenerate/,
        }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/sessions/1/agents/cartographer/run',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ regenerateBaseMap: true }),
        }),
      );
    });

    it('says an older layered map was drawn by an older Cartographer; no banner on a current map', async () => {
      serve({
        stale: true,
        graph: {
          ...graph,
          layers: [{ id: 'all', label: 'All' }],
          nodes: graph.nodes.map((n) => ({ ...n, layer: 'all' })),
        },
      });
      render(<SystemDiagram sessionId={1} />);
      done();
      await screen.findByText(/drawn by an older Cartographer/, {}, { timeout: 5000 });
      cleanup();
      FakeEventSource.instances = [];
      serve({ stale: false });
      render(<SystemDiagram sessionId={1} />);
      done();
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });
      expect(screen.queryByText(/This map predates|older Cartographer/)).toBeNull();
    });

    it('hovering a node highlights it and its neighbours and dims the rest; the open node stays focused', async () => {
      const { rerender } = render(<SystemDiagram sessionId={1} />);
      done();
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });
      expect(dimmed()).toEqual([]);

      fireEvent.mouseEnter(flowNode('NewCommitsBanner'));
      expect(dimmed()).toEqual(['GitHub via gh']);
      expect(edgeEl('banner → app').getAttribute('class')).toMatch('focus-out');
      expect(edgeEl('app → gh').getAttribute('class')).toMatch('dimmed');
      fireEvent.mouseLeave(flowNode('NewCommitsBanner'));
      expect(dimmed()).toEqual([]);

      rerender(<SystemDiagram sessionId={1} openNodeId="gh" />);
      expect(dimmed()).toEqual(['NewCommitsBanner']);
      expect(edgeEl('app → gh').getAttribute('class')).toMatch('focus-in');
    });

    it('hovering or clicking a link shows its label, why and the files at both ends', async () => {
      render(<SystemDiagram sessionId={1} />);
      done();
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });

      fireEvent.mouseEnter(edgeEl('banner → app'));
      const tip = screen.getByRole('tooltip');
      expect(tip.textContent).toMatch(/GET remote-head/);
      expect(tip.textContent).toMatch(/The banner polls the API for the PR's remote head\./);
      expect(tip.textContent).toMatch(
        /NewCommitsBanner.*web\/NewCommitsBanner\.tsx.*Fastify routes.*server\/app\.ts/,
      );
      fireEvent.mouseLeave(edgeEl('banner → app'));
      expect(screen.queryByRole('tooltip')).toBeNull();

      // A click pins it until Esc or a click elsewhere.
      fireEvent.click(edgeEl('banner → app'));
      fireEvent.mouseLeave(edgeEl('banner → app'));
      expect(screen.getByRole('tooltip')).toBeTruthy();
      expect(edgeEl('banner → app').getAttribute('class')).toMatch('tipped');
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('tooltip')).toBeNull();
      fireEvent.click(edgeEl('app → gh'));
      expect(screen.getByRole('tooltip').textContent).toMatch(
        /Fastify routes.*GitHub via gh.*No files in this repo/,
      );
      fireEvent.pointerDown(query('.react-flow__pane'));
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('one popover at a time: a pinned link closes the findings list and the other way round', async () => {
      const finding: Finding = {
        id: 31,
        severity: 'major',
        file: 'server/app.ts',
        line: 3,
        endLine: null,
        title: 'Open redirect',
        body: '',
        suggestedFix: null,
      };
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [
        run({ status: 'done', verdict: 'clean' }),
        run({
          id: 5,
          agentKey: 'security',
          name: 'Security',
          status: 'done',
          verdict: 'blocker',
          findings: [finding],
        }),
      ]);
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });
      const badges = within(flowNode('Fastify routes')).getByRole('button', { name: /finding/ });

      fireEvent.click(edgeEl('banner → app'));
      fireEvent.pointerDown(badges);
      fireEvent.click(badges);
      expect(screen.getByRole('list', { name: 'Findings in Fastify routes' })).toBeTruthy();
      expect(screen.queryByRole('tooltip')).toBeNull();

      fireEvent.pointerDown(edgeEl('banner → app'));
      fireEvent.click(edgeEl('banner → app'));
      expect(screen.getByRole('tooltip')).toBeTruthy();
      expect(screen.queryByRole('list', { name: 'Findings in Fastify routes' })).toBeNull();
    });

    it('the legend explains arrows and focus', async () => {
      render(<SystemDiagram sessionId={1} />);
      done();
      await screen.findByText('Fastify routes', {}, { timeout: 5000 });
      expect(screen.getByRole('list', { name: 'Legend' }).textContent).toMatch(
        /Hover or select a box to trace its links/,
      );
    });
  });

  describe('nested groups and level of detail (#35)', () => {
    // Logistics UI > FDN page (two components); FDN controllers; a service on its own.
    const groups: DiagramGroup[] = [
      { id: 'logistics', label: 'Logistics UI', layer: 'views' },
      { id: 'fdn', label: 'FDN page', layer: 'views', parent: 'logistics' },
      { id: 'ctrls', label: 'FDN controllers', layer: 'controllers' },
    ];
    const nested: Diagram = {
      version: 3,
      layers: [
        { id: 'views', label: 'Views' },
        { id: 'controllers', label: 'Controllers' },
      ],
      groups,
      nodes: [
        {
          id: 'show',
          label: 'FDN show',
          kind: 'ui',
          layer: 'views',
          group: 'fdn',
          files: ['app/views/fdn/show.rb'],
          changed: true,
        },
        {
          id: 'table',
          label: 'Parcels table',
          kind: 'ui',
          layer: 'views',
          group: 'fdn',
          files: ['app/components/parcels.rb'],
          changed: false,
        },
        {
          id: 'c1',
          label: 'FdnController',
          kind: 'controller',
          layer: 'controllers',
          group: 'ctrls',
          files: ['app/controllers/fdn.rb'],
          changed: true,
        },
        {
          id: 'c2',
          label: 'CustomerFdnController',
          kind: 'controller',
          layer: 'controllers',
          group: 'ctrls',
          files: ['app/controllers/p_fdn.rb'],
          changed: false,
        },
      ],
      edges: [
        { from: 'show', to: 'table', label: 'renders' },
        { from: 'c1', to: 'show', label: 'renders', why: 'The controller renders the show page.' },
        { from: 'c2', to: 'show', label: 'renders' },
      ],
    };
    const show = async (body: object = {}) => {
      fetchMock.mockImplementation(async (url: string) =>
        url === '/api/sessions/1/diagram'
          ? Response.json({
              runId: 4,
              createdAt: '2026-11-28T12:01:00.000Z',
              layout: { positions: {}, layers: {}, groups: {} },
              graph: nested,
              ...body,
            })
          : new Response('not found', { status: 404 }),
      );
      render(<SystemDiagram sessionId={1} />);
      events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
      await screen.findByText('FDN show', {}, { timeout: 5000 });
    };
    const summaries = () =>
      [...document.querySelectorAll('.diagram-summary-label')].map((l) => l.textContent);
    const groupLabels = () =>
      [...document.querySelectorAll('.diagram-group-label')].map((l) => l.textContent);

    it('draws sub-groups inside their group; Collapse all shows each top-level group as one box with its count and changes', async () => {
      await show();
      expect(groupLabels()).toEqual(['Logistics UI', 'FDN page', 'FDN controllers']);
      fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
      expect(summaries()).toEqual(['Logistics UI', 'FDN controllers']);
      expect(screen.queryByText('FDN show')).toBeNull();
      expect(screen.getByRole('button', { name: 'Expand Logistics UI' }).textContent).toMatch(
        /2 components · 1 changed/,
      );
      // The two controllers' links into the page are one link between the boxes, listing both.
      const joined = edgeEl('group:ctrls → group:logistics');
      fireEvent.mouseEnter(joined);
      const tip = screen.getByRole('tooltip');
      expect(tip.textContent).toMatch(/2 links/);
      expect(within(tip).getByRole('list', { name: 'Links' }).textContent).toMatch(
        /FdnController → FDN show: renders.*The controller renders the show page\..*CustomerFdnController → FDN show/,
      );
    });

    it('opens a collapsed group on click (outer level first), collapses an open one, and Expand all opens everything', async () => {
      await show();
      fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
      fireEvent.click(screen.getByRole('button', { name: 'Expand Logistics UI' }));
      expect(groupLabels()).toEqual(['Logistics UI']);
      expect(summaries()).toEqual(['FDN page', 'FDN controllers']);
      fireEvent.click(screen.getByRole('button', { name: 'Expand FDN page' }));
      expect(screen.getByText('FDN show')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Collapse FDN page' }));
      expect(screen.queryByText('FDN show')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
      expect(summaries()).toEqual([]);
      expect(screen.getByText('CustomerFdnController')).toBeTruthy();
    });

    it('keeps the open node visible: the groups around it never collapse', async () => {
      fetchMock.mockImplementation(async (url: string) =>
        url === '/api/sessions/1/diagram'
          ? Response.json({
              runId: 4,
              createdAt: '2026-11-28T12:01:00.000Z',
              layout: { positions: {}, layers: {}, groups: {} },
              graph: nested,
            })
          : new Response('not found', { status: 404 }),
      );
      render(<SystemDiagram sessionId={1} openNodeId="table" />);
      events().emit('runs', [run({ status: 'done', verdict: 'clean' })]);
      await screen.findByText('Parcels table', {}, { timeout: 5000 });
      fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
      expect(screen.getByText('Parcels table')).toBeTruthy();
      expect(summaries()).toEqual(['FDN controllers']);
    });

    it('asks to regenerate a map drawn before nested groups', async () => {
      await show({
        stale: true,
        graph: { ...nested, version: 2, groups: groups.map(({ parent: _p, ...g }) => g) },
      });
      expect(screen.getByText(/no high-level groups/)).toBeTruthy();
    });
  });
});
