import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ChangedFile, Draft } from './api';
import { type ReviewFocus, useReviewFocusState } from './reviewFocus';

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
  body: 'x',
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

const file = (path: string, binary = false): ChangedFile => ({
  path,
  oldPath: null,
  status: 'modified',
  additions: 1,
  deletions: 0,
  binary,
  hunks: [],
});
const files = [file('auth.js'), file('logo.png', true)];

// Queue order: undecided by severity (blocker 1, nit 2), then yours (3), then decided (4).
const drafts = [
  draft({ id: 2, findingId: 2, severity: 'nit', file: 'README.md', line: 5 }),
  draft({ id: 3, origin: 'user', findingId: null, severity: null, file: 'auth.js', line: 9 }),
  draft({ id: 4, findingId: 4, severity: 'major', state: 'accepted', line: 7 }),
  draft({ id: 1 }),
];

function setup(ds = drafts, fs: ChangedFile[] | null = files) {
  const setState = vi.fn(async () => {});
  const hook = renderHook(
    (props) => useReviewFocusState({ drafts: props.ds, setState }, props.fs),
    { initialProps: { ds, fs } },
  );
  return { ...hook, focus: () => hook.result.current, setState };
}

// Where an explanation was opened (#68): the explained lines, the selection and the scroll.
const from = {
  path: 'a.js',
  range: { line: 10, endLine: 12 },
  selection: { startLineNumber: 10, startColumn: 1, endLineNumber: 12, endColumn: 8 },
  scroll: { line: 4, offset: 7 },
};
const nodeView = {
  title: 'Auth',
  tabs: [{ path: 'a.js' }, { path: 'auth.js' }],
  active: 'a.js',
  nodeId: 'auth',
};

