import { type JSX, type SubmitEvent, useEffect, useId, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { getJson, type LocalBases, type Repo, type Session } from './api';
import { PrPicker } from './PrPicker';
import { CreationProgress, useSessionCreation } from './SessionCreation';

const MODES = [
  ['pr', 'Open a PR'],
  ['local', 'Review my changes'],
] as const;

// The repo screen (#32): open one of its PRs, or review your own local changes, each in its own
// tab (#28). Tabs are click-only, like the code pane's.
export function RepoStart({
  repo,
  onSession,
}: {
  repo: Repo;
  onSession: (s: Session) => void;
}): JSX.Element {
  const [mode, setMode] = useState<'pr' | 'local'>('pr');
  const id = useId();
  return (
    <main>
      <h1>{repo.name}</h1>
      <p className="mono muted">{repo.path}</p>
      <div role="tablist" aria-label="What to review" className="mode-tabs">
        {MODES.map(([m, label]) => (
          <button
            key={m}
            id={`${id}-${m}`}
            role="tab"
            aria-selected={mode === m}
            aria-controls={mode === m ? `${id}-panel` : undefined}
            className="mode-tab"
            onClick={() => setMode(m)}
          >
            {label}
          </button>
        ))}
      </div>
      <section
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-${mode}`}
        className="mode-panel"
      >
        {mode === 'pr' ? (
          <PrPicker repo={repo} onSession={onSession} />
        ) : (
          <>
            <h2>Review your local changes</h2>
            <LocalPicker repo={repo} onSession={onSession} />
          </>
        )}
      </section>
    </main>
  );
}

// Local mode: everything in the working tree (unpushed commits, staged, unstaged and untracked
// files) against the merge-base with a base the user picks. The checkout itself is never changed.
function LocalPicker({ repo, onSession }: { repo: Repo; onSession: (s: Session) => void }) {
  const [bases, setBases] = useState<LocalBases | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [base, setBase] = useState('');
  const creation = useSessionCreation(onSession);

  function load() {
    setBases(null);
    setLoadError(null);
    getJson<LocalBases>(`/api/local-bases?repo=${encodeURIComponent(repo.path)}`).then(
      (b) => {
        setBases(b);
        setBase(b.defaultBase ?? '');
      },
      (e: unknown) => setLoadError(errorMessage(e)),
    );
  }

  useEffect(load, [repo.path]);

  function submit(e: SubmitEvent) {
    e.preventDefault();
    if (base.trim()) void creation.startLocal(repo.path, base.trim());
  }

  if (loadError !== null) {
    return (
      <div role="alert" className="error-state">
        Could not read the repo's branches
        <pre>{loadError}</pre>
        <button onClick={load}>Retry</button>
      </div>
    );
  }
  if (!bases) {
    return (
      <div className="panel" aria-busy="true" aria-label="Loading branches">
        <div className="skeleton" />
      </div>
    );
  }
  return (
    <>
      <p className="muted">
        Reviews{' '}
        {bases.branch === null ? 'the detached HEAD' : <span className="mono">{bases.branch}</span>}{' '}
        as it is on disk: unpushed commits plus staged, unstaged and untracked files (ignored files
        are left out). Your checkout is not changed.
      </p>
      <form onSubmit={submit}>
        <label>
          Base branch or commit{' '}
          <input
            role="combobox"
            list="local-bases"
            className="mono"
            value={base}
            placeholder="origin/main or a commit SHA"
            onChange={(e) => setBase(e.target.value)}
          />
        </label>
        <datalist id="local-bases">
          {bases.branches.map((b) => (
            <option key={b} value={b} />
          ))}
        </datalist>
        <button type="submit" disabled={creation.busy || !base.trim()}>
          Start reviewing my changes
        </button>
      </form>
      <p className="faint">
        Diffs against the merge-base of your work and this base
        {bases.defaultBase === null ? (
          ': no default branch found, so pick one'
        ) : (
          <>
            {' '}
            (default: <span className="mono">{bases.defaultBase}</span>, origin's default branch)
          </>
        )}
        .
      </p>
      <CreationProgress creation={creation} />
    </>
  );
}
