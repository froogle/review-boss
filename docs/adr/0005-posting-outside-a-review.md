# ADR 0005: Posting in review threads outside a review

- Status: accepted
- Date: 2026-12-04
- Tickets: #81 (reply), #82 (resolve); spec #79
- Verified against: `gh` 2.102.1, GitHub.com's GraphQL schema as of 2026-12-03.

## Context

Until #79, review-boss wrote to GitHub only by posting a review (ADR 0003). Follow-ups are replies that go out with the next review. On the Follow-ups tab (#80), the user now wants to answer a thread in their own words **straight away**, without submitting a review (**Comment**), and later to resolve it (#82).

## Decision

`GitHub.replyToThread(repo, threadNodeId, body)` (`server/github.ts`) sends `addPullRequestReviewThreadReply` with the thread's node ID and the body, and **no `pullRequestReviewId`**. Like every GraphQL call, the request goes through the temp request file (ADR 0003). It reads back the new comment's `fullDatabaseId` (kept as text, as in ADR 0003), `url` and `state`. The slug is not needed: the node ID names the thread.

The route `POST /api/sessions/:id/threads/:nodeId/reply` posts the reply, then fetches the PR's threads again and returns the same list as `GET review-threads`, plus a `warning`. If that fetch fails, the reply still counts as posted, and the last stored threads come back with the error.

### A reply GitHub did not publish

A reply sent with no review is published at once, **unless the user has a pending review on the PR**. Then GitHub adds the reply to that pending review (state `PENDING`). It is published only when the user submits that review, and is deleted with it. The adapter reports `pending: true` when the readback `state` is `PENDING`. Any other state counts as published; a missing state counts as unread (below). The route answers 200 with a warning saying the reply went into the user's pending review on GitHub and will be published when they submit it. The UI clears the box and shows the warning on the thread, so the reply is not sent twice.

Consequences of a pending reply: thread reads leave out pending comments (`toThreadComment`), so after the refetch the thread looks unchanged. It stays on the Follow-ups tab, its pushback is not cleared, and the follow-up agent may still answer it. A second Comment also goes into the pending review.

### Errors

- If the `gh` run fails (it exits non-zero, carrying its output), GitHub or `gh` refused the request. The adapter throws `GhPostError` with GitHub's message, by ADR 0003's error-text rule. The route answers 502, "GitHub did not post the reply: …". The UI keeps the typed text.
- In any other failure (`gh` succeeded but its answer can't be read, or it was cut off by the timeout), GitHub may have posted the reply. The adapter throws `ReplyUnconfirmed`. The route answers 200 with the refetched list and a warning to check the thread before sending again. The UI clears the box, so a blind resend is not offered. One edge case: a failure to write the request file before `gh` runs is also reported as unconfirmed.

### Resolving a thread (#82)

`GitHub.resolveThread(repo, threadNodeId)` sends `resolveReviewThread` with `threadId` (no `resolutionReason`, which is for Copilot reviews) through the request file, and reads back `thread { isResolved }`. Resolving a resolved thread again succeeds and changes nothing (live check below), so a resolve has no "may have happened" case. Every failure is a `GhPostError`, whether GitHub or `gh` refused, or the answer can't be read or doesn't show `isResolved: true`. The user can simply try again.

The route `POST /api/sessions/:id/threads/:nodeId/resolve` (no body) resolves the thread. Only once that succeeds, it discards every unposted follow-up draft on the thread (state suggested or accepted) in one statement. It does this in every session, because the node ID names one GitHub thread. Posted drafts stay. Then it fetches the threads again and returns the same list as `GET review-threads`, so the thread drops off the threads to answer. If GitHub refuses, the route answers 502, "GitHub did not resolve the thread: …", and nothing is discarded. If the fetch fails after a resolve, the resolve still counts, and the last stored threads come back with the error. Who may resolve is GitHub's call: the PR's author, or anyone with write access. A refusal is shown with GitHub's message.

**Resolve with text** is done by the UI: reply, then resolve.

- If the reply fails, the text stays and nothing is resolved.
- If the reply posts but the resolve fails, the box clears, and the thread shows the error and **Retry resolve**, which only resolves. The UI then swaps in the reply's thread list only if it still lists the thread. Otherwise, the thread, its error and Retry would leave the list: someone else's thread is no longer to answer once my reply is the newest.
- A reply that went into the pending review, or couldn't be confirmed, is still followed by the resolve. Its warning then outlives the thread as a notice at the top of the drafts panel, which stays even when the Follow-ups tab goes away.

## Live check

Done once by hand on a throwaway PR in this repo (#86) on 2026-12-04, calling the real `ghGitHub(...).replyToThread` (checkpoint C3):

- **No pending review:** the result was `pending: false`. Read back over GraphQL, the comment's state was `SUBMITTED`, it had a `publishedAt`, and its review was `COMMENTED`. **Published at once.**
- **With a pending review** (created through REST with no event): the result was `pending: true`. The comment's state was `PENDING`, its `publishedAt` was null, and its review was `PENDING`. **The reply went into the pending review.** Deleting that review removed the reply.

Resolving, done once by hand on the same PR (#86) on 2026-12-04, calling the real `ghGitHub(...).resolveThread` (checkpoint C5), with the PR's author as the viewer:

- **An open thread:** no error. Read back over GraphQL, the thread had `isResolved: true`, `resolvedBy` the viewer. **Resolved.**
- **The same thread again:** no error, and nothing changed. **Resolving is idempotent**, so retrying is safe.
- **An unknown node ID:** the error carried GitHub's message, "Could not resolve to a node with the global id of '…'".

The PR was then closed and its branch deleted.

## Consequences

- Review-boss can now write to GitHub outside a review: a Comment is visible to the PR's participants at once, with no confirmation dialog (spec #79, user story 14).
- Review-boss can resolve threads (Resolve), again without a confirmation dialog. It cannot unresolve them (out of scope).
- Resolving discards the thread's unposted follow-ups, so a stale answer can't go out with the next review. A follow-up on a thread resolved on GitHub outside review-boss is not discarded. It stays on the Drafts tab for the user to decide.
- ADR 0003 still holds for posting reviews. Its "Threads are never resolved by a post" is about `postReview` and points here.
