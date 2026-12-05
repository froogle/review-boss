import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentRun, Diagram, Draft } from './api';
import { SessionView } from './SessionView';
import { FakeEventSource } from './testing/fakeEventSource';
import { FakeGeometry } from './testing/fakeGeometry';
import { stubReactFlowGlobals } from './testing/reactFlowGlobals';

const LINE = 20;
let geometry: FakeGeometry;

// Monaco doesn't run in jsdom: the fake shows what it was given, lets the test click a line, and
// hands up its geometry on mount as the real editor does. Its "Follow" buttons stand in for a
// reference clicked in an explanation of lines 10-12 (#68), and it shows a reopen asked of it.
vi.mock('./DiffEditor', async () => {
  const { useLayoutEffect } = await import('react');
  const { useReviewFocus } = await import('./reviewFocus');
  const Fake = (p: {
    path: string;
    revealLine?: number;
    currentDraftId?: number | null;
    onGeometry?: (g: FakeGeometry | null) => void;
    onSelectDraft?: (id: number) => void;
    drafts: Draft[];
  }) => {
    useLayoutEffect(() => {
      p.onGeometry?.(geometry);
      return () => p.onGeometry?.(null);
      // eslint-disable-next-line react-hooks/exhaustive-deps -- like the real editor, hands up its geometry once on mount
    }, []);
    const focus = useReviewFocus();
    const reopen = focus?.reopen?.path === p.path ? focus.reopen.range : null;
    const follow = (file: string, line: number) =>
      focus
        ?.explainJump(() => ({
          path: p.path,
          range: { line: 10, endLine: 12 },
          selection: { startLineNumber: 10, startColumn: 1, endLineNumber: 12, endColumn: 4 },
          scroll: { line: 5, offset: 0 },
        }))
        .jumpTo(file, line);
    return (
      <div
        data-testid="editor"
        data-path={p.path}
        data-reveal={p.revealLine ?? ''}
        data-current={p.currentDraftId ?? ''}
        data-reopen={reopen ? `${reopen.line}-${reopen.endLine}` : ''}
      >
        <button onClick={() => follow('README.md', 5)}>Follow to README.md:5</button>
        <button onClick={() => follow(p.path, 40)}>Follow within the file</button>
        {p.drafts.map((d) => (
          <button key={d.id} onClick={() => p.onSelectDraft?.(d.id)}>
            line {d.line}
          </button>
        ))}
      </div>
    );
  };
  return { DiffEditor: Fake, CodeEditor: Fake };
});

const scrolled = vi.fn();
beforeAll(() => {
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled(this);
  };
});

beforeEach(() => {
  stubReactFlowGlobals();
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  scrolled.mockClear();
  geometry = new FakeGeometry(100, LINE);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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
  hunks: [{ oldStart: 1, oldLines: 50, newStart: 1, newLines: 50 }],
});
const files = [changed('src/app.ts'), changed('src/routes.ts')];

const graph: Diagram = {
  nodes: [
    {
      id: 'app',
      label: 'App routes',
      kind: 'controller',
      files: ['src/app.ts', 'src/routes.ts'],
      changed: true,
    },
  ],
  edges: [],
};

const finding = (id: number, file: string, line: number, title: string) => ({
  id,
  severity: 'major' as const,
  file,
  line,
  endLine: null,
  title,
  body: 'Body.',
  suggestedFix: null,
});
const security: AgentRun = {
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
  inputTokens: 0,
  freshInputTokens: null,
  cacheReadTokens: null,
  cacheCreationTokens: null,
  numTurns: null,
  outputTokens: 0,
  costUsd: 0,
  summary: null,
  error: null,
  extraInstructions: null,
  rulesUsed: [],
  rulesSent: [],
  findings: [
    finding(11, 'src/app.ts', 10, 'Open redirect'),
    finding(12, 'src/app.ts', 40, 'Missing rate limit'),
  ],
};
const cartographer: AgentRun = {
  ...security,
  id: 4,
  agentKey: 'cartographer',
  name: 'Cartographer',
  verdict: 'clean',
  findings: [],
};

