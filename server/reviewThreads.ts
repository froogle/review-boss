import type { Db } from './db';
import type { GitHub, RepoRow } from './github';

// Existing GitHub review threads on the PR (spec §8, §6.3): fetched via `gh api`, stored per
// session, shown read-only in the diff view and handed to agents as context.

export interface ReviewComment {
  id: number;
  author: string;
  body: string;
  createdAt: string;
  url: string;
}

export interface ReviewThread {
  id: number; // GitHub id of the thread's first comment
  path: string;
  line: number; // on `side`; for outdated threads, the line it was originally left on
  startLine: number | null; // set for multi-line comments
  side: 'LEFT' | 'RIGHT'; // LEFT = base, RIGHT = head
  outdated: boolean; // GitHub no longer maps it to a line in the current diff
  comments: ReviewComment[]; // oldest first
}

// Replaces the session's stored threads with GitHub's current ones and returns them.
export async function syncReviewThreads(
  deps: { db: Db; github: GitHub },
  repo: RepoRow,
  session: { id: number; prNumber: number },
): Promise<ReviewThread[]> {
  const { db } = deps;
  const comments = await deps.github.reviewComments(repo, session.prNumber);
  const insert = db.prepare(
    `INSERT INTO review_comments (session_id, github_id, in_reply_to, path, line, start_line, side, outdated, author, body, created_at, url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    db.prepare('DELETE FROM review_comments WHERE session_id = ?').run(session.id);
    for (const c of comments) {
      insert.run(
        session.id,
        c.id,
        c.in_reply_to_id ?? null,
        c.path,
        c.line ?? c.original_line,
        c.start_line,
        c.side,
        c.line === null ? 1 : 0,
        c.user?.login ?? 'ghost',
        c.body,
        c.created_at,
        c.html_url,
      );
    }
  })();
  return getReviewThreads(db, session.id);
}

// The threads as last fetched for the session (empty if never fetched). For agent context.
export function getReviewThreads(db: Db, sessionId: number): ReviewThread[] {
  const rows = db
    .prepare<
      [number],
      ReviewComment &
        Omit<ReviewThread, 'comments' | 'outdated'> & { inReplyTo: number | null; outdated: number }
    >(
      `SELECT github_id AS id, in_reply_to AS inReplyTo, path, line, start_line AS startLine, side, outdated,
         author, body, created_at AS createdAt, url
       FROM review_comments WHERE session_id = ? ORDER BY created_at, github_id`,
    )
    .all(sessionId);
  // GitHub points every reply at the thread's first comment.
  const threads: ReviewThread[] = [];
  const byId = new Map<number, ReviewThread>();
  for (const r of rows) {
    const comment = {
      id: r.id,
      author: r.author,
      body: r.body,
      createdAt: r.createdAt,
      url: r.url,
    };
    const root = r.inReplyTo === null ? undefined : byId.get(r.inReplyTo);
    if (root) root.comments.push(comment);
    else {
      const thread = {
        id: r.id,
        path: r.path,
        line: r.line,
        startLine: r.startLine,
        side: r.side,
        outdated: r.outdated === 1,
        comments: [comment],
      };
      threads.push(thread);
      byId.set(r.id, thread);
    }
  }
  return threads;
}
