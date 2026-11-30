import { type ComponentProps, type JSX, lazy, Suspense, useEffect, useMemo, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { type FileDiff, getJson, type HeadFile, type LineRange, type ReviewThread } from './api';
import { DraftMargin, type EditorGeometry } from './DraftMargin';
import type { DraftsApi } from './draftQueue';
import { CommentForm } from './Drafts';
import { type CodeTab, useReviewFocus } from './reviewFocus';
import { ReviewThreadView } from './ReviewThreadView';
import { useSessionWords } from './sessionWords';
import { Spinner } from './Spinner';
import { isExpanded, type ThreadDisplay, visibleThreads } from './threadDisplay';

// Monaco is large: load it only once a file is opened.
const DiffEditor = lazy(() => import('./DiffEditor').then((m) => ({ default: m.DiffEditor })));
const CodeEditor = lazy(() => import('./DiffEditor').then((m) => ({ default: m.CodeEditor })));

function Loading({ what }: { what: string }) {
  return (
    <p role="status" className="code-pane-message">
      <Spinner /> Loading {what}
    </p>
  );
}

// The text of a diff (base and head) or of a read-only file (head only).
interface FileText {
  base: string;
  head: string;
  binary: boolean;
}

function fetchText(sessionId: number, path: string, diff: boolean): Promise<FileText> {
  const q = `?path=${encodeURIComponent(path)}`;
  return diff
    ? getJson<FileDiff>(`/api/sessions/${sessionId}/diff${q}`).then((d) => ({
        base: d.base ?? '',
        head: d.head ?? '',
        binary: d.binary,
      }))
    : getJson<HeadFile>(`/api/sessions/${sessionId}/file${q}`).then((f) => ({
        base: '',
        head: f.content ?? '',
        binary: f.binary,
      }));
}

// One open file: a changed file as a diff, any other read-only (comments on it are off-diff
// drafts, spec §9). Owns loading it, the selected lines and their comment form, and in the
// code view the draft margin beside its editor.
export function CodeFileView({
  sessionId,
  tab,
  threads,
  display,
  drafts,
}: {
  sessionId: number;
  tab: CodeTab;
  threads: ReviewThread[];
  display: ThreadDisplay;
  drafts: DraftsApi;
}): JSX.Element {
  const { path, diff } = tab;
  const focus = useReviewFocus();
  if (!focus) throw new Error('CodeFileView needs a review focus');
  const [text, setText] = useState<FileText | { error: string } | null>(null);
  const [range, setRange] = useState<LineRange | null>(null);
  const [geometry, setGeometry] = useState<EditorGeometry | null>(null);

  useEffect(() => {
    setText(null);
    setRange(null);
    if (diff?.binary) return;
    let current = true;
    fetchText(sessionId, path, !!diff).then(
      (t) => current && setText(t),
      (e: unknown) => current && setText({ error: errorMessage(e) }),
    );
    return () => {
      current = false;
    };
  }, [sessionId, path, diff]);

  const fileDrafts = useMemo(
    () => drafts.drafts.filter((d) => d.file === path),
    [drafts.drafts, path],
  );
  const [inline, outdated] = useFileThreads(threads, display, path, diff);

  if (diff?.binary || (text && 'binary' in text && text.binary))
    return <p className="code-pane-message">Binary file not shown.</p>;
  const reveal = focus.reveal?.file === path ? focus.reveal : null;
  const editor = {
    path,
    drafts: fileDrafts,
    onSelectLines: setRange,
    revealLine: reveal?.line,
    revealKey: reveal?.n,
    currentDraftId: focus.current,
    onSelectDraft: (id: number) => focus.select({ draftId: id }),
    onGeometry: setGeometry,
    sessionId,
  };
  return (
    <section aria-label={diff ? `Diff of ${path}` : `Read-only ${path}`} className="code-file">
      <FileNote diff={diff} />
      <div className="code-editor-row">
        <div className="code-editor">
          <FileEditor text={text} diff={diff} editor={editor} threads={inline} display={display} />
        </div>
        {focus.full && (
          <DraftMargin
            geometry={geometry}
            drafts={fileDrafts}
            api={drafts}
            current={focus.current}
            onSelect={(d) => focus.jumpTo(d.file, d.line, { draftId: d.id })}
          />
        )}
      </div>
      <div className="code-below">
        {range && (
          <CommentForm
            file={path}
            range={range}
            onSubmit={async (body) => {
              await drafts.add(path, range, body);
              setRange(null);
            }}
          />
        )}
        <OutdatedThreads threads={outdated} display={display} />
      </div>
    </section>
  );
}

// Above the editor: a rename without changes says so; a file the PR didn't change is read-only.
function FileNote({ diff }: { diff: CodeTab['diff'] }) {
  const words = useSessionWords();
  return diff ? (
    diff.status === 'renamed' && diff.additions + diff.deletions === 0 && (
      <p className="code-pane-message">Renamed from {diff.oldPath} without changes.</p>
    )
  ) : (
    <p className="code-pane-note faint">
      {words.unchanged}. Comments here go in the review summary as off-diff.
    </p>
  );
}

// The file's editor: a diff or read-only, once its text has loaded.
function FileEditor({
  text,
  diff,
  editor,
  threads,
  display,
}: {
  text: FileText | { error: string } | null;
  diff: CodeTab['diff'];
  editor: Omit<ComponentProps<typeof CodeEditor>, 'content'>;
  threads: ReviewThread[]; // shown inline, under their lines
  display: ThreadDisplay;
}) {
  const { path } = editor;
  if (text === null) return <Loading what={diff ? 'diff' : path} />;
  if ('error' in text) {
    return (
      <p role="alert" className="code-pane-message">
        {diff ? 'Could not load the diff' : `Could not open ${path}`}: {text.error}
      </p>
    );
  }
  return (
    <Suspense fallback={<Loading what="editor" />}>
      {diff ? (
        <DiffEditor
          {...editor}
          original={text.base}
          modified={text.head}
          threads={threads}
          threadDisplay={display}
        />
      ) : (
        <CodeEditor {...editor} content={text.head} />
      )}
    </Suspense>
  );
}

// The file's GitHub review threads that show: inline ones and outdated ones. Only a diff has
// them. Stable per file (and across expand/collapse) so the editor doesn't rebuild its thread
// zones on every render.
function useFileThreads(
  threads: ReviewThread[],
  display: ThreadDisplay,
  path: string,
  diff: CodeTab['diff'],
): [inline: ReviewThread[], outdated: ReviewThread[]] {
  const { mode, hidden } = display.state;
  return useMemo(() => {
    const mine = diff
      ? visibleThreads(
          { mode, hidden },
          threads.filter((t) => t.path === path && !t.fileLevel), // a file-level thread has no line (#23)
        )
      : [];
    return [mine.filter((t) => !t.outdated), mine.filter((t) => t.outdated)];
  }, [threads, diff, path, mode, hidden]);
}

// GitHub no longer places these on a line of the current diff, so they can't go inline.
function OutdatedThreads({
  threads,
  display,
}: {
  threads: ReviewThread[];
  display: ThreadDisplay;
}) {
  if (threads.length === 0) return null;
  return (
    <section aria-label="Outdated comments">
      <h3>Outdated comments</h3>
      {threads.map((t) => (
        <div key={t.id}>
          <small>
            {t.side === 'LEFT' ? 'base' : 'head'} line {t.line}
          </small>
          <ReviewThreadView
            thread={t}
            expanded={isExpanded(display.state, t.id)}
            onToggle={() => display.toggle(t.id)}
            onHide={() => display.hide(t.id)}
          />
        </div>
      ))}
    </section>
  );
}