const draft = (over: Partial<Draft>): Draft => ({
  id: 1,
  sessionId: 1,
  origin: 'agent',
  agentRunId: 5,
  findingId: null,
  severity: 'major',
  agentKey: 'security',
  agentName: 'Security',
  state: 'suggested',
  file: 'src/app.ts',
  line: 1,
  endLine: 1,
  body: '**Title**\n\nBody.',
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
const drafts = [
  draft({ id: 1, findingId: 11, line: 10, endLine: 12, body: '**Open redirect**\n\nBody.' }),
  draft({ id: 2, findingId: 12, line: 40, endLine: 40, body: '**Missing rate limit**\n\nBody.' }),
  draft({
    id: 3,
    origin: 'user',
    agentRunId: null,
    severity: null,
    agentKey: null,
    agentName: null,
    line: 11,
    endLine: 11,
    body: 'Rename this',
    state: 'accepted',
  }),
  // Off-diff, past the end of the file as shown: listed at the top of the margin.
  draft({
    id: 4,
    findingId: null,
    line: 500,
    endLine: 500,
    body: '**Gone line**\n\nBody.',
    onDiff: false,
  }),
  draft({ id: 5, file: 'src/routes.ts', line: 3, endLine: 3, body: '**In routes**\n\nBody.' }),
];

function stubApi(initial = drafts) {
  const stored = initial.map((d) => ({ ...d }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const patch = /^\/api\/sessions\/1\/drafts\/(\d+)$/.exec(url);
      if (patch && init?.method === 'PATCH') {
        const d = stored.find((x) => x.id === Number(patch[1]));
        if (!d || typeof init.body !== 'string') throw new Error(`unexpected PATCH ${url}`);
        Object.assign(d, JSON.parse(init.body));
        return Response.json(d);
      }
      if (url === '/api/sessions/1/files') return Response.json(files);
      if (url === '/api/sessions/1/diagram')
        return Response.json({
          runId: 4,
          createdAt: '2026-11-28T12:01:00.000Z',
          layout: { positions: {}, layers: {}, groups: {} },
          graph,
        });
      if (url.startsWith('/api/sessions/1/diff?path=')) {
        const [, encoded = ''] = url.split('=', 2);
        const path = decodeURIComponent(encoded);
        return Response.json({ path, oldPath: null, base: 'old\n', head: 'new\n', binary: false });
      }
      if (url === '/api/sessions/1/drafts') return Response.json(stored);
      if (url === '/api/sessions/1/review-threads')
        return Response.json({ threads: [], toAnswer: [], error: null });
      return new Response('not found', { status: 404 });
    }),
  );
}

async function show(initial = drafts) {
  stubApi(initial);
  render(<SessionView session={session} onClosed={() => {}} />);
  for (const es of FakeEventSource.instances) es.emit('runs', [cartographer, security]);
  await screen.findByText('App routes', {}, { timeout: 5000 });
  await within(queue()).findByText('Open redirect');
}

const queue = () => screen.getByRole('list', { name: 'Draft queue' });
// The card (`li`, or the detail view's `article`) that holds `title` within `container`.
function cardIn(container: HTMLElement, title: string, selector = 'li') {
  const card = within(container).getByText(title).closest<HTMLElement>(selector);
  if (!card) throw new Error(`"${title}" is not in a ${selector}`);
  return card;
}
const queueCard = (title: string) => cardIn(queue(), title);
const editorEl = () => screen.findByTestId('editor');

describe('suppressed drafts (#22)', () => {
  it('leaves a suppressed finding off the diagram, the queue and the code margin', async () => {
    await show(
      drafts.map((d) =>
        d.id === 2 ? { ...d, state: 'suppressed' as const, duplicateOfThreadId: '11' } : d,
      ),
    );

    // One finding left on the node.
    fireEvent.click(screen.getByRole('button', { name: '1 finding: 1 major' }));
    const listed = within(
      screen.getByRole('list', { name: 'Findings in App routes' }),
    ).getAllByRole('listitem');
    expect(listed.map((li) => li.textContent).join('\n')).not.toContain('Missing rate limit');
    expect(within(queue()).queryByText('Missing rate limit')).toBeNull();
    await enterCodeView();
    await editorEl();
    expect(within(margin()).queryByText('Missing rate limit')).toBeNull();
  });
});

describe('selection sync', () => {
  it('Go to code on a diagram finding makes its draft current: the queue scrolls to it and the code reveals it', async () => {
    await show();

    fireEvent.click(screen.getByRole('button', { name: /findings/ }));
    const items = within(screen.getByRole('list', { name: 'Findings in App routes' })).getAllByRole(
      'listitem',
    );
    const item = items.find((li) => li.textContent.includes('Missing rate limit'));
    if (!item) throw new Error('no finding "Missing rate limit"');
    fireEvent.click(within(item).getByRole('button', { name: 'Go to code' }));

    const card = queueCard('Missing rate limit');
    expect(card.getAttribute('aria-current')).toBe('true');
    expect(queueCard('Open redirect').getAttribute('aria-current')).toBeNull();
    expect(scrolled).toHaveBeenCalledWith(card);
    const ed = await editorEl();
    expect(ed.dataset['path']).toBe('src/app.ts');
    expect(ed.dataset['reveal']).toBe('40');
    expect(ed.dataset['current']).toBe('2');
  });

  it('clicking a draft card makes it current and opens its lines', async () => {
    await show();

    await userEvent.click(within(queueCard('In routes')).getByRole('heading'));

    expect(queueCard('In routes').getAttribute('aria-current')).toBe('true');
    const ed = await editorEl();
    expect(ed.dataset['path']).toBe('src/routes.ts');
    expect(ed.dataset['reveal']).toBe('3');
    expect(ed.dataset['current']).toBe('5');
  });

  it('clicking a draft’s line in the code makes it current in the queue', async () => {
    await show();
    await userEvent.click(within(queueCard('Open redirect')).getByRole('heading'));
    await editorEl();

    await userEvent.click(screen.getByRole('button', { name: 'line 40' }));

    expect(queueCard('Missing rate limit').getAttribute('aria-current')).toBe('true');
    expect(scrolled).toHaveBeenLastCalledWith(queueCard('Missing rate limit'));
    expect((await editorEl()).dataset['current']).toBe('2');
  });
});

const margin = () => screen.getByRole('list', { name: 'Drafts by line' });
const marginCard = (title: string) => cardIn(margin(), title);
const offset = (el: HTMLElement) => {
  const translate = /translateY\((-?[\d.]+)px\)/.exec(el.style.transform);
  if (!translate) throw new Error(`card is not translated: ${el.style.transform}`);
  return Number(translate[1]);
};
const enterCodeView = () => userEvent.click(screen.getByRole('button', { name: 'Code view' }));

describe('full-screen code view', () => {
  it('toggles from the header: the code takes the main area and the diagram is hidden', async () => {
    await show();

    await enterCodeView();

    expect(screen.getByRole('button', { name: 'Code view' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.getByRole('main').className).toContain('full');
    expect((await editorEl()).dataset['path']).toBe('src/app.ts');
    expect(screen.queryByRole('separator', { name: 'Resize code view' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Code view' }));
    expect(screen.getByRole('main').className).not.toContain('full');
    expect(screen.getByRole('region', { name: /^Code of / })).toBeTruthy(); // back to the split
  });

  it('hides the drafts panel while in the code view and brings it back on the way out', async () => {
    await show();
    const panel = () => screen.queryByRole('complementary', { name: 'Drafts' });
    const toggle = () => screen.getByRole('button', { name: /^Drafts/ });
    expect(panel()).toBeTruthy();

    await enterCodeView();
    expect(panel()).toBeNull();
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    // The header toggle still works inside the code view.
    await userEvent.click(toggle());
    expect(panel()).toBeTruthy();
    await userEvent.click(toggle());

    await userEvent.click(screen.getByRole('button', { name: 'Code view' }));
    expect(panel()).toBeTruthy(); // restored as it was before the code view
  });

  it('steps through the changed files', async () => {
    await show();
    await enterCodeView();
    await editorEl();

    await userEvent.click(screen.getByRole('button', { name: 'Next changed file' }));
    expect((await editorEl()).dataset['path']).toBe('src/routes.ts');
    expect(screen.getByRole('button', { name: 'Next changed file' })).toHaveProperty(
      'disabled',
      true,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Previous changed file' }));
    expect((await editorEl()).dataset['path']).toBe('src/app.ts');
  });

  it('sets the file’s drafts beside their lines in a margin that scrolls with the code', async () => {
    await show();
    await enterCodeView();
    await editorEl();

    const titles = within(margin())
      .getAllByRole('heading')
      .map((h) => h.textContent);
    expect(titles).toEqual(['Open redirect', 'Missing rate limit']);
    expect(within(margin()).getByText('Rename this')).toBeTruthy(); // your draft, no title
    expect(offset(marginCard('Missing rate limit'))).toBe(39 * LINE);

    geometry.scrollTo(100);
    expect(offset(marginCard('Missing rate limit'))).toBe(39 * LINE - 100);
  });

  it('lists drafts whose line isn’t shown at the top', async () => {
    await show();
    await enterCodeView();
    await editorEl();

    const top = screen.getByRole('list', { name: 'Drafts not on a shown line' });
    expect(within(top).getByText('Gone line')).toBeTruthy();
    expect(within(margin()).queryByText('Gone line')).toBeNull();
  });

  it('cross-highlights: clicking a margin card highlights its lines, clicking a line highlights its card', async () => {
    await show();
    await enterCodeView();
    await editorEl();

    await userEvent.click(within(marginCard('Missing rate limit')).getByRole('heading'));
    expect(marginCard('Missing rate limit').getAttribute('aria-current')).toBe('true');
    expect((await editorEl()).dataset['current']).toBe('2');
    expect((await editorEl()).dataset['reveal']).toBe('40');
    // The current card opens up to show its body and actions; the others stay compact.
    expect(
      within(marginCard('Missing rate limit')).getByRole('button', { name: 'Accept' }),
    ).toBeTruthy();
    expect(
      within(marginCard('Open redirect')).queryByRole('button', { name: 'Accept' }),
    ).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'line 10' }));
    expect(marginCard('Open redirect').getAttribute('aria-current')).toBe('true');
    expect(marginCard('Missing rate limit').getAttribute('aria-current')).toBeNull();
  });

  it('a decision in the margin rolls the card up and moves on to the next suggestion in the code (#41)', async () => {
    await show();
    await enterCodeView();
    await editorEl();
    await userEvent.click(within(marginCard('Open redirect')).getByRole('heading'));

    await userEvent.click(
      within(marginCard('Open redirect')).getByRole('button', { name: 'Accept' }),
    );

    await waitFor(() =>
      expect(marginCard('Missing rate limit').getAttribute('aria-current')).toBe('true'),
    );
    expect(document.activeElement).toBe(marginCard('Missing rate limit'));
    expect((await editorEl()).dataset['current']).toBe('2');
    expect((await editorEl()).dataset['reveal']).toBe('40');
    const done = marginCard('Open redirect');
    expect(done.textContent).toContain('accepted');
    expect(within(done).getByRole('button', { name: 'Expand Open redirect' })).toBeTruthy();
    expect(within(done).queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('the current draft’s file:line chip, clicked again, leaves the code view for the diagram (#41)', async () => {
    await show();
    await userEvent.click(
      within(queueCard('In routes')).getByRole('button', { name: 'Open in code view' }),
    );
    await editorEl();
    const chip = within(marginCard('In routes')).getByRole('button', {
      name: 'Go to src/routes.ts:3',
    });
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    expect(chip.title).toBe('Close code');

    await userEvent.click(chip);
    await waitFor(() => expect(screen.queryByRole('region', { name: /^Code of / })).toBeNull());
    expect(screen.getByRole('main').className).not.toContain('full');
  });

  it('enters and leaves from the slide-out pane; Esc leaves', async () => {
    await show();
    await userEvent.click(within(queueCard('Open redirect')).getByRole('heading'));
    await editorEl();

    await userEvent.click(screen.getByRole('button', { name: 'Expand to code view' }));
    expect(screen.getByRole('main').className).toContain('full');

    // The shrink button goes back to the split; Esc (like ✕ Back to diagram) to the diagram.
    await userEvent.click(screen.getByRole('button', { name: 'Code beside the diagram' }));
    expect(screen.getByRole('main').className).not.toContain('full');
    expect(screen.getByRole('region', { name: /^Code of / })).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Expand to code view' }));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('region', { name: /^Code of / })).toBeNull());
    expect(screen.getByRole('main').className).not.toContain('full');
  });

  it('shows only the code: no rail or drafts panel, with its own file picker and Back to diagram', async () => {
    await show();
    await enterCodeView();
    expect(screen.queryByRole('navigation', { name: 'Session' })).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Drafts' })).toBeNull();

    const picker = screen.getByRole('combobox', { name: 'Changed file' });
    await userEvent.selectOptions(picker, 'src/routes.ts');
    expect((await editorEl()).dataset['path']).toBe('src/routes.ts');

    await userEvent.click(screen.getByRole('button', { name: /Back to diagram/ }));
    await waitFor(() => expect(screen.queryByRole('region', { name: /^Code of / })).toBeNull());
    expect(screen.getByRole('navigation', { name: 'Session' })).toBeTruthy();
    expect(screen.getByRole('complementary', { name: 'Drafts' })).toBeTruthy();
  });

  it('opens a draft in the code view from its card, selected at its lines', async () => {
    await show();

    await userEvent.click(
      within(queueCard('In routes')).getByRole('button', { name: 'Open in code view' }),
    );

    expect(screen.getByRole('main').className).toContain('full');
    const ed = await editorEl();
    expect(ed.dataset['path']).toBe('src/routes.ts');
    expect(ed.dataset['reveal']).toBe('3');
    expect(marginCard('In routes').getAttribute('aria-current')).toBe('true');
  });

  it('opens a finding in the code view from the agent detail', async () => {
    await show();
    await userEvent.click(
      within(screen.getByRole('navigation', { name: 'Session' })).getByText('Security'),
    );
    const detail = await screen.findByRole('region', { name: 'Security details' });
    const card = cardIn(detail, 'Missing rate limit', 'article');

    await userEvent.click(within(card).getByRole('button', { name: 'Open in code view' }));

    expect(screen.getByRole('main').className).toContain('full');
    expect((await editorEl()).dataset['reveal']).toBe('40');
    expect(marginCard('Missing rate limit').getAttribute('aria-current')).toBe('true');
  });
});

describe('Back to Explain (#68)', () => {
  const BACK = '← Back to Explain app.ts:10-12';
  const backBar = () => screen.queryByRole('button', { name: BACK });
  const codeOf = (title: string) => screen.queryByRole('region', { name: `Code of ${title}` });
  async function followFromApp(ref: 'Follow to README.md:5' | 'Follow within the file') {
    await show();
    await userEvent.click(within(queueCard('Open redirect')).getByRole('heading'));
    const ed = await editorEl();
    expect(document.querySelector('.explain-back')).toBeNull(); // no origin yet: no bar at all
    await userEvent.click(within(ed).getByRole('button', { name: ref }));
  }

  it('following a reference shows the Back bar; Back returns to the code and reopens the explanation', async () => {
    await followFromApp('Follow to README.md:5');
    expect(codeOf('README.md')).toBeTruthy();
    const back = screen.getByRole('button', { name: BACK });
    expect(back.getAttribute('title')).toBe('Back to src/app.ts:10-12 and its explanation');

    await userEvent.click(back);

    expect(codeOf('src/app.ts')).toBeTruthy();
    const ed = await editorEl();
    expect(ed.dataset['path']).toBe('src/app.ts');
    expect(ed.dataset['reopen']).toBe('10-12');
    expect(backBar()).toBeNull();
  });

  it('works the same within one file', async () => {
    await followFromApp('Follow within the file');
    expect((await editorEl()).dataset['reveal']).toBe('40');

    await userEvent.click(screen.getByRole('button', { name: BACK }));

    expect((await editorEl()).dataset['reopen']).toBe('10-12');
    expect(backBar()).toBeNull();
  });

  it('✕ dismisses it and leaves the code where it is', async () => {
    await followFromApp('Follow to README.md:5');

    await userEvent.click(screen.getByRole('button', { name: 'Dismiss Back to Explain' }));

    expect(backBar()).toBeNull();
    expect(codeOf('README.md')).toBeTruthy();
  });

  it('stays while browsing, and goes when the code closes', async () => {
    await followFromApp('Follow within the file');
    await userEvent.click(within(queueCard('In routes')).getByRole('heading'));
    expect((await editorEl()).dataset['path']).toBe('src/routes.ts');
    expect(backBar()).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Close code view' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: /^Code of / })).toBeNull());
    await userEvent.click(within(queueCard('Open redirect')).getByRole('heading'));
    await editorEl();
    expect(backBar()).toBeNull();
  });
});
