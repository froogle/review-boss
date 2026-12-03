import { type JSX, useState } from 'react';

import type { Draft, ReviewThread, ReviewThreadList } from './api';
import { type DraftsApi, where } from './draftQueue';
import { DraftQueue, FollowUpCard, PublishCount } from './Drafts';
import { FollowUpThreadComments } from './ReviewThreadView';

// Whether the drafts panel splits into Drafts and Follow-ups tabs (#80): on a PR session with
// threads to answer, or when they could not be refreshed (the tab shows why).
export const hasFollowUpsTab = (list: ReviewThreadList | null): list is ReviewThreadList =>
  list !== null && (list.toAnswer.length > 0 || list.error !== null);

// The drafts panel's two tabs (#80), under the publish count, which stays in view on both. Drafts
// is today's queue without the follow-ups whose thread is listed; those show under their thread on
// the Follow-ups tab.
export function DraftsTabs({
  drafts,
  list,
}: {
  drafts: DraftsApi;
  list: ReviewThreadList;
}): JSX.Element {
  const [tab, setTab] = useState<'drafts' | 'follow-ups'>('drafts');
  const listed = new Set(list.toAnswer.map((t) => t.nodeId));
  const unlisted = drafts.followUps.filter((d) => !listed.has(d.followUp?.threadNodeId ?? null));
  const tabs = [
    { key: 'drafts', label: `Drafts (${drafts.drafts.length + unlisted.length})` },
    { key: 'follow-ups', label: `Follow-ups (${list.toAnswer.length})` },
  ] as const;
  return (
    <>
      <PublishCount drafts={drafts} />
      <div role="tablist" aria-label="Drafts and follow-ups" className="code-tabs">
        {tabs.map((t) => (
          <button
            key={t.key}
            role="tab"
            aria-selected={tab === t.key}
            className="code-tab"
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        {tab === 'drafts' ? (
          <DraftQueue drafts={drafts} followUps={unlisted} count={false} />
        ) : (
          <FollowUps drafts={drafts} list={list} />
        )}
      </div>
    </>
  );
}

// The threads to answer, read-only, each with its follow-up drafts.
function FollowUps({ drafts, list }: { drafts: DraftsApi; list: ReviewThreadList }) {
  return (
    <section className="panel">
      <h2>Follow-ups</h2>
      {list.error !== null && (
        <p role="alert">Could not refresh the threads from GitHub: {list.error}</p>
      )}
      <ul aria-label="Threads to answer" className="rows review-cards">
        {list.toAnswer.map((t) => (
          <ThreadToAnswer
            key={t.id}
            thread={t}
            followUps={drafts.followUps.filter((d) => d.followUp?.threadNodeId === t.nodeId)}
            drafts={drafts}
          />
        ))}
      </ul>
    </section>
  );
}

function ThreadToAnswer({
  thread: t,
  followUps,
  drafts,
}: {
  thread: ReviewThread;
  followUps: Draft[];
  drafts: DraftsApi;
}) {
  const root = t.comments[0];
  if (!root) throw new Error(`Review thread ${t.id} has no comments`);
  const place = t.fileLevel
    ? `${t.path} (whole file)`
    : where(t.path, { line: t.startLine ?? t.line, endLine: t.line });
  return (
    <li aria-label={`Thread by ${root.author} on ${place}`} className="review-card accent-left">
      <div className="review-card-meta">
        <span>{place}</span>
        {t.outdated && <span className="badge">outdated</span>}
        <a href={root.url} target="_blank" rel="noopener noreferrer">
          View thread on GitHub
        </a>
      </div>
      <FollowUpThreadComments
        thread={{
          missing: false,
          url: root.url,
          path: t.path,
          line: t.line,
          startLine: t.startLine,
          fileLevel: t.fileLevel,
          resolved: t.resolved,
          outdated: t.outdated,
          comments: t.comments,
          answering: followUps[0]?.followUp?.commentId ?? '',
        }}
      />
      {followUps.length > 0 && (
        <ul aria-label="Follow-up drafts" className="rows review-cards">
          {followUps.map((d) => (
            <FollowUpCard key={d.id} draft={d} drafts={drafts} inThread />
          ))}
        </ul>
      )}
    </li>
  );
}
