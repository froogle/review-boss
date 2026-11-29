import { type JSX, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { getJson } from './api';
import type { Rebase } from './Rebase';
import { Spinner } from './Spinner';

// Local sessions (#32) have no PR, so these replace the GitHub-only parts of the session screen.

// Replaces the "PR has new commits" banner: re-snapshot the working tree (progress and result
// show in RebaseStatus, like a rebase).
export function RefreshSnapshotButton({ rebase }: { rebase: Rebase }): JSX.Element {
  return (
    <button
      onClick={() => void rebase.start()}
      disabled={rebase.busy}
      title="Snapshot the working tree again and re-anchor drafts"
    >
      {rebase.busy && <Spinner />}
      Refresh snapshot
    </button>
  );
}

// Replaces Post review: the accepted drafts as editable Markdown (summary + `path:line`
// comments), to copy or download.
export function ExportReview({
  sessionId,
  fileName,
}: {
  sessionId: number;
  fileName: string;
}): JSX.Element {
  const [state, setState] = useState<'idle' | 'loading' | 'ready'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [markdown, setMarkdown] = useState('');
  const [count, setCount] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);

  async function open() {
    setState('loading');
    setError(null);
    try {
      const r = await getJson<{ markdown: string; comments: number }>(
        `/api/sessions/${sessionId}/export`,
      );
      setMarkdown(r.markdown);
      setCount(r.comments);
      setState('ready');
    } catch (e) {
      setError(errorMessage(e));
      setState('idle');
    }
  }

  async function copy() {
    setCopied(null);
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied('Copied to the clipboard');
    } catch (e) {
      setCopied(null);
      setError(`Could not copy: ${errorMessage(e)}`);
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  }

  if (state !== 'ready') {
    return (
      <div className="export-review">
        <button onClick={() => void open()} disabled={state === 'loading'}>
          {state === 'loading' && <Spinner />}
          {state === 'loading' ? 'Building export' : 'Export review…'}
        </button>
        {error !== null && (
          <div role="alert" className="error-state">
            Could not build the export
            <pre>{error}</pre>
          </div>
        )}
      </div>
    );
  }
  return (
    <section className="export-review" aria-label="Export review">
      <p className="muted">
        {count} {count === 1 ? 'comment' : 'comments'} from accepted drafts. Add a summary, then
        copy or download.
      </p>
      <textarea
        aria-label="Exported review"
        className="mono"
        rows={12}
        value={markdown}
        onChange={(e) => {
          setMarkdown(e.target.value);
          setCopied(null);
        }}
      />
      <span className="row">
        <button type="submit" onClick={() => void copy()}>
          Copy
        </button>
        <button onClick={download}>Download .md</button>
        <button className="btn-subtle" onClick={() => setState('idle')}>
          Close
        </button>
      </span>
      {copied !== null && <p role="status">{copied}</p>}
      {error !== null && <p role="alert">{error}</p>}
    </section>
  );
}
