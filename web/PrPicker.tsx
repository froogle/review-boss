import { type JSX, type SubmitEvent, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { getJson, type PrSummary, type Repo, type Session } from './api';
import { PrFilterBar, usePrFilters } from './PrFilters';
import { CreationProgress, useSessionCreation } from './SessionCreation';

// The "Open a PR" side of the repo screen (RepoStart).
export function PrPicker({
  repo,
  onSession,
}: {
  repo: Repo;
  onSession: (s: Session) => void;
}): JSX.Element {
  const [prs, setPrs] = useState<PrSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const prFilters = usePrFilters(repo.path);
  const { url, filtered } = prFilters;
  const [attempt, setAttempt] = useState(0);
  const creation = useSessionCreation(onSession);
  const busy = creation.busy;

  useEffect(() => {
    let current = true;
    setPrs(null);
    setLoadError(null);
    getJson<PrSummary[]>(url).then(
      (p) => current && setPrs(p),
      (e: unknown) => current && setLoadError(errorMessage(e)),
    );
    return () => {
      current = false;
    };
  }, [url, attempt]);

  const load = () => setAttempt((n) => n + 1);

  return (
    <>
      <div className="mode-panel-head">
        <h2>Open a pull request</h2>
        <PastedPr busy={busy} onOpen={(pr) => void creation.start(repo.path, pr)} />
      </div>
      <CreationProgress creation={creation} />
      <PrFilterBar prFilters={prFilters} />
      <PrList
        prs={prs}
        loadError={loadError}
        filtered={filtered}
        busy={busy}
        onRetry={load}
        onClear={prFilters.clearAll}
        onOpen={(n) => void creation.start(repo.path, n)}
      />
    </>
  );
}

// Opens a PR that isn't in the list, by its URL or number.
function PastedPr({ busy, onOpen }: { busy: boolean; onOpen: (pr: string) => void }) {
  const [pasted, setPasted] = useState('');
  function submit(e: SubmitEvent) {
    e.preventDefault();
    if (pasted.trim()) onOpen(pasted.trim());
  }
  return (
    <form onSubmit={submit}>
      <label>
        PR URL or number <input value={pasted} onChange={(e) => setPasted(e.target.value)} />
      </label>
      <button type="submit" disabled={busy}>
        Open PR
      </button>
    </form>
  );
}

// The open PRs (each opens a session), or why there are none.
function PrList({
  prs,
  loadError,
  filtered,
  busy,
  onRetry,
  onClear,
  onOpen,
}: {
  prs: PrSummary[] | null;
  loadError: string | null;
  filtered: boolean;
  busy: boolean;
  onRetry: () => void;
  onClear: () => void;
  onOpen: (pr: number) => void;
}): JSX.Element {
  if (loadError !== null) {
    return (
      <div role="alert" className="error-state">
        Could not load open PRs
        <pre>{loadError}</pre>
        <button onClick={onRetry}>Retry</button>
      </div>
    );
  }
  if (prs === null) {
    return (
      <div className="panel" aria-busy="true" aria-label="Loading PRs">
        <div className="skeleton" />
        <div className="skeleton" />
        <div className="skeleton" />
      </div>
    );
  }
  if (filtered && prs.length === 0) {
    return (
      <div className="empty-state">
        <strong>No open PRs match these filters</strong>
        <button onClick={onClear}>Clear filters</button>
      </div>
    );
  }
  if (prs.length === 0) {
    return (
      <div className="empty-state">
        <strong>No open PRs</strong>
        Paste a PR URL or number above to open one anyway.
      </div>
    );
  }
  const match = prs.length === 1 ? ' matches' : ' match';
  return (
    <>
      <p className="muted pr-count">
        {prs.length} open PR{prs.length === 1 ? '' : 's'}
        {filtered ? match : ''}
      </p>
      <ul aria-label="Open PRs" className="rows card-grid prs">
        {prs.map((pr) => (
          <li key={pr.number}>
            <PrButton pr={pr} busy={busy} onOpen={onOpen} />
          </li>
        ))}
      </ul>
    </>
  );
}

function PrButton({
  pr,
  busy,
  onOpen,
}: {
  pr: PrSummary;
  busy: boolean;
  onOpen: (pr: number) => void;
}) {
  return (
    <button disabled={busy} onClick={() => onOpen(pr.number)}>
      <strong>
        #{pr.number} {pr.title}
      </strong>{' '}
      <small>
        {pr.isDraft && <span className="badge pr-draft">Draft</span>}
        {pr.author} · +{pr.additions} −{pr.deletions} · {pr.changedFiles} files
      </small>
    </button>
  );
}
