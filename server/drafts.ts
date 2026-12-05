import type { Db } from './db';
import type { Hunk } from './diff';
import { getReviewThreads, type ReviewComment } from './reviewThreads';

// One entry in the draft comment queue (spec §9). Lines are head-side line numbers at
// `anchoredSha`. Only `accepted` drafts get posted; `onDiff` decides inline comment vs
// a `path:line` entry in the review summary. Once its review is posted a draft is `posted` (#20):
// it is never sent again or changed. A finding the matching agent judged a repeat of a prior issue
// is `suppressed` (#22), linked to the draft or GitHub thread it repeats; Restore makes it
// `suggested` and keeps the link, which marks it as one the user restored. A follow-up (#23)
// answers a reply on one of the user's GitHub threads: its file and lines are the thread's, for
// showing only; it is never stale, never re-anchored, and not posted or consolidated with the rest.
export interface Draft {
  id: number;
  sessionId: number;
  origin: 'user' | 'agent';
  agentRunId: number | null; // set iff origin is 'agent'
  findingId: number | null; // the agent finding it came from, for agent drafts
  severity: 'blocker' | 'major' | 'minor' | 'nit' | null; // that finding's severity; null for your drafts
  agentKey: string | null; // the agent whose run made it, for agent drafts
  state: 'suggested' | 'accepted' | 'discarded' | 'posted' | 'suppressed';
  file: string;
  line: number;
  endLine: number;
  body: string;
  suggestedFix: string | null;
  anchoredSha: string;
  onDiff: boolean;
  // Anchored at an older head than the session's: a rebase couldn't find its lines (#18). Not posted.
  stale: boolean;
  // The GitHub comment a posted draft became (its 64-bit id, as text); null when unposted or when
  // it went in the review summary.
  githubCommentId: string | null;
  // What a suppressed (or restored) draft repeats: a prior draft (any session of the PR), or a
  // GitHub thread by its root comment's id (as text, like githubCommentId). At most one is set.
  duplicateOfDraftId: number | null;
  duplicateOfThreadId: string | null;
  // A follow-up's thread (node id) and the reply it answers (comment id, as text); null otherwise.
  followUp: { threadNodeId: string; commentId: string } | null;
}

// What a suppressed draft repeats, as the drafts panel shows it beside it (#22). `missing`: the
// draft was deleted, or the thread is no longer on the PR.
export type Duplicate =
  | {
      kind: 'draft';
      id: number;
      state: Draft['state'];
      file: string;
      line: number;
      endLine: number;
      body: string;
      earlierSession: boolean; // in another session of the PR (e.g. a closed one)
    }
  | {
      kind: 'thread';
      id: string;
      path: string;
      line: number;
      startLine: number | null;
      author: string;
      body: string; // the root comment's
      url: string;
    }
  | { kind: 'missing'; what: 'draft' | 'thread' };

// A follow-up's thread as the drafts panel shows it inline (#23), from the session's last fetch:
// every comment, `answering` the reply it answers. `missing`: the thread is no longer on the PR.
export type FollowUpThread =
  | {
      missing: false;
      url: string; // the thread on GitHub (its first comment)
      path: string;
      line: number;
      startLine: number | null;
      fileLevel: boolean;
      resolved: boolean;
      outdated: boolean;
      comments: ReviewComment[];
      answering: string;
    }
  | { missing: true };

// A draft as the API sends it, with the name of the agent that suggested it, what a suppressed
// one repeats, and a follow-up's thread.
export type DraftView = Draft & {
  agentName: string | null;
  duplicateOf: Duplicate | null;
  thread: FollowUpThread | null;
};

export type NewDraft = Omit<
  Draft,
  | 'id'
  | 'findingId'
  | 'severity'
  | 'agentKey'
  | 'stale'
  | 'githubCommentId'
  | 'duplicateOfDraftId'
  | 'duplicateOfThreadId'
  | 'followUp'
> & {
  findingId?: number | null;
  duplicateOfDraftId?: number | null;
  duplicateOfThreadId?: string | null;
  followUp?: Draft['followUp'];
};

