import { errorMessage } from '../../shared/errors';
import type { Db } from '../db';
import type { Draft } from '../drafts';
import type { GitHub, RepoRow } from '../github';
import {
  getReviewThreads,
  type ReviewComment,
  type ReviewThread,
  type ReviewThreadList,
  syncReviewThreads,
} from '../reviewThreads';

// Pushback (#23): someone answered one of the viewer's GitHub review threads since the viewer last
// spoke there, and no follow-up answers that reply yet. The follow-up agent writes one per thread.

export interface Pushback {
  thread: ReviewThread;
  reply: ReviewComment; // the thread's newest comment: what a follow-up answers
}

// Whether a login is the viewer's: logins ignore case.
const isViewer = (viewer: string) => (login: string) =>
  login.toLowerCase() === viewer.toLowerCase();

// A reply a follow-up answers, as a key: its thread's node id and its comment id.
export const replyKey = (threadNodeId: string, commentId: string): string =>
  `${threadNodeId} ${commentId}`;

// The replies the follow-ups among `drafts` answer.
export function answeredReplies(drafts: Draft[]): Set<string> {
  const answered = new Set<string>();
  for (const { followUp } of drafts)
    if (followUp) answered.add(replyKey(followUp.threadNodeId, followUp.commentId));
  return answered;
}

// The threads with pushback. A thread has it when the viewer wrote its first comment (logins ignore
// case), it is unresolved, its newest comment is by someone else, and no follow-up in the PR history
// (`followUps`: any state, any session of the PR) answers that comment. Threads stored before #23
// have no node id to reply to, so never have pushback.
export function findPushback(
  threads: ReviewThread[],
  viewer: string,
  followUps: Draft[],
): Pushback[] {
  const mine = isViewer(viewer);
  const answered = answeredReplies(followUps);
  const found: Pushback[] = [];
  for (const thread of threads) {
    const root = thread.comments[0];
    // Stored oldest first (by time, then by id as a number), so the last is the newest.
    const reply = thread.comments.at(-1);
    if (
      !root ||
      !reply ||
      thread.resolved ||
      thread.nodeId === null ||
      !mine(root.author) ||
      mine(reply.author)
    )
      continue;
    if (!answered.has(replyKey(thread.nodeId, reply.id))) found.push({ thread, reply });
  }
  return found;
}

// The threads to answer (#80): unresolved, with a node id to reply to, and either started by the
// viewer (whoever spoke last) or started by someone else where the viewer commented and someone
// else commented after the viewer's last comment. Outdated threads count. Pushback is the part of
// these the follow-up agent answers.
function threadsToAnswer(threads: ReviewThread[], viewer: string): ReviewThread[] {
  const mine = isViewer(viewer);
  return threads.filter((thread) => {
    const authors = thread.comments.map((c) => c.author);
    const [root] = authors;
    if (root === undefined || thread.resolved || thread.nodeId === null) return false;
    if (mine(root)) return true;
    const last = authors.findLastIndex(mine);
    return last !== -1 && last < authors.length - 1;
  });
}

// The PR's review threads fetched again from GitHub, with the threads to answer. If the sync
// fails, the last stored threads stand in; if the viewer can't be read, none are to answer. Either
// way the error comes with them (the sync's, if both fail).
export async function reviewThreadList(
  deps: { db: Db; github: GitHub },
  repo: RepoRow,
  session: { id: number; prNumber: number },
): Promise<ReviewThreadList> {
  let threads: ReviewThread[];
  let error: string | null = null;
  try {
    threads = await syncReviewThreads(deps, repo, session);
  } catch (e) {
    threads = getReviewThreads(deps.db, session.id);
    error = errorMessage(e);
  }
  let toAnswer: ReviewThread[] = [];
  try {
    toAnswer = threadsToAnswer(threads, await deps.github.viewer(repo));
  } catch (e) {
    error ??= errorMessage(e);
  }
  return { threads, toAnswer, error };
}
