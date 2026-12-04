import { type JSX, type RefObject, useState } from 'react';

import type { ReviewThreadList, Session } from './api';
import type { DraftsApi } from './draftQueue';
import { draftCardIn, DraftQueue } from './Drafts';
import { DraftsTabs, hasFollowUpsTab } from './FollowUpsTab';
import { ExportReview } from './LocalSession';
import { PostReview } from './PostReview';
import type { ReviewFocus } from './reviewFocus';
import { repoName } from './SessionHeader';
import { keyIsTaken } from './sessionPanels';

// The session's right panel: the draft queue (split into Drafts and Follow-ups tabs when the PR
// has threads to answer, #80), with posting (or, for a local session, the export) in its footer.
// `threads`: the PR's review threads, null for a local session or until they load.
export function DraftsPanel({
  panelRef,
  session,
  drafts,
  focus,
  threads,
  onThreads,
}: {
  panelRef: RefObject<HTMLElement | null>;
  session: Session;
  drafts: DraftsApi;
  focus: ReviewFocus;
  threads: ReviewThreadList | null;
  onThreads: (list: ReviewThreadList) => void; // a thread action's refetched list (#81)
}): JSX.Element {
  // With focus in the drafts panel (not typing): j / k next / previous draft, a / d accept /
  // discard the current one (through its own buttons, so the spinner and errors show) (#41).
  function onDraftsKey(e: React.KeyboardEvent<HTMLElement>) {
    if (!['a', 'd', 'j', 'k'].includes(e.key) || keyIsTaken(e)) return;
    e.preventDefault();
    if (e.key === 'j') {
      focus.next();
      return;
    }
    if (e.key === 'k') {
      focus.prev();
      return;
    }
    const card = focus.current === null ? undefined : draftCardIn(e.currentTarget, focus.current);
    card
      ?.querySelector<HTMLButtonElement>(
        e.key === 'a' ? 'button[data-action="accept"]' : 'button[data-action="discard"]',
      )
      ?.click();
  }

  // Warnings from threads that have left the list (#82); kept here, as the tabs may go with them.
  const [notices, setNotices] = useState<string[]>([]);

  return (
    <aside ref={panelRef} className="session-drafts" aria-label="Drafts" onKeyDown={onDraftsKey}>
      <div className="session-drafts-body">
        {notices.map((n, i) => (
          <p key={i} role="status">
            {n}
          </p>
        ))}
        {hasFollowUpsTab(threads) ? (
          <DraftsTabs
            drafts={drafts}
            list={threads}
            actions={{
              sessionId: session.id,
              onThreads,
              onNotice: (n) => setNotices((ns) => [...ns, n]),
            }}
          />
        ) : (
          <DraftQueue drafts={drafts} />
        )}
      </div>
      <footer className="session-drafts-footer">
        {session.kind === 'local' ? (
          <ExportReview
            sessionId={session.id}
            fileName={`review-${repoName(session.repo)}-local-${session.id}.md`}
          />
        ) : (
          <PostReview sessionId={session.id} onPosted={drafts.reload} />
        )}
      </footer>
    </aside>
  );
}