// GitHub accepts a (multi-line) inline comment only when both ends sit in the same hunk.
export function isOnDiff(hunks: Hunk[], line: number, endLine: number): boolean {
  return hunks.some((h) => h.newStart <= line && endLine < h.newStart + h.newLines);
}

const SELECT = `SELECT drafts.id, drafts.session_id AS sessionId, drafts.origin, drafts.agent_run_id AS agentRunId,
  drafts.finding_id AS findingId, findings.severity, agent_runs.agent_key AS agentKey, drafts.state, drafts.file,
  drafts.line, drafts.end_line AS endLine, drafts.body, drafts.suggested_fix AS suggestedFix,
  drafts.anchored_sha AS anchoredSha, drafts.on_diff AS onDiff,
  CAST(drafts.github_comment_id AS TEXT) AS githubCommentId,
  drafts.duplicate_of_draft_id AS duplicateOfDraftId,
  CAST(drafts.duplicate_of_thread_id AS TEXT) AS duplicateOfThreadId,
  drafts.follow_up_thread_id AS followUpThreadId,
  CAST(drafts.follow_up_comment_id AS TEXT) AS followUpCommentId,
  drafts.follow_up_thread_id IS NULL
    AND drafts.anchored_sha != (SELECT head_sha FROM sessions WHERE sessions.id = drafts.session_id) AS stale
  FROM drafts LEFT JOIN agent_runs ON agent_runs.id = drafts.agent_run_id
  LEFT JOIN findings ON findings.id = drafts.finding_id`;

type Row = Omit<Draft, 'onDiff' | 'stale' | 'followUp'> & {
  onDiff: 0 | 1;
  stale: 0 | 1;
  followUpThreadId: string | null;
  followUpCommentId: string | null;
};
const fromRow = ({ followUpThreadId, followUpCommentId, ...r }: Row): Draft => ({
  ...r,
  onDiff: r.onDiff === 1,
  stale: r.stale === 1,
  followUp:
    followUpThreadId === null || followUpCommentId === null
      ? null
      : { threadNodeId: followUpThreadId, commentId: followUpCommentId },
});

export function getDraft(db: Db, sessionId: number, id: number): Draft | undefined {
  const row = db
    .prepare<[number, number], Row>(`${SELECT} WHERE drafts.session_id = ? AND drafts.id = ?`)
    .get(sessionId, id);
  return row && fromRow(row);
}

export function listDrafts(db: Db, sessionId: number): Draft[] {
  const rows = db
    .prepare<[number], Row>(
      `${SELECT} WHERE drafts.session_id = ? ORDER BY drafts.file, drafts.line, drafts.end_line, drafts.id`,
    )
    .all(sessionId);
  return rows.map(fromRow);
}

// The PR history (#21): the drafts of every session on the same repo and PR, open or closed; a
// local session's history is its own drafts. Each draft's lines are at its own `anchoredSha`.
export function listPrHistory(db: Db, sessionId: number): Draft[] {
  const rows = db
    .prepare<[number], Row>(
      `${SELECT} JOIN sessions s ON s.id = drafts.session_id JOIN sessions cur ON cur.id = ?
       WHERE s.id = cur.id
          OR (cur.kind = 'pr' AND s.kind = 'pr' AND s.repo_id = cur.repo_id AND s.pr_number = cur.pr_number)
       ORDER BY drafts.file, drafts.line, drafts.end_line, drafts.id`,
    )
    .all(sessionId);
  return rows.map(fromRow);
}

export function addDraft(db: Db, d: NewDraft): Draft {
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO drafts (session_id, origin, agent_run_id, finding_id, state, file, line, end_line, body,
         suggested_fix, anchored_sha, on_diff, duplicate_of_draft_id, duplicate_of_thread_id,
         follow_up_thread_id, follow_up_comment_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      d.sessionId,
      d.origin,
      d.agentRunId,
      d.findingId ?? null,
      d.state,
      d.file,
      d.line,
      d.endLine,
      d.body,
      d.suggestedFix,
      d.anchoredSha,
      d.onDiff ? 1 : 0,
      d.duplicateOfDraftId ?? null,
      d.duplicateOfThreadId ?? null,
      d.followUp?.threadNodeId ?? null,
      d.followUp?.commentId ?? null, // text into an INTEGER column: stored as the exact integer
    );
  const draft = getDraft(db, d.sessionId, Number(lastInsertRowid));
  if (!draft) throw new Error('The draft just added could not be read back');
  return draft;
}

