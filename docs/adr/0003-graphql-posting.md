# ADR 0003: Posting reviews through a GraphQL pending review

- Status: accepted
- Date: 2026-11-30
- Ticket: #19 (parent #18)
- Verified against: `gh` 2.102.1, GitHub.com's GraphQL schema as of 2026-11-30.

## Context

Review-boss posted a review with one REST call (`POST repos/<owner>/<repo>/pulls/<n>/reviews`). #18 needs more than that call can carry: follow-ups are **replies to existing threads**, and they have to go out in the same review as the new comments. REST can only create new comments in a review. GraphQL can add replies to a review while it is still pending.

## Decision

`ghGitHub.postReview` (`server/github.ts`) posts through a pending review. Each step is one `gh api graphql --input <file>` call, with the request (`{query, variables}`) written to a temp file in `<REVIEW_BOSS_HOME>/tmp` and removed afterwards:

1. Read the PR's node ID: `repository(owner, name) { pullRequest(number) { id } }`.
2. `addPullRequestReview` with `pullRequestId` and `commitOID` (the session head) and **no event**, so the review stays pending.
3. `addPullRequestReviewThread` for each inline comment, one at a time and in order. Every thread is on the head (`RIGHT`) side; a multi-line comment also sends `startLine`/`startSide`.
   Then (since #24) `addPullRequestReviewThreadReply` for each accepted follow-up, one at a time and in order: `pullRequestReviewId`, the thread's node ID (`PRRT_…`) and the follow-up's body exactly as accepted. Threads are never resolved by a post (replying and resolving outside a review: ADR 0005).
4. `submitPullRequestReview` with the event (Comment, Request changes or Approve) and the body. "Comments outside the diff" stay in the body, as before.

Failure rules:

- If step 1 or 2 fails, nothing is deleted. In particular, if the user already has a pending review on the PR, GitHub refuses the create (one pending review per user per PR) and the user's review is left as it is. Only a review this post created is ever deleted.
- If step 3 (a thread or a reply) or 4 fails, the post deletes its pending review (`deletePullRequestReview`) and reports GitHub's error. If that delete fails too, the message says the review "could not be removed and may still be on GitHub, pending or submitted": a submit can succeed on GitHub even when we see a failure (a timeout, unreadable output).
- If the create succeeds but its output can't be read, there is a review we can't name and so can't delete. The message says a pending review may have been left on GitHub.
- Error text: when GitHub answers with errors, `gh` puts the response body on stdout and exits 1, even for an HTTP 200 with `errors[]`. The adapter shows the body's `errors[].message` values (and a top-level `message`, for REST-style bodies), else `gh`'s stderr, else the error itself (#14).

IDs: the review's ID and each new comment's ID are GitHub's `fullDatabaseId`, the same number the REST API uses as `id`. It is a 64-bit integer that GraphQL sends as a string, and review-boss keeps it as a string. `databaseId` is deprecated because it is only 32-bit: real review IDs already exceed it. `posted_reviews.github_review_id` stays an `INTEGER` column. SQLite stores the string as an exact integer, and it is read back with `CAST(... AS TEXT)`, so it never passes through a JavaScript number.

User text (bodies, paths) only ever travels in the request file. With `-F` fields, `gh` would read a value starting with `@` as a file name, and would turn numbers and `true`/`false` into typed values.

## The pending-review reply test

#18 depends on GitHub accepting a reply to an existing thread into a pending review. This was checked on **a private test PR** before this change, with nothing ever published:

- `addPullRequestReview` with no event created a review in state `PENDING`.
- `addPullRequestReviewThreadReply` with that review's `pullRequestReviewId` and an existing thread's ID added the reply. It came back `PENDING`, unpublished, belonging to the pending review, and showed in the thread as a pending comment replying to the thread's first comment.
- `deletePullRequestReview` removed the review and its reply; the thread was as before.

Result: **replies can join a pending review**, so follow-ups can be posted in the same review as new comments, and the REST fallback in #18 isn't needed.

Confirmed for #24 on this repo's scratch PR #25 (closed): a reply added to a pending review is **published when the review is submitted**, in the same thread (same thread ID; REST `in_reply_to_id` is the thread's first comment), as part of the submitted review. Its `publishedAt` is the submit time; its `createdAt` is when it was added to the pending review, which is why thread comments are ordered by `publishedAt` (#23). Its `fullDatabaseId` is its REST ID.

Known limitation: a review whose only content is replies, with an empty summary, hasn't been checked against GitHub (GraphQL takes the body as optional; the REST create requires one for a Comment review). Review-boss never adds text in the user's name: if GitHub refuses the submit, the pending review is deleted and GitHub's message is shown, and a summary can be added before posting again.

## Consequences

- A post takes 3 + N + M `gh` calls for N inline comments and M follow-up replies, instead of one.
- A failure partway through leaves nothing behind, apart from the cases where the message says otherwise.
- Posting returns each new comment's ID (#20 records them). Review threads are read over GraphQL too since #23, with every comment ID as `fullDatabaseId` text, so posted comments and thread comments compare as strings, with no conversion.
