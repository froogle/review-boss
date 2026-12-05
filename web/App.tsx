import { type JSX, useEffect, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { fuzzyMatch } from '../shared/fuzzy';
import { getJson, postJson, type Repo, type Session } from './api';
import { RepoStart } from './RepoStart';
import { SessionCard } from './SessionCard';
import { RecreateWorkspace } from './SessionCreation';
import { SessionView } from './SessionView';
import { RepoFolders, type Settings, SettingsButton, useSettings } from './Settings';
import { Spinner } from './Spinner';
import { UpdateBanner } from './UpdateBanner';

export function App(): JSX.Element {
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [reposError, setReposError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const reposRequest = useRef(0);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [current, setCurrent] = useState<Repo | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const settingsState = useSettings();

  // Keeps the current list on screen while it reloads (#37). Only the latest request may land: a
  // reload or a folder save that started later wins over one still in flight.
  function loadRepos() {
    const request = ++reposRequest.current;
    const latest = () => request === reposRequest.current;
    setReposError(null);
    setRefreshing(true);
    getJson<Repo[]>('/api/repos')
      .then(
        (list) => latest() && setRepos(list),
        (e: unknown) => latest() && setReposError(errorMessage(e)),
      )
      .finally(() => latest() && setRefreshing(false));
  }

  function showRepos(list: Repo[]) {
    reposRequest.current += 1;
    setRepos(list);
    setReposError(null);
    setRefreshing(false);
  }

  function loadHome() {
    loadRepos();
    setSessionsError(null);
    getJson<Session[]>('/api/sessions').then(setSessions, (e: unknown) =>
      setSessionsError(errorMessage(e)),
    );
  }

  useEffect(loadHome, []);

  async function open(repo: Repo) {
    await postJson('/api/repos/open', { path: repo.path }).catch(() => {
      // Only records it as recently opened: open the repo even if that fails.
    });
    setCurrent(repo);
  }

  // In a session the gear sits in the session header; elsewhere at the page's top right (#36).
  const settings = <SettingsButton {...settingsState} onRepos={showRepos} />;
  const inSession = session?.worktreeOk === true;
  const removeSession = (id: number) => setSessions((list) => list.filter((x) => x.id !== id));
  return (
    <>
      <UpdateBanner checkForUpdates={settingsState.settings?.checkForUpdates ?? true} />
      {screen()}
      {!inSession && settings}
    </>
  );

  function screen() {
    if (session && !session.worktreeOk)
      return <RecreateWorkspace session={session} onSession={setSession} />;

    if (session) {
      return (
        <SessionView
          session={session}
          settings={settings}
          onSession={setSession}
          onClosed={() => {
            setSession(null);
            setCurrent(null);
            loadHome();
          }}
        />
      );
    }

    if (current) return <RepoStart repo={current} onSession={setSession} />;

    return (
      <main className="home">
        {sessionsError !== null && (
          <p role="alert">Could not list the open sessions: {sessionsError}</p>
        )}
        {sessions.length > 0 && (
          <>
            <h2>Open sessions</h2>
            <ul aria-label="Open sessions" className="rows card-grid sessions">
              {sessions.map((s) => (
                <SessionCard
                  key={s.id}
                  session={s}
                  onOpen={() => setSession(s)}
                  onClosed={() => removeSession(s.id)}
                />
              ))}
            </ul>
          </>
        )}
        <h1>Pick a repo</h1>
        {settingsState.settings && (
          <ScanFolders
            settings={settingsState.settings}
            onSaved={settingsState.setSettings}
            onRepos={showRepos}
            refreshing={refreshing}
            onRefresh={loadRepos}
          />
        )}
        {repoList()}
        <p className="credit">
          © 2026, Peter Wright ·{' '}
          <a
            href="https://github.com/froogle/review-boss"
            target="_blank"
            rel="noopener noreferrer"
          >
            GitHub
          </a>
        </p>
      </main>
    );
  }

  // The skeleton shows only before the first list; after that a failed reload shows its error above
  // the list it kept (#37).
  function repoList(): JSX.Element {
    if (repos === null && reposError === null) {
      return (
        <div className="panel" aria-busy="true" aria-label="Loading repos">
          <div className="skeleton" />
          <div className="skeleton" />
          <div className="skeleton" />
        </div>
      );
    }
    return (
      <>
        {reposError !== null && (
          <div role="alert" className="error-state">
            Could not list repos
            <pre>{reposError}</pre>
            <button onClick={loadRepos}>Retry</button>
          </div>
        )}
        {repos?.length === 0 && (
          <div className="empty-state">
            <strong>No git repos found under these folders.</strong>
          </div>
        )}
        {repos && repos.length > 0 && <RepoList repos={repos} onOpen={(repo) => void open(repo)} />}
      </>
    );
  }
}

// Which folders the list was scanned from; Change opens the Settings folder form in place.
function ScanFolders({
  settings,
  onSaved,
  onRepos,
  refreshing,
  onRefresh,
}: {
  settings: Settings;
  onSaved: (s: Settings) => void;
  onRepos: (repos: Repo[]) => void;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <p className="scan-folders">
        <span>
          {settings.roots.length === 0
            ? 'No repo folders set'
            : `Scanning ${settings.roots.join(', ')} · depth ${settings.scanDepth}`}
        </span>
        {' · '}
        <button className="btn-subtle" aria-expanded={open} onClick={() => setOpen(!open)}>
          Change
        </button>
        {settings.roots.length > 0 && (
          <>
            {' · '}
            {/* aria-disabled, not disabled: a disabled button would drop keyboard focus. */}
            <button
              className="btn-subtle"
              aria-disabled={refreshing}
              onClick={() => !refreshing && onRefresh()}
            >
              {refreshing && (
                <>
                  <Spinner />{' '}
                </>
              )}
              Refresh
            </button>
          </>
        )}
      </p>
      {open && <RepoFolders settings={settings} onSaved={onSaved} onRepos={onRepos} />}
    </>
  );
}

// The scanned repos under a filter box. The filter lives here, so leaving the picker resets it.
function RepoList({ repos, onOpen }: { repos: Repo[]; onOpen: (repo: Repo) => void }) {
  const [filter, setFilter] = useState('');
  const shown = repos.filter((repo) => fuzzyMatch(filter, repo.name));
  return (
    <>
      <input
        type="search"
        aria-label="Filter repos"
        placeholder="Filter by name"
        className="repo-filter"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      {shown.length === 0 ? (
        <p role="status" className="empty-state">
          No repos match '{filter}'
        </p>
      ) : (
        <ul aria-label="Repos" className="rows card-grid repos">
          {shown.map((repo) => (
            <li key={repo.path}>
              <button onClick={() => onOpen(repo)}>
                <strong>{repo.name}</strong> <small className="mono">{repo.path}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