export function updateDraftBody(
  db: Db,
  sessionId: number,
  id: number,
  body: string,
): Draft | undefined {
  db.prepare(`UPDATE drafts SET body = ? WHERE session_id = ? AND id = ?`).run(body, sessionId, id);
  return getDraft(db, sessionId, id);
}

export function deleteDraft(db: Db, sessionId: number, id: number): boolean {
  return (
    db.prepare(`DELETE FROM drafts WHERE session_id = ? AND id = ?`).run(sessionId, id).changes > 0
  );
}

// Marks the drafts a posted review carried as `posted`, each with the GitHub comment it became
// (null: it went in the summary). Whatever their state now: a draft changed while the review was
// posting still went out (#20).
export function markPosted(
  db: Db,
  sessionId: number,
  sent: { id: number; githubCommentId: string | null }[],
): void {
  const mark = db.prepare(
    `UPDATE drafts SET state = 'posted', github_comment_id = ?
     WHERE session_id = ? AND id = ? AND state <> 'posted'`,
  );
  for (const d of sent) mark.run(d.githubCommentId, sessionId, d.id);
}

export function setDraftState(
  db: Db,
  sessionId: number,
  id: number,
  state: Draft['state'],
): Draft | undefined {
  db.prepare(`UPDATE drafts SET state = ? WHERE session_id = ? AND id = ?`).run(
    state,
    sessionId,
    id,
  );
  return getDraft(db, sessionId, id);
}

// Discards every unposted (suggested or accepted) follow-up on the thread, in any session: the node
// id names one GitHub thread (#82). Posted ones stay; they are on GitHub.
export function discardFollowUps(db: Db, threadNodeId: string): void {
  db.prepare(
    `UPDATE drafts SET state = 'discarded'
     WHERE follow_up_thread_id = ? AND state IN ('suggested', 'accepted')`,
  ).run(threadNodeId);
}

// What a suppressed draft repeats (#22); null for any other draft. The linked draft is read by id
// alone (it may be in another session of the PR); the thread from the draft's session's copy.
export function describeDuplicate(db: Db, d: Draft): Duplicate | null {
  if (d.state !== 'suppressed') return null;
  if (d.duplicateOfDraftId !== null) {
    const row = db
      .prepare<[number], Row>(`${SELECT} WHERE drafts.id = ?`)
      .get(d.duplicateOfDraftId);
    if (!row) return { kind: 'missing', what: 'draft' };
    const { id, sessionId, state, file, line, endLine, body } = row;
    return {
      kind: 'draft',
      id,
      state,
      file,
      line,
      endLine,
      body,
      earlierSession: sessionId !== d.sessionId,
    };
  }
  const thread = getReviewThreads(db, d.sessionId).find((t) => t.id === d.duplicateOfThreadId);
  const root = thread?.comments[0];
  if (!thread || !root) return { kind: 'missing', what: 'thread' };
  return {
    kind: 'thread',
    id: thread.id,
    path: thread.path,
    line: thread.line,
    startLine: thread.startLine,
    author: root.author,
    body: root.body,
    url: root.url,
  };
}

// A follow-up's thread as last fetched for its session (#23); null for any other draft.
export function describeThread(db: Db, d: Draft): FollowUpThread | null {
  if (d.followUp === null) return null;
  const { threadNodeId, commentId } = d.followUp;
  const thread = getReviewThreads(db, d.sessionId).find((t) => t.nodeId === threadNodeId);
  const root = thread?.comments[0];
  if (!thread || !root) return { missing: true };
  return {
    missing: false,
    url: root.url,
    path: thread.path,
    line: thread.line,
    startLine: thread.startLine,
    fileLevel: thread.fileLevel,
    resolved: thread.resolved,
    outdated: thread.outdated,
    comments: thread.comments,
    answering: commentId,
  };
}