describe('review focus', () => {
  it('select makes a draft current, by draft or by finding, and leaves the code closed', () => {
    const { focus } = setup();
    act(() => focus().select({ draftId: 3 }));
    expect(focus().current).toBe(3);
    act(() => focus().select({ findingId: 2 }));
    expect(focus().current).toBe(2);
    act(() => focus().select({ findingId: 99 }));
    expect(focus().current).toBe(2);
    expect(focus().code).toBeNull();
  });

  it('jumpTo shows the line: a PR file as a diff, any other read-only, a tab of the open node in place', () => {
    const { focus } = setup();
    act(() => focus().jumpTo('auth.js', 2, { draftId: 1 }));
    expect(focus().current).toBe(1);
    expect(focus().code).toMatchObject({
      active: 'auth.js',
      tabs: [{ path: 'auth.js', diff: files[0] }],
      nodeId: null,
    });
    expect(focus().reveal).toMatchObject({ file: 'auth.js', line: 2 });

    act(() => focus().jumpTo('README.md', 5));
    expect(focus().code).toEqual({
      title: 'README.md',
      tabs: [{ path: 'README.md' }],
      active: 'README.md',
      nodeId: null,
    });

    const node = {
      title: 'Auth',
      tabs: [{ path: 'a.js' }, { path: 'auth.js' }],
      active: 'a.js',
      nodeId: 'auth',
    };
    act(() => focus().open(node));
    act(() => focus().jumpTo('auth.js', 3));
    expect(focus().code).toEqual({ ...node, active: 'auth.js' });
  });

  it('follow (Explain’s references) jumps: the same code and line as jumpTo, for each rule', () => {
    const viaJump = setup();
    const viaFollow = setup();
    const node = {
      title: 'Auth',
      tabs: [{ path: 'a.js' }, { path: 'auth.js' }],
      active: 'a.js',
      nodeId: 'auth',
    };
    const steps = [
      { rule: 'diff', path: 'auth.js', line: 2 },
      { rule: 'read-only', path: 'README.md', line: 5 },
      { rule: 'node tab', path: 'auth.js', line: 3 },
    ];
    for (const { rule, path, line } of steps) {
      if (rule === 'node tab') {
        act(() => viaJump.focus().open(node));
        act(() => viaFollow.focus().open(node));
      }
      act(() => viaJump.focus().jumpTo(path, line));
      act(() => viaFollow.focus().follow(path, line, from));
      expect(viaFollow.focus().code, rule).toEqual(viaJump.focus().code);
      expect(viaFollow.focus().reveal, rule).toEqual(viaJump.focus().reveal);
    }
    expect(viaFollow.focus().code).toEqual({ ...node, active: 'auth.js' });
  });

  it('follow records the origin: the code as it was, and where Explain was opened from (#68)', () => {
    const { focus } = setup();
    act(() => focus().open(nodeView));
    const before = focus().code;
    act(() => focus().follow('README.md', 5, from));
    expect(focus().origin).toEqual({ ...from, code: before });
    expect(focus().code).toMatchObject({ active: 'README.md' });
  });

  it('explainJump: Explain’s references follow, recording where it was at the click (#68)', () => {
    const { focus } = setup();
    act(() => focus().open(nodeView));
    let at = from;
    const jump = focus().explainJump(() => at);
    at = { ...from, scroll: { line: 30, offset: 0 } }; // scrolled after opening, before the click
    expect(jump.canJump('logo.png')).toBe(false);
    expect(jump.canJump('auth.js')).toBe(true);
    act(() => jump.jumpTo('auth.js', 3));
    expect(focus().origin).toEqual({ ...at, code: nodeView });
    expect(focus().code).toEqual({ ...nodeView, active: 'auth.js' });
    expect(focus().reveal).toMatchObject({ file: 'auth.js', line: 3 });
  });

  it('back restores the code and asks for the explanation to reopen there, once (#68)', () => {
    const { focus } = setup();
    act(() => focus().open(nodeView));
    act(() => focus().follow('README.md', 5, from));
    act(() => focus().back());
    expect(focus().code).toEqual(nodeView);
    expect(focus().reopen).toEqual(from);
    expect(focus().origin).toBeNull();

    act(() => focus().reopened()); // the editor restored it and reopened the explanation
    expect(focus().reopen).toBeNull();
    act(() => focus().back()); // nothing to go back to
    expect(focus()).toMatchObject({ code: nodeView, reopen: null, origin: null });
  });

  it('the origin clears on ✕, a new Explain and closing the code (a head reload too) (#68)', () => {
    const clears = {
      dismissBack: (f: ReviewFocus) => f.dismissBack(),
      explainStarted: (f: ReviewFocus) => f.explainStarted(),
      close: (f: ReviewFocus) => f.close(),
      'open(null)': (f: ReviewFocus) => f.open(null),
    };
    for (const [name, clear] of Object.entries(clears)) {
      const { focus } = setup();
      act(() => focus().open(nodeView));
      act(() => focus().follow('README.md', 5, from));
      act(() => clear(focus()));
      expect(focus().origin, name).toBeNull();
    }
  });

  it('closing the code drops a reopen not yet done (#68)', () => {
    for (const close of [(f: ReviewFocus) => f.close(), (f: ReviewFocus) => f.open(null)]) {
      const { focus } = setup();
      act(() => focus().open(nodeView));
      act(() => focus().follow('README.md', 5, from));
      act(() => focus().back());
      act(() => close(focus()));
      expect(focus().reopen).toBeNull();
    }
  });

  it('moving to another file before the reopen is done drops it; the same file keeps it (#66)', () => {
    const moves = {
      'open (file list)': (f: ReviewFocus) => f.open({ ...nodeView, active: 'auth.js' }),
      'jumpTo (a draft)': (f: ReviewFocus) => f.jumpTo('auth.js', 2, { draftId: 1 }),
      'next (j)': (f: ReviewFocus) => f.next(),
    };
    for (const [name, move] of Object.entries(moves)) {
      const { focus } = setup();
      act(() => focus().open(nodeView));
      act(() => focus().follow('README.md', 5, from));
      act(() => focus().back());
      act(() => move(focus()));
      expect(focus().reopen, name).toBeNull();
    }
    const { focus } = setup();
    act(() => focus().open(nodeView));
    act(() => focus().follow('README.md', 5, from));
    act(() => focus().back());
    act(() => focus().open(nodeView)); // still on a.js
    act(() => focus().jumpTo('a.js', 3));
    expect(focus().reopen).toEqual(from);
  });

  it('other navigation keeps the origin: file list, tabs, diagram, drafts, j / k (#68)', () => {
    const keeps = {
      'open (file list, tab, diagram)': (f: ReviewFocus) =>
        f.open({ ...nodeView, active: 'auth.js' }),
      'jumpTo (a draft)': (f: ReviewFocus) => f.jumpTo('auth.js', 2, { draftId: 1 }),
      select: (f: ReviewFocus) => f.select({ draftId: 2 }),
      next: (f: ReviewFocus) => f.next(),
      prev: (f: ReviewFocus) => f.prev(),
    };
    for (const [name, keep] of Object.entries(keeps)) {
      const { focus } = setup();
      act(() => focus().open(nodeView));
      act(() => focus().follow('README.md', 5, from));
      act(() => keep(focus()));
      expect(focus().origin, name).toEqual({ ...from, code: nodeView });
    }
  });

  it('canJump: not before the files load, nor to a binary file', () => {
    expect(setup(drafts, null).focus().canJump('auth.js')).toBe(false);
    const { focus } = setup();
    expect(focus().canJump('auth.js')).toBe(true);
    expect(focus().canJump('README.md')).toBe(true);
    expect(focus().canJump('logo.png')).toBe(false);
  });

  it('next / prev step through the queue, skipping the folded decided drafts, and stop at the ends', () => {
    const { focus } = setup();
    act(() => focus().next()); // nothing current: the first
    expect(focus().current).toBe(1);
    act(() => focus().next());
    expect(focus().current).toBe(2);
    act(() => focus().next());
    expect(focus().current).toBe(3);
    act(() => focus().next()); // decided drafts are folded away
    expect(focus().current).toBe(3);
    act(() => focus().prev());
    expect(focus().current).toBe(2);
    expect(focus().code).toBeNull(); // no code open: none opened
  });

  it('next / prev walk the decided drafts while one of them is current', () => {
    const { focus } = setup();
    act(() => focus().select({ draftId: 4 }));
    act(() => focus().next());
    expect(focus().current).toBe(4);
    act(() => focus().prev());
    expect(focus().current).toBe(3);
  });

  it('the open code follows next / prev, and the moved-to card gets focus', () => {
    const { focus } = setup();
    const aside = document.createElement('aside');
    aside.className = 'session-drafts';
    aside.innerHTML = '<li data-draft-id="2" tabindex="-1"></li>';
    document.body.append(aside);
    act(() => focus().jumpTo('auth.js', 2, { draftId: 1 }));
    act(() => focus().next());
    expect(focus().code?.active).toBe('README.md');
    expect(focus().reveal).toMatchObject({ file: 'README.md', line: 5 });
    expect(document.activeElement).toBe(aside.firstChild);
    aside.remove();
  });

  it('decide moves on to the next undecided suggestion (or back to the first); undo stays', async () => {
    const { focus, setState, rerender } = setup();
    act(() => focus().select({ draftId: 1 }));
    await act(() => focus().decide(1, 'accepted'));
    expect(setState).toHaveBeenCalledWith(1, 'accepted');
    expect(focus().current).toBe(2);

    const after = drafts.map((d) => (d.id === 1 ? { ...d, state: 'accepted' as const } : d));
    rerender({ ds: after, fs: files });
    await act(() => focus().decide(1, 'suggested'));
    expect(focus().current).toBe(2);

    rerender({ ds: drafts, fs: files });
    act(() => focus().select({ draftId: 2 }));
    await act(() => focus().decide(2, 'discarded')); // the last undecided: back to the first
    expect(focus().current).toBe(1);
  });

  it('a code link clicked again finds its code showing (so it closes); another draft’s does not', () => {
    const { focus } = setup();
    act(() => focus().jumpTo('auth.js', 2, { draftId: 1 }));
    expect(focus().isShowing('auth.js', 2, { draftId: 1 })).toBe(true);
    expect(focus().isShowing('auth.js', 2)).toBe(true); // a link in a body
    expect(focus().isShowing('auth.js', 2, { draftId: 3 })).toBe(false);
    expect(focus().isShowing('auth.js', 3)).toBe(false);
    act(() => focus().close());
    expect(focus().code).toBeNull();
    expect(focus().isShowing('auth.js', 2, { draftId: 1 })).toBe(false);
  });

  it('openInCodeView goes full-screen; toggleFull with nothing open opens the current draft’s file', () => {
    const { focus } = setup();
    act(() => focus().openInCodeView('auth.js', 2, { draftId: 1 }));
    expect(focus().full).toBe(true);
    act(() => focus().toggleFull());
    expect(focus().full).toBe(false);
    act(() => focus().close());
    act(() => focus().select({ draftId: 2 }));
    act(() => focus().toggleFull());
    expect(focus()).toMatchObject({ full: true, code: { active: 'README.md' } });
  });

  it('is the same object across renders until something in it changes', () => {
    const { focus, rerender } = setup();
    const before = focus();
    rerender({ ds: drafts, fs: files });
    expect(focus()).toBe(before);
    act(() => focus().select({ draftId: 2 }));
    expect(focus()).not.toBe(before);
  });
});
