import type { Draft } from '../drafts';
import type { ReviewComment, ReviewThread } from '../reviewThreads';

// Pushback (#23): someone answered one of the viewer's GitHub review threads since the viewer last
// spoke there, and no follow-up answers that reply yet. The follow-up agent writes one per thread.

export interface Pushback {
  thread: ReviewThread;
  reply: ReviewComment; // the thread's newest comment: what a follow-up answers
}

// The threads with pushback. A thread has it when the viewer wrote its first comment (logins ignore
// case), it is unresolved, its newest comment is by someone else, and no follow-up in the PR history
// (`followUps`: any state, any session of the PR) answers that comment. Threads stored before #23
// have no node id to reply to, so never have pushback.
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

export function findPushback(
  threads: ReviewThread[],
  viewer: string,
  followUps: Draft[],
): Pushback[] {
  const mine = (login: string) => login.toLowerCase() === viewer.toLowerCase();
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
