import type { JSX, RefObject } from 'react';

import type { Session } from './api';
import type { DraftsApi } from './draftQueue';
import { draftCardIn, DraftQueue } from './Drafts';
import { ExportReview } from './LocalSession';
import { PostReview } from './PostReview';
import type { ReviewFocus } from './reviewFocus';
import { repoName } from './SessionHeader';
import { keyIsTaken } from './sessionPanels';

// The session's right panel: the draft queue, with posting (or, for a local session, the
// export) in its footer.
export function DraftsPanel({
  panelRef,
  session,
  drafts,
  focus,
}: {
  panelRef: RefObject<HTMLElement | null>;
  session: Session;
  drafts: DraftsApi;
  focus: ReviewFocus;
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

  return (
    <aside ref={panelRef} className="session-drafts" aria-label="Drafts" onKeyDown={onDraftsKey}>
      <div className="session-drafts-body">
        <DraftQueue drafts={drafts} />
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
