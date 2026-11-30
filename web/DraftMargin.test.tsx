import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { Draft } from './api';
import { DraftMargin } from './DraftMargin';
import type { DraftsApi } from './draftQueue';
import { FakeGeometry } from './testing/fakeGeometry';

afterEach(cleanup);

const draft = (id: number, line: number, title: string): Draft => ({
  id,
  sessionId: 1,
  origin: 'agent',
  agentRunId: 5,
  findingId: null,
  severity: 'major',
  agentKey: 'security',
  agentName: 'Security',
  state: 'suggested',
  file: 'src/app.ts',
  line,
  endLine: line,
  body: `**${title}**\n\nBody.`,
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
const drafts = [
  draft(1, 1, 'At the top'),
  draft(2, 30, 'Further down'),
  draft(3, 500, 'Past the end'),
];

// The margin only shows cards; none of these tests reach the queue.
const api: DraftsApi = {
  drafts: [],
  suppressed: [],
  followUps: [],
  restore: () => Promise.resolve(),
  loadError: null,
  reload: () => {},
  add: () => Promise.resolve(),
  edit: () => Promise.resolve(),
  setState: () => Promise.resolve(),
  remove: () => Promise.resolve(),
};

const show = (geometry: FakeGeometry | null, ds = drafts) =>
  render(
    <DraftMargin geometry={geometry} drafts={ds} api={api} current={null} onSelect={() => {}} />,
  );
const margin = () => screen.getByRole('list', { name: 'Drafts by line' });
const offset = (title: string) => {
  const card = within(margin()).getByText(title).closest('li');
  if (!card) throw new Error(`"${title}" is not in a card`);
  const translate = /translateY\((-?[\d.]+)px\)/.exec(card.style.transform);
  if (!translate) throw new Error(`card "${title}" is not translated: ${card.style.transform}`);
  return Number(translate[1]);
};

describe('DraftMargin', () => {
  it('sets each card beside its line', () => {
    show(new FakeGeometry(100));
    expect(offset('At the top')).toBe(0);
    expect(offset('Further down')).toBe(29 * 20);
  });

  it('follows the editor’s scroll', () => {
    const geometry = new FakeGeometry(100);
    show(geometry);
    geometry.scrollTo(100);
    expect(offset('Further down')).toBe(29 * 20 - 100);
  });

  it('scrolls the code on a wheel over the margin', () => {
    const geometry = new FakeGeometry(100);
    show(geometry);
    fireEvent.wheel(screen.getByRole('complementary', { name: 'Drafts beside the code' }), {
      deltaY: 40,
    });
    expect(geometry.scrollTop).toBe(40);
    expect(offset('Further down')).toBe(29 * 20 - 40);
  });

  it('lists drafts past the end of the file above the code', () => {
    show(new FakeGeometry(100));
    const top = screen.getByRole('list', { name: 'Drafts not on a shown line' });
    expect(within(top).getByText('Past the end')).toBeTruthy();
    expect(within(margin()).queryByText('Past the end')).toBeNull();
  });

  it('places nothing until the editor has mounted', () => {
    show(null);
    expect(within(margin()).queryAllByRole('listitem')).toEqual([]);
    expect(screen.queryByText(/No drafts in this file/)).toBeNull();
  });

  it('says when the file has no drafts', () => {
    show(new FakeGeometry(100), []);
    expect(screen.getByText(/No drafts in this file/)).toBeTruthy();
  });
});
