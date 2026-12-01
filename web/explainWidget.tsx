import * as monaco from 'monaco-editor';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';

import type { LineRange } from './api';
import { ExplainPanel } from './ExplainPanel';
import { type ScrollSpot, type TextSelection, useReviewFocus } from './reviewFocus';

// "Explain this code" in any code view (#25): a small "?" Monaco content widget at the end of a
// non-empty selection; clicking it opens the ExplainPanel in a popover widget anchored there.
// Beside it, "Comment" opens the comment form for the selected lines and focuses it.
// Clicks and selections still reach the editor as before, so select-to-comment is unaffected.
// The answer's `path:line` references follow through review focus (#67); outside a session
// (no review focus) they stay plain. Following one leaves a way back (#68): when review focus asks,
// the widget restores the selection and scroll and reopens the explanation there.

const { BELOW, ABOVE } = monaco.editor.ContentWidgetPositionPreference;

// Head lines of a selection, as for comments: a drag ending at column 1 doesn't include that line.
const linesOf = (s: monaco.Selection): LineRange => ({
  line: s.startLineNumber,
  endLine:
    s.endColumn === 1 && s.endLineNumber > s.startLineNumber
      ? s.endLineNumber - 1
      : s.endLineNumber,
});

const sameRange = (a: LineRange, b: LineRange) => a.line === b.line && a.endLine === b.endLine;

const scrollSpot = (editor: monaco.editor.ICodeEditor): ScrollSpot => {
  const line = editor.getVisibleRanges()[0]?.startLineNumber ?? 1;
  return { line, offset: editor.getScrollTop() - editor.getTopForLineNumber(line) };
};
const scrollTo = (editor: monaco.editor.ICodeEditor, { line, offset }: ScrollSpot) =>
  editor.setScrollTop(editor.getTopForLineNumber(line) + offset);

