import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  initialThreadDisplay,
  isExpanded,
  threadDisplayReducer,
  useThreadDisplay,
  visibleThreads,
} from './threadDisplay';

const t = (id: number) => ({ id: String(id) });

describe('thread display state', () => {
  it('starts collapsed: no thread expanded, all visible', () => {
    const s = initialThreadDisplay('collapsed');
    expect(isExpanded(s, '1')).toBe(false);
    expect(visibleThreads(s, [t(1), t(2)])).toEqual([t(1), t(2)]);
  });

  it('expands and collapses one thread at a time', () => {
    let s = initialThreadDisplay('collapsed');
    s = threadDisplayReducer(s, { type: 'toggle', id: '1' });
    expect(isExpanded(s, '1')).toBe(true);
    expect(isExpanded(s, '2')).toBe(false);
    s = threadDisplayReducer(s, { type: 'toggle', id: '1' });
    expect(isExpanded(s, '1')).toBe(false);
  });

  it('in "all" mode threads start expanded and can be collapsed one by one', () => {
    let s = initialThreadDisplay('all');
    expect(isExpanded(s, '1')).toBe(true);
    s = threadDisplayReducer(s, { type: 'toggle', id: '1' });
    expect(isExpanded(s, '1')).toBe(false);
    expect(isExpanded(s, '2')).toBe(true);
  });

  it('hides one thread, or every thread in "hidden" mode', () => {
    let s = initialThreadDisplay('collapsed');
    s = threadDisplayReducer(s, { type: 'hide', id: '2' });
    expect(visibleThreads(s, [t(1), t(2), t(3)])).toEqual([t(1), t(3)]);
    s = threadDisplayReducer(s, { type: 'mode', mode: 'hidden' });
    expect(visibleThreads(s, [t(1), t(2), t(3)])).toEqual([]);
  });

  it('choosing a mode resets per-thread choices', () => {
    let s = initialThreadDisplay('collapsed');
    s = threadDisplayReducer(s, { type: 'toggle', id: '1' });
    s = threadDisplayReducer(s, { type: 'hide', id: '2' });
    s = threadDisplayReducer(s, { type: 'mode', mode: 'collapsed' });
    expect(isExpanded(s, '1')).toBe(false);
    expect(visibleThreads(s, [t(1), t(2)])).toEqual([t(1), t(2)]);
  });
});

describe('useThreadDisplay', () => {
  afterEach(() => localStorage.clear());

  it('defaults to collapsed and remembers the chosen mode', () => {
    const first = renderHook(() => useThreadDisplay());
    expect(first.result.current.mode).toBe('collapsed');
    act(() => first.result.current.setMode('hidden'));
    expect(first.result.current.mode).toBe('hidden');
    first.unmount();

    const again = renderHook(() => useThreadDisplay());
    expect(again.result.current.mode).toBe('hidden');
  });

  it('ignores a stored value it does not know', () => {
    localStorage.setItem('review-boss.githubComments', 'bogus');
    expect(renderHook(() => useThreadDisplay()).result.current.mode).toBe('collapsed');
  });
});
