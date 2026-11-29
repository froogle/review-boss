import { type JSX, type ReactNode, useState } from 'react';

import type { Draft, Session } from './api';
import { postableCount } from './draftQueue';
import { LargePrBadge } from './LargePrBadge';
import { RefreshSnapshotButton } from './LocalSession';
import type { Rebase } from './Rebase';
import type { ReviewFocus } from './reviewFocus';
import { sessionTitle } from './SessionCreation';
import { PanelIcon, type SessionPanels } from './sessionPanels';
import { Spinner } from './Spinner';

// The session header: the panel toggles, the PR, the code view toggle, the drafts count and
// Close session. `settings` is the Settings gear, shown at its end.
export function SessionHeader({
  session,
  rebase,
  panels,
  focus,
  hasFiles,
  drafts,
  onClose,
  settings,
}: {
  session: Session;
  rebase: Rebase;
  panels: SessionPanels;
  focus: ReviewFocus;
  hasFiles: boolean;
  drafts: Draft[];
  onClose: () => Promise<void>;
  settings: ReactNode;
}): JSX.Element {
  const { showRail } = panels;
  return (
    <header className="session-header">
      <button
        className="panel-toggle"
        aria-label="Agents and files"
        aria-pressed={showRail}
        onClick={panels.toggleRail}
        title={`${showRail ? 'Hide' : 'Show'} the agents and changed files ([)`}
      >
        <PanelIcon side="left" />
      </button>
      <SessionTitle session={session} />
      <span className="grow" />
      {session.kind === 'local' && <RefreshSnapshotButton rebase={rebase} />}
      <CodeViewToggle focus={focus} hasFiles={hasFiles} />
      <DraftsToggle panels={panels} drafts={drafts} />
      <CloseButton onClose={onClose} />
      {settings}
    </header>
  );
}

// Enters or leaves the code view; with nothing open and no changed files there is no code to show.
function CodeViewToggle({ focus, hasFiles }: { focus: ReviewFocus; hasFiles: boolean }) {
  const { full } = focus;
  return (
    <button
      aria-pressed={full}
      disabled={!full && !focus.code && !hasFiles}
      onClick={focus.toggleFull}
      title={full ? 'Back to the diagram (Esc)' : 'Full-screen code with drafts beside their lines'}
    >
      Code view
    </button>
  );
}

// Shows or hides the drafts panel; its badge counts the drafts that would be posted, of all.
function DraftsToggle({ panels, drafts }: { panels: SessionPanels; drafts: Draft[] }) {
  const { showDrafts } = panels;
  return (
    <button
      aria-pressed={showDrafts}
      onClick={panels.toggleDrafts}
      title={`${showDrafts ? 'Hide' : 'Show'} the draft queue (])`}
    >
      <PanelIcon side="right" />
      Drafts{' '}
      <span className="badge">
        {postableCount(drafts)}/{drafts.length}
      </span>
    </button>
  );
}

// The PR (linked to GitHub when it has one), its size badge, and the repo, SHAs and worktree.
function SessionTitle({ session }: { session: Session }) {
  return (
    <>
      <span className="session-mark" aria-hidden>
        #
      </span>
      <h1 className="truncate">
        {session.prUrl === null ? (
          sessionTitle(session)
        ) : (
          <a
            className="session-title-link"
            href={session.prUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open this pull request on GitHub (new tab)"
          >
            {sessionTitle(session)}
          </a>
        )}
      </h1>
      <LargePrBadge key={session.headSha} sessionId={session.id} />
      <span className="session-meta mono faint truncate" title={session.worktreePath}>
        {repoName(session.repo)} · {session.baseSha.slice(0, 7)}..
        {session.headSha.slice(0, 7)} ·{' '}
        <span className="session-worktree">{session.worktreePath}</span>
      </span>
    </>
  );
}

export const repoName = (path: string): string =>
  path.split('/').findLast((part) => part !== '') ?? path;

function CloseButton({ onClose }: { onClose: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  async function close() {
    setPending(true);
    try {
      await onClose();
    } finally {
      setPending(false);
    }
  }
  return (
    <button className="btn-subtle" disabled={pending} onClick={() => void close()}>
      {pending && <Spinner />}
      Close session
    </button>
  );
}