export function useExplainWidget(
  editor: monaco.editor.ICodeEditor | null,
  sessionId: number | undefined,
  path: string,
  onComment: (range: LineRange) => void, // the editor's onSelectLines: shows the comment form
  diff?: monaco.editor.IDiffEditor | null, // when `editor` is a diff's head side
): ReactNode {
  type Anchor = { range: LineRange; position: monaco.IPosition; selection: TextSelection };
  const [selection, setSelection] = useState<Anchor | null>(null);
  const [open, setOpen] = useState<Anchor | null>(null);
  const [buttonNode, popoverNode] = useMemo(() => {
    const button = document.createElement('div');
    button.className = 'explain-widget';
    const popover = document.createElement('div');
    popover.className = 'explain-popover';
    // Let the popover scroll its own content instead of the editor.
    popover.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
    return [button, popover];
  }, []);

  useEffect(() => {
    setSelection(null);
    setOpen(null);
  }, [path]);

  // Memoised, so a re-render doesn't remount the answer's reference buttons (losing keyboard focus).
  const focus = useReviewFocus();
  // Read at the click: the scroll then is where Back returns to.
  const jump = useMemo(
    () =>
      focus && editor && open
        ? focus.explainJump(() => ({
            path,
            range: open.range,
            selection: open.selection,
            scroll: scrollSpot(editor),
          }))
        : undefined,
    [focus, editor, open, path],
  );
  const close = useCallback(() => {
    setOpen(null);
    editor?.focus();
  }, [editor]);

  useEffect(() => {
    if (!editor || sessionId === undefined) return;
    const subs = [
      editor.onDidChangeCursorSelection((e) => {
        const s = e.selection;
        const { startLineNumber, startColumn, endLineNumber, endColumn } = s;
        setSelection(
          s.isEmpty()
            ? null
            : {
                range: linesOf(s),
                position: s.getEndPosition(),
                selection: { startLineNumber, startColumn, endLineNumber, endColumn },
              },
        );
      }),
      editor.onKeyDown((e) => {
        if (e.keyCode === monaco.KeyCode.Escape) setOpen(null);
      }),
    ];
    return () => {
      for (const s of subs) s.dispose();
    };
  }, [editor, sessionId]);

  // Back to Explain (#68). Effect order matters here: this runs after the [path] reset above (a
  // remount's reset would otherwise close the reopened popover), and DiffEditor / CodeEditor call
  // useReveal before this hook, so on a remount the restored scroll wins over a reveal.
  // @monaco-editor/react sets the model before onMount, so a non-null editor already has it.
  const reopen = focus?.reopen;
  const reopened = focus?.reopened;
  useEffect(() => {
    if (!editor || sessionId === undefined || !reopen || !reopened || reopen.path !== path) return;
    const { selection: sel, scroll } = reopen;
    editor.setSelection(sel);
    scrollTo(editor, scroll);
    // The inline diff adds its removed-line zones once the diff is computed, moving the lines
    // down: restore again then. (Not disposed on cleanup: reopened() re-runs this effect at once.)
    if (diff && !diff.getLineChanges()) {
      const sub = diff.onDidUpdateDiff(() => {
        sub.dispose();
        scrollTo(editor, scroll);
      });
    }
    setOpen({
      range: reopen.range,
      position: { lineNumber: sel.endLineNumber, column: sel.endColumn },
      selection: sel,
    });
    reopened();
  }, [editor, diff, sessionId, path, reopen, reopened]);

  const showButton = selection !== null && !(open && sameRange(open.range, selection.range));
  useContentWidget(
    editor,
    'rb.explain.button',
    buttonNode,
    showButton ? selection.position : null,
    true,
    true,
  );
  // The popover stays inside the editor (Monaco flips it above/below and shifts it left to fit),
  // never over the drafts panel, and no wider than the editor's text area.
  useContentWidget(editor, 'rb.explain.popover', popoverNode, open?.position ?? null, false, false);
  useEffect(() => {
    if (open && editor)
      popoverNode.style.setProperty(
        '--explain-max',
        `${Math.max(240, editor.getLayoutInfo().contentWidth - 24)}px`,
      );
  }, [open, editor, popoverNode]);

  // Focus the popover when it opens, so Esc and Tab work there.
  useEffect(() => {
    if (open)
      popoverNode.querySelector<HTMLElement>('[role=dialog]')?.focus({ preventScroll: true });
  }, [open, popoverNode]);

  if (!editor || sessionId === undefined) return null;
  return (
    <>
      {createPortal(
        <span className="explain-actions">
          <button
            type="button"
            className="explain-button"
            aria-label="Explain selection"
            title="Explain this code"
            onClick={() => {
              if (!selection) return;
              setOpen(selection);
              focus?.explainStarted(); // a new Explain replaces the way back (#68)
            }}
          >
            ?
          </button>
          <button
            type="button"
            className="explain-comment"
            title="Comment on these lines"
            onClick={() => {
              if (!selection) return;
              onComment(selection.range);
              // The form renders below the code on the next render; its box is labelled by file and lines.
              setTimeout(
                () =>
                  document
                    .querySelector<HTMLTextAreaElement>(
                      `textarea[aria-label^="Comment on ${CSS.escape(path)}:"]`,
                    )
                    ?.focus(),
                0,
              );
            }}
          >
            Comment
          </button>
        </span>,
        buttonNode,
      )}
      {open &&
        createPortal(
          <ExplainPanel
            key={`${open.range.line}-${open.range.endLine}`}
            sessionId={sessionId}
            path={path}
            range={open.range}
            onClose={close}
            jump={jump}
          />,
          popoverNode,
        )}
    </>
  );
}

// Shows `node` as a content widget at `position`, below the line (above when there's no room).
function useContentWidget(
  editor: monaco.editor.ICodeEditor | null,
  id: string,
  node: HTMLElement,
  position: monaco.IPosition | null,
  suppressMouseDown: boolean,
  allowEditorOverflow: boolean,
) {
  const line = position?.lineNumber;
  const column = position?.column;
  useEffect(() => {
    if (!editor || line === undefined || column === undefined) return;
    const widget: monaco.editor.IContentWidget = {
      getId: () => id,
      getDomNode: () => node,
      getPosition: () => ({ position: { lineNumber: line, column }, preference: [BELOW, ABOVE] }),
      allowEditorOverflow,
      suppressMouseDown, // the "?" click must not move the cursor or clear the selection
    };
    editor.addContentWidget(widget);
    return () => editor.removeContentWidget(widget);
  }, [editor, id, node, line, column, suppressMouseDown, allowEditorOverflow]);
}
