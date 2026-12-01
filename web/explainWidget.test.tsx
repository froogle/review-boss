import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type * as monaco from 'monaco-editor';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChangedFile } from './api';
import { useExplainWidget } from './explainWidget';
import {
  fileTarget,
  type ReviewFocus,
  ReviewFocusProvider,
  type TextSelection,
  useReviewFocusState,
} from './reviewFocus';

// The explain widget's part in Back to Explain (#68), with the real hook and review focus and a
// stub Monaco editor: Monaco itself doesn't run in jsdom, but the widget only needs these few
// members of it. Content widgets show their node in the document, so the "?" and the popover
// can be clicked.
vi.mock('monaco-editor', () => ({
  editor: { ContentWidgetPositionPreference: { ABOVE: 1, BELOW: 2 } },
  KeyCode: { Escape: 9 },
}));

const LINE = 20; // px per line: line n's top is (n - 1) * LINE

class StubEditor {
  private onSelection: ((e: { selection: unknown; source: string }) => void)[] = [];
  scrollTop = 0;
  selection: TextSelection | null = null;

  onDidChangeCursorSelection(f: (e: { selection: unknown; source: string }) => void) {
    this.onSelection.push(f);
    return { dispose: () => (this.onSelection = this.onSelection.filter((g) => g !== f)) };
  }
  onKeyDown() {
    return { dispose: () => {} };
  }
  addContentWidget(w: monaco.editor.IContentWidget) {
    document.body.append(w.getDomNode());
  }
  removeContentWidget(w: monaco.editor.IContentWidget) {
    w.getDomNode().remove();
  }
  getLayoutInfo() {
    return { contentWidth: 800 };
  }
  focus() {}
  getScrollTop() {
    return this.scrollTop;
  }
  setScrollTop(top: number) {
    this.scrollTop = top;
  }
  getTopForLineNumber(line: number) {
    return (line - 1) * LINE;
  }
  getVisibleRanges() {
    return [{ startLineNumber: Math.floor(this.scrollTop / LINE) + 1 }];
  }
  setSelection(s: TextSelection) {
    this.select(s, 'api');
  }
  // As the user (or the API) selecting text.
  select(s: TextSelection, source = 'mouse') {
    this.selection = s;
    const selection = {
      ...s,
      isEmpty: () => false,
      getEndPosition: () => ({ lineNumber: s.endLineNumber, column: s.endColumn }),
    };
    for (const f of this.onSelection) f({ selection, source });
  }
}

const sel = (line: number, endLine: number): TextSelection => ({
  startLineNumber: line,
  startColumn: 1,
  endLineNumber: endLine,
  endColumn: 6,
});

const aFile: ChangedFile = {
  path: 'src/a.ts',
  oldPath: null,
  status: 'modified',
  additions: 1,
  deletions: 0,
  binary: false,
  hunks: [],
};

let focus: ReviewFocus;
function Harness({ editor }: { editor: StubEditor }): ReactNode {
  const f = useReviewFocusState({ drafts: [], setState: async () => {} }, [aFile]);
  focus = f;
  return (
    <ReviewFocusProvider value={f}>
      <Widget editor={editor} />
    </ReviewFocusProvider>
  );
}
function Widget({ editor }: { editor: StubEditor }): ReactNode {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- a stub of the few ICodeEditor members the widget uses (above)
  return useExplainWidget(editor as unknown as monaco.editor.ICodeEditor, 1, 'src/a.ts', () => {});
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          `${JSON.stringify({ explanation: 'It calls `src/b.ts:3`.', symbols: [], cached: true })}\n`,
        ),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Code open on src/a.ts, lines 10-12 explained, then the view scrolled to line 51 (+5 px).
async function explained() {
  const editor = new StubEditor();
  render(<Harness editor={editor} />);
  act(() => focus.open(fileTarget(aFile)));
  act(() => editor.select(sel(10, 12)));
  await userEvent.click(screen.getByRole('button', { name: 'Explain selection' }));
  const dialog = await screen.findByRole('dialog', { name: 'Explanation of src/a.ts:10-12' });
  await within(dialog).findByRole('button', { name: 'src/b.ts:3' });
  editor.setScrollTop(50 * LINE + 5);
  return { editor, dialog };
}

describe('explain widget: Back to Explain (#68)', () => {
  it('following a reference records where the explanation was, scrolled as at the click', async () => {
    const { dialog } = await explained();

    await userEvent.click(within(dialog).getByRole('button', { name: 'src/b.ts:3' }));

    expect(focus.origin).toEqual({
      path: 'src/a.ts',
      range: { line: 10, endLine: 12 },
      selection: sel(10, 12),
      scroll: { line: 51, offset: 5 },
      code: fileTarget(aFile),
    });
    expect(focus.code).toMatchObject({ active: 'src/b.ts' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a new Explain clears the way back', async () => {
    const { editor, dialog } = await explained();
    await userEvent.click(within(dialog).getByRole('button', { name: 'src/b.ts:3' }));
    expect(focus.origin).not.toBeNull();

    act(() => editor.select(sel(20, 21)));
    await userEvent.click(screen.getByRole('button', { name: 'Explain selection' }));

    expect(focus.origin).toBeNull();
  });

  it('on Back, restores the selection and scroll and reopens the explanation, once', async () => {
    const { editor, dialog } = await explained();
    await userEvent.click(within(dialog).getByRole('button', { name: 'src/b.ts:3' }));
    editor.setScrollTop(0);
    act(() => editor.select(sel(1, 1)));

    act(() => focus.back());

    expect(editor.selection).toEqual(sel(10, 12));
    expect(editor.scrollTop).toBe(50 * LINE + 5);
    expect(
      await screen.findByRole('dialog', { name: 'Explanation of src/a.ts:10-12' }),
    ).toBeTruthy();
    expect(focus.reopen).toBeNull(); // acknowledged, so a remount won't reopen it again
  });
});
