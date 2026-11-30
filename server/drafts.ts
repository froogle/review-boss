import type { Db } from './db';
import type { Hunk } from './diff';

// One entry in the draft comment queue (spec §9). Lines are head-side line numbers at
// `anchoredSha`. Only `accepted` drafts get posted; `onDiff` decides inline comment vs
// a `path:line` entry in the review summary. Once its review is posted a draft is `posted` (#20):
// it is never sent again or changed.
export interface Draft {
  id: number;
  sessionId: number;
  origin: 'user' | 'agent';
  agentRunId: number | null; // set iff origin is 'agent'
  findingId: number | null; // the agent finding it came from, for agent drafts
  severity: 'blocker' | 'major' | 'minor' | 'nit' | null; // that finding's severity; null for your drafts
  agentKey: string | null; // the agent whose run made it, for agent drafts
  state: 'suggested' | 'accepted' | 'discarded' | 'posted';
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
}

// A draft as the API sends it, with the name of the agent that suggested it.
export type DraftView = Draft & { agentName: string | null };

export type NewDraft = Omit<
  Draft,
  'id' | 'findingId' | 'severity' | 'agentKey' | 'stale' | 'githubCommentId'
> & {
  findingId?: number | null;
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
  drafts.anchored_sha != (SELECT head_sha FROM sessions WHERE sessions.id = drafts.session_id) AS stale
  FROM drafts LEFT JOIN agent_runs ON agent_runs.id = drafts.agent_run_id
  LEFT JOIN findings ON findings.id = drafts.finding_id`;

type Row = Omit<Draft, 'onDiff' | 'stale'> & { onDiff: 0 | 1; stale: 0 | 1 };
const fromRow = (r: Row): Draft => ({ ...r, onDiff: r.onDiff === 1, stale: r.stale === 1 });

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
         suggested_fix, anchored_sha, on_diff) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
