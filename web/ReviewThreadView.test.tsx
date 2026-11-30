import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ReviewThreadView } from './ReviewThreadView';

afterEach(cleanup);

const comment = (id: number, author: string, body: string) => ({
  id: String(id),
  author,
  body,
  createdAt: '2026-11-28T10:00:00.000Z',
  url: `https://github.com/acme/widgets/pull/7#c${id}`,
});

const thread = {
  id: '1',
  nodeId: 'PRRT_1',
  resolved: false,
  fileLevel: false,
  path: 'src/app.ts',
  line: 3,
  startLine: null,
  side: 'RIGHT' as const,
  outdated: false,
  comments: [
    comment(1, 'octocat', 'Use **const** here.\nAlso `let` is <img src=x onerror=alert(1)>'),
  ],
};

const long = {
  ...thread,
  outdated: true,
  comments: [
    comment(
      1,
      'coderabbitai[bot]',
      '_Major_ · Stability\n\n**Remove the blocker.**\n\nMore detail.',
    ),
    comment(2, 'ds230', 'Known and deliberate.'),
    comment(3, 'coderabbitai[bot]', 'Thanks for clarifying.'),
  ],
};

// A thread whose expanded state lives in the parent, as in the code views.
function Harness({ t, onHide = () => {} }: { t: typeof thread; onHide?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <ReviewThreadView
      thread={t}
      expanded={expanded}
      onToggle={() => setExpanded((e) => !e)}
      onHide={onHide}
    />
  );
}

describe('ReviewThreadView', () => {
  it('renders comment bodies as Markdown, without raw HTML', () => {
    render(<ReviewThreadView thread={thread} expanded onToggle={() => {}} onHide={() => {}} />);
    const t = screen.getByRole('article', { name: 'Review thread by octocat' });
    expect(t.querySelector(':scope .markdown strong')?.textContent).toBe('const');
    expect(t.querySelector('code')?.textContent).toBe('let');
    expect(t.querySelector('br')).not.toBeNull();
    expect(t.querySelector('img')).toBeNull();
  });

  it('collapsed, shows one line: author, reply count, the first line of the first comment, outdated', () => {
    render(<Harness t={long} />);
    const bar = screen.getByRole('button', { name: /coderabbitai\[bot\]/ });
    expect(bar.getAttribute('aria-expanded')).toBe('false');
    expect(bar.textContent).toContain('2 replies');
    expect(bar.textContent).toContain('Major · Stability');
    expect(bar.textContent).toContain('outdated');
    expect(screen.queryByText('Known and deliberate.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hide' })).toBeNull();
  });

  it('expands on click or Enter and collapses again', async () => {
    render(<Harness t={long} />);
    const bar = screen.getByRole('button', { name: /coderabbitai\[bot\]/ });

    await userEvent.click(bar);
    expect(bar.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Known and deliberate.')).toBeTruthy();

    await userEvent.click(bar);
    expect(screen.queryByText('Known and deliberate.')).toBeNull();

    bar.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByText('Thanks for clarifying.')).toBeTruthy();
  });

  it('can be hidden from the expanded thread', async () => {
    const onHide = vi.fn();
    render(<Harness t={long} onHide={onHide} />);
    await userEvent.click(screen.getByRole('button', { name: /coderabbitai\[bot\]/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(onHide).toHaveBeenCalled();
  });

  it('keeps snake_case words in the one-line summary', () => {
    render(
      <Harness
        t={{ ...thread, comments: [comment(1, 'octocat', 'Nit: `value_three` reads _oddly_.')] }}
      />,
    );
    expect(screen.getByRole('button', { name: /octocat/ }).textContent).toContain(
      'Nit: value_three reads oddly.',
    );
  });

  it('says "1 reply" and nothing when there are none', () => {
    render(<Harness t={{ ...thread, comments: [...thread.comments, comment(2, 'b', 'ok')] }} />);
    expect(screen.getByRole('button', { name: /octocat/ }).textContent).toContain('1 reply');
    cleanup();
    render(<Harness t={thread} />);
    expect(screen.getByRole('button', { name: /octocat/ }).textContent).not.toMatch(/repl/);
  });
});
