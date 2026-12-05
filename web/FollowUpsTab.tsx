import { type JSX, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import {
  type Draft,
  postJson,
  type ReviewThread,
  type ReviewThreadList,
  type ThreadReplyResult,
} from './api';
import { type DraftsApi, where } from './draftQueue';
import { draftCardIn, DraftQueue, FollowUpCard, PublishCount } from './Drafts';
import { decideAndMoveOn, type ReviewFocus, ReviewFocusProvider, stepIn } from './reviewFocus';
import { FollowUpThreadComments } from './ReviewThreadView';

// Whether the drafts panel splits into Drafts and Follow-ups tabs (#80): on a PR session with
// threads to answer, or when they could not be refreshed (the tab shows why).
export const hasFollowUpsTab = (list: ReviewThreadList | null): list is ReviewThreadList =>
  list !== null && (list.toAnswer.length > 0 || list.error !== null);

export type DraftsTab = 'drafts' | 'follow-ups';

// A listed thread's follow-up drafts.
const followUpsOf = (t: ReviewThread, drafts: DraftsApi): Draft[] =>
  drafts.followUps.filter((d) => d.followUp?.threadNodeId === t.nodeId);

// The Follow-ups tab's follow-up drafts, as they show: thread by thread, in listing order.
export const listedFollowUps = (list: ReviewThreadList, drafts: DraftsApi): Draft[] =>
  list.toAnswer.flatMap((t) => followUpsOf(t, drafts));

// The Follow-ups tab's review focus (#83): the session's, with its own current draft, which j / k
// move through `order` (listedFollowUps) and accepting or discarding moves on from, as on the
// Drafts tab. The moved-to card gets focus.
export function useFollowUpsFocus(
  focus: ReviewFocus,
  order: Draft[],
  setState: DraftsApi['setState'],
): ReviewFocus {
  const [current, setCurrent] = useState<number | null>(null);
  const [focusReq, setFocusReq] = useState<{ id: number; n: number } | null>(null);
  useEffect(() => {
    const panel = document.querySelector('.session-drafts');
    if (focusReq && panel) draftCardIn(panel, focusReq.id)?.focus();
  }, [focusReq]);
  const moveTo = (d: Draft | null) => {
    setCurrent(d?.id ?? null);
    if (d) setFocusReq((r) => ({ id: d.id, n: (r?.n ?? 0) + 1 }));
  };
  return {
    ...focus,
    current,
    next: () => moveTo(stepIn(order, current, 1)),
    prev: () => moveTo(stepIn(order, current, -1)),
    decide: (id, state) =>
      decideAndMoveOn(
        order.filter((d) => d.state === 'suggested'),
        { id, state },
        setState,
        moveTo,
      ),
  };
}

// What a thread needs to reply and resolve (#81, #82): the session, where the refetched list goes,
// and where a warning goes that must outlive the thread (it was resolved after a reply GitHub
// didn't publish).
interface ThreadActions {
  sessionId: number;
  onThreads: (list: ReviewThreadList) => void;
  onNotice: (text: string) => void;
}

// The drafts panel's two tabs (#80), under the publish count, which stays in view on both. Drafts
// is today's queue without the follow-ups whose thread is listed; those show under their thread on
// the Follow-ups tab, in its own review focus (useFollowUpsFocus).
export function DraftsTabs({
  drafts,
  list,
  actions,
  tab,
  onTab,
  followUpsFocus,
}: {
  drafts: DraftsApi;
  list: ReviewThreadList;
  actions: ThreadActions;
  tab: DraftsTab;
  onTab: (tab: DraftsTab) => void;
  followUpsFocus: ReviewFocus;
}): JSX.Element {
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
            onClick={() => onTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        {tab === 'drafts' ? (
          <DraftQueue drafts={drafts} followUps={unlisted} count={false} />
        ) : (
          <ReviewFocusProvider value={followUpsFocus}>
            <FollowUps drafts={drafts} list={list} actions={actions} />
          </ReviewFocusProvider>
        )}
      </div>
    </>
  );
}

// The threads to answer, each with its follow-up drafts and a box to reply in.
function FollowUps({
  drafts,
  list,
  actions,
}: {
  drafts: DraftsApi;
  list: ReviewThreadList;
  actions: ThreadActions;
}) {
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
            followUps={followUpsOf(t, drafts)}
            drafts={drafts}
            actions={actions}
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
  actions,
}: {
  thread: ReviewThread;
  followUps: Draft[];
  drafts: DraftsApi;
  actions: ThreadActions;
}) {
  const root = t.comments[0];
  if (!root) throw new Error(`Review thread ${t.id} has no comments`);
  const nodeId = t.nodeId;
  if (nodeId === null) throw new Error(`Review thread ${t.id} has no node id`);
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
      <ThreadBox
        nodeId={nodeId}
        url={`/api/sessions/${actions.sessionId}/threads/${encodeURIComponent(nodeId)}`}
        onThreads={(list) => {
          actions.onThreads(list);
          drafts.reload();
        }}
        onNotice={(text) => actions.onNotice(`${place}: ${text}`)}
      />
    </li>
  );
}

// An empty box to reply in the thread straight away (#81) or resolve it (#82), separate from any
// follow-up draft. Resolve posts the text first, if there is any. A reply that posted clears the
// box, with the server's warning if it isn't published (lifted to the panel if the thread is then
// resolved); one that failed keeps the text. A resolve that failed after a reply offers Retry
// resolve, which only resolves.
function ThreadBox({
  nodeId,
  url,
  onThreads,
  onNotice,
}: {
  nodeId: string;
  url: string;
  onThreads: (list: ReviewThreadList) => void;
  onNotice: (text: string) => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(false);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setRetry(false);
    try {
      await action();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function reply(): Promise<ThreadReplyResult> {
    const result = await postJson<ThreadReplyResult>(`${url}/reply`, { body: text });
    setText('');
    setWarning(result.warning);
    return result;
  }
  async function resolveOnly(notice: string | null) {
    onThreads(await postJson<ReviewThreadList>(`${url}/resolve`));
    if (notice !== null) onNotice(notice);
  }
  const comment = () => run(async () => onThreads(await reply()));
  const resolve = () =>
    run(async () => {
      if (text.trim() === '') return resolveOnly(warning);
      const replied = await reply();
      try {
        await resolveOnly(replied.warning);
      } catch (e) {
        // Show the posted reply, unless the refetched list no longer holds this thread.
        if (replied.toAnswer.some((t) => t.nodeId === nodeId)) onThreads(replied);
        setRetry(true);
        throw e;
      }
    });
  const retryResolve = () =>
    run(async () => {
      try {
        await resolveOnly(warning);
      } catch (e) {
        setRetry(true);
        throw e;
      }
    });

  return (
    <div>
      <textarea aria-label="Your reply" value={text} onChange={(e) => setText(e.target.value)} />
      <button type="button" disabled={busy || text.trim() === ''} onClick={() => void comment()}>
        Comment
      </button>
      <button type="button" disabled={busy} onClick={() => void resolve()}>
        Resolve
      </button>
      {warning !== null && <p role="alert">{warning}</p>}
      {error !== null && <p role="alert">{error}</p>}
      {retry && (
        <button type="button" disabled={busy} onClick={() => void retryResolve()}>
          Retry resolve
        </button>
      )}
    </div>
  );
}
