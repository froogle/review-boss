import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';

export type Db = Database.Database;

// Append-only. Each entry runs once, tracked by PRAGMA user_version.
// Never edit a shipped migration; add a new one.
const migrations: string[] = [
  `CREATE TABLE repos (
     id INTEGER PRIMARY KEY,
     path TEXT NOT NULL UNIQUE,
     owner TEXT,
     name TEXT,
     last_opened TEXT
   )`,
  `CREATE TABLE sessions (
     id INTEGER PRIMARY KEY,
     repo_id INTEGER NOT NULL REFERENCES repos(id),
     pr_number INTEGER NOT NULL,
     title TEXT NOT NULL,
     base_sha TEXT NOT NULL,
     head_sha TEXT NOT NULL,
     worktree_path TEXT NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
     created_at TEXT NOT NULL,
     closed_at TEXT
   );
   CREATE UNIQUE INDEX sessions_one_open_per_pr ON sessions (repo_id, pr_number) WHERE status = 'open';`,
  // Existing GitHub review comments (#6), replaced wholesale on each fetch.
  `CREATE TABLE review_comments (
     id INTEGER PRIMARY KEY,
     session_id INTEGER NOT NULL REFERENCES sessions(id),
     github_id INTEGER NOT NULL,
     in_reply_to INTEGER,
     path TEXT NOT NULL,
     line INTEGER NOT NULL,
     start_line INTEGER,
     side TEXT NOT NULL CHECK (side IN ('LEFT', 'RIGHT')),
     outdated INTEGER NOT NULL,
     author TEXT NOT NULL,
     body TEXT NOT NULL,
     created_at TEXT NOT NULL,
     url TEXT NOT NULL,
     UNIQUE (session_id, github_id)
   )`,
  // agent_run_id has no FK yet: agent_runs arrives with the agent runner.
  `CREATE TABLE drafts (
     id INTEGER PRIMARY KEY,
     session_id INTEGER NOT NULL REFERENCES sessions(id),
     origin TEXT NOT NULL CHECK (origin IN ('user', 'agent')),
     agent_run_id INTEGER,
     state TEXT NOT NULL CHECK (state IN ('suggested', 'accepted', 'discarded')),
     file TEXT NOT NULL,
     line INTEGER NOT NULL,
     end_line INTEGER NOT NULL,
     body TEXT NOT NULL,
     suggested_fix TEXT,
     anchored_sha TEXT NOT NULL,
     on_diff INTEGER NOT NULL CHECK (on_diff IN (0, 1)),
     CHECK ((origin = 'agent') = (agent_run_id IS NOT NULL)),
     CHECK (1 <= line AND line <= end_line)
   );
   CREATE INDEX drafts_by_session ON drafts (session_id);`,
  `CREATE TABLE agent_runs (
     id INTEGER PRIMARY KEY,
     session_id INTEGER NOT NULL REFERENCES sessions(id),
     agent_key TEXT NOT NULL,
     model TEXT NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('queued', 'working', 'done', 'error')),
     started_at TEXT NOT NULL,
     finished_at TEXT,
     input_tokens INTEGER NOT NULL DEFAULT 0,
     output_tokens INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL,
     summary TEXT,
     raw_result TEXT,
     extra_instructions TEXT,
     error TEXT
   );
   CREATE INDEX agent_runs_by_session ON agent_runs (session_id, agent_key, id);
   CREATE TABLE findings (
     id INTEGER PRIMARY KEY,
     agent_run_id INTEGER NOT NULL REFERENCES agent_runs(id),
     severity TEXT NOT NULL CHECK (severity IN ('blocker', 'major', 'minor', 'nit')),
     file TEXT NOT NULL,
     line INTEGER NOT NULL,
     end_line INTEGER,
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     suggested_fix TEXT
   );
   CREATE INDEX findings_by_run ON findings (agent_run_id);`,
  `CREATE TABLE posted_reviews (
     id INTEGER PRIMARY KEY,
     session_id INTEGER NOT NULL REFERENCES sessions(id),
     github_review_id INTEGER NOT NULL,
     event TEXT NOT NULL CHECK (event IN ('COMMENT', 'REQUEST_CHANGES', 'APPROVE')),
     url TEXT NOT NULL,
     posted_at TEXT NOT NULL
   )`,
  // Background session creation: 'creating'/'failed' states plus step progress (JSON) and the error.
  // SQLite can't alter a CHECK, so rebuild sessions; deferred FKs let child rows survive the drop.
  `PRAGMA defer_foreign_keys = ON;
   CREATE TABLE sessions_old AS SELECT * FROM sessions;
   DROP TABLE sessions;
   CREATE TABLE sessions (
     id INTEGER PRIMARY KEY,
     repo_id INTEGER NOT NULL REFERENCES repos(id),
     pr_number INTEGER NOT NULL,
     title TEXT NOT NULL,
     base_sha TEXT NOT NULL,
     head_sha TEXT NOT NULL,
     worktree_path TEXT NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('creating', 'failed', 'open', 'closed')),
     created_at TEXT NOT NULL,
     closed_at TEXT,
     steps TEXT NOT NULL DEFAULT '[]',
     error TEXT
   );
   INSERT INTO sessions (id, repo_id, pr_number, title, base_sha, head_sha, worktree_path, status, created_at, closed_at)
     SELECT id, repo_id, pr_number, title, base_sha, head_sha, worktree_path, status, created_at, closed_at FROM sessions_old;
   DROP TABLE sessions_old;
   CREATE UNIQUE INDEX sessions_one_live_per_pr ON sessions (repo_id, pr_number) WHERE status IN ('creating', 'open');`,
  // #8: the finding a suggested draft came from (agent drafts only).
  `ALTER TABLE drafts ADD COLUMN finding_id INTEGER REFERENCES findings(id)`,
  `CREATE TABLE session_diagrams (
     session_id INTEGER PRIMARY KEY REFERENCES sessions(id),
     agent_run_id INTEGER NOT NULL REFERENCES agent_runs(id),
     graph_json TEXT NOT NULL,
     created_at TEXT NOT NULL
   );`,
  // #11: each run's transcript, in order (a TranscriptEntry as JSON per row).
  `CREATE TABLE transcript_entries (
     agent_run_id INTEGER NOT NULL REFERENCES agent_runs(id),
     seq INTEGER NOT NULL,
     entry_json TEXT NOT NULL,
     PRIMARY KEY (agent_run_id, seq)
   );`,
  // #18: the session's latest rebase onto new PR commits (RebaseState JSON), null when none/dismissed.
  `ALTER TABLE sessions ADD COLUMN rebase TEXT`,
  // #20: base architecture maps cached per repo + base SHA, and which phase a run is in
  // (the Cartographer: 'base-map' then 'slice'; NULL for the reviewers).
  `CREATE TABLE architecture_maps (
     id INTEGER PRIMARY KEY,
     repo_id INTEGER NOT NULL REFERENCES repos(id),
     base_sha TEXT NOT NULL,
     graph_json TEXT NOT NULL,
     created_at TEXT NOT NULL,
     UNIQUE (repo_id, base_sha)
   );
   ALTER TABLE agent_runs ADD COLUMN step TEXT;`,
  // #19: the agent's display name at start, for extra reviewers that exist only in a repo's base commit.
  `ALTER TABLE agent_runs ADD COLUMN agent_name TEXT`,
  // #25: "Explain this code" answers, cached per session + file + head line range + head SHA.
  `CREATE TABLE explanations (
     id INTEGER PRIMARY KEY,
     session_id INTEGER NOT NULL REFERENCES sessions(id),
     path TEXT NOT NULL,
     line INTEGER NOT NULL,
     end_line INTEGER NOT NULL,
     head_sha TEXT NOT NULL,
     explanation TEXT NOT NULL,
     created_at TEXT NOT NULL,
     UNIQUE (session_id, path, line, end_line, head_sha)
   )`,
  // #23: the user's manual diagram layout (dragged positions, lane/group moves), kept across re-runs.
  `ALTER TABLE session_diagrams ADD COLUMN layout_json TEXT`,
  // #27: user settings, one row; NULL = use the default (server/settings.ts).
  `CREATE TABLE settings (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     theme TEXT,
     font_scale REAL,
     roots TEXT,
     scan_depth INTEGER
   )`,
  // Review fix pass (P2): the rules the server sent the run (JSON SentRule[]), beside the ones the model cited.
  `ALTER TABLE agent_runs ADD COLUMN rules_sent TEXT`,
  // #32: local sessions review a snapshot of the user's working tree (pr_number 0) against a base
  // they picked; only PR sessions are one-live-per-PR.
  `ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'pr' CHECK (kind IN ('pr', 'local'));
   ALTER TABLE sessions ADD COLUMN base_ref TEXT;
   DROP INDEX sessions_one_live_per_pr;
   CREATE UNIQUE INDEX sessions_one_live_per_pr ON sessions (repo_id, pr_number)
     WHERE status IN ('creating', 'open') AND kind = 'pr';`,
  // #45: prompt overrides, a repo's replacement for an agent's editable prompt part. No row = the
  // built-in default.
  `CREATE TABLE prompt_overrides (
     repo_id INTEGER NOT NULL REFERENCES repos(id),
     agent_key TEXT NOT NULL,
     text TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (repo_id, agent_key)
   )`,
  // #20: drafts that went out in a posted review are 'posted', with the GitHub comment each became
  // (NULL for one in the review summary). SQLite can't alter a CHECK, so drafts is rebuilt.
  `PRAGMA defer_foreign_keys = ON;
   CREATE TABLE drafts_old AS SELECT * FROM drafts;
   DROP TABLE drafts;
   CREATE TABLE drafts (
     id INTEGER PRIMARY KEY,
     session_id INTEGER NOT NULL REFERENCES sessions(id),
     origin TEXT NOT NULL CHECK (origin IN ('user', 'agent')),
     agent_run_id INTEGER,
     state TEXT NOT NULL CHECK (state IN ('suggested', 'accepted', 'discarded', 'posted')),
     file TEXT NOT NULL,
     line INTEGER NOT NULL,
     end_line INTEGER NOT NULL,
     body TEXT NOT NULL,
     suggested_fix TEXT,
     anchored_sha TEXT NOT NULL,
     on_diff INTEGER NOT NULL CHECK (on_diff IN (0, 1)),
     finding_id INTEGER REFERENCES findings(id),
     github_comment_id INTEGER,
     CHECK ((origin = 'agent') = (agent_run_id IS NOT NULL)),
     CHECK (1 <= line AND line <= end_line),
     CHECK (github_comment_id IS NULL OR state = 'posted')
   );
   INSERT INTO drafts (id, session_id, origin, agent_run_id, state, file, line, end_line, body,
                       suggested_fix, anchored_sha, on_diff, finding_id)
     SELECT id, session_id, origin, agent_run_id, state, file, line, end_line, body,
            suggested_fix, anchored_sha, on_diff, finding_id FROM drafts_old;
   DROP TABLE drafts_old;
   CREATE INDEX drafts_by_session ON drafts (session_id);`,
  // #22: findings the matching agent judged duplicates are 'suppressed', linked to the prior draft
  // or GitHub thread (its root comment's id) they repeat. Restore keeps the link, so a restored
  // draft stays one the user kept. No FK on the draft link: a linked draft may be deleted.
  `PRAGMA defer_foreign_keys = ON;
   CREATE TABLE drafts_old AS SELECT * FROM drafts;
   DROP TABLE drafts;
   CREATE TABLE drafts (
     id INTEGER PRIMARY KEY,
     session_id INTEGER NOT NULL REFERENCES sessions(id),
     origin TEXT NOT NULL CHECK (origin IN ('user', 'agent')),
     agent_run_id INTEGER,
     state TEXT NOT NULL CHECK (state IN ('suggested', 'accepted', 'discarded', 'posted', 'suppressed')),
     file TEXT NOT NULL,
     line INTEGER NOT NULL,
     end_line INTEGER NOT NULL,
     body TEXT NOT NULL,
     suggested_fix TEXT,
     anchored_sha TEXT NOT NULL,
     on_diff INTEGER NOT NULL CHECK (on_diff IN (0, 1)),
     finding_id INTEGER REFERENCES findings(id),
     github_comment_id INTEGER,
     duplicate_of_draft_id INTEGER,
     duplicate_of_thread_id INTEGER,
     CHECK ((origin = 'agent') = (agent_run_id IS NOT NULL)),
     CHECK (1 <= line AND line <= end_line),
     CHECK (github_comment_id IS NULL OR state = 'posted'),
     CHECK ((duplicate_of_draft_id IS NOT NULL) + (duplicate_of_thread_id IS NOT NULL) <= 1),
     CHECK (state <> 'suppressed' OR duplicate_of_draft_id IS NOT NULL OR duplicate_of_thread_id IS NOT NULL),
     CHECK ((duplicate_of_draft_id IS NULL AND duplicate_of_thread_id IS NULL) OR origin = 'agent')
   );
   INSERT INTO drafts (id, session_id, origin, agent_run_id, state, file, line, end_line, body,
                       suggested_fix, anchored_sha, on_diff, finding_id, github_comment_id)
     SELECT id, session_id, origin, agent_run_id, state, file, line, end_line, body,
            suggested_fix, anchored_sha, on_diff, finding_id, github_comment_id FROM drafts_old;
   DROP TABLE drafts_old;
   CREATE INDEX drafts_by_session ON drafts (session_id);`,
  // #23: threads are read over GraphQL: each comment's thread node id (what a reply goes to), whether
  // the thread is resolved, and whether it is on the whole file (stored at line 1). Rows fetched
  // before have no node id until the next fetch replaces them.
  `ALTER TABLE review_comments ADD COLUMN thread_node_id TEXT;
   ALTER TABLE review_comments ADD COLUMN resolved INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE review_comments ADD COLUMN file_level INTEGER NOT NULL DEFAULT 0;`,
  // #23: a follow-up is an agent draft answering a reply on one of the user's GitHub threads: linked
  // to the thread (its node id) and to the reply (its comment id). It never comes from a finding and
  // is never a suppressed repeat. Rebuilt for the CHECKs; every column is kept.
  `PRAGMA defer_foreign_keys = ON;
   CREATE TABLE drafts_old AS SELECT * FROM drafts;
   DROP TABLE drafts;
   CREATE TABLE drafts (
     id INTEGER PRIMARY KEY,
     session_id INTEGER NOT NULL REFERENCES sessions(id),
     origin TEXT NOT NULL CHECK (origin IN ('user', 'agent')),
     agent_run_id INTEGER,
     state TEXT NOT NULL CHECK (state IN ('suggested', 'accepted', 'discarded', 'posted', 'suppressed')),
     file TEXT NOT NULL,
     line INTEGER NOT NULL,
     end_line INTEGER NOT NULL,
     body TEXT NOT NULL,
     suggested_fix TEXT,
     anchored_sha TEXT NOT NULL,
     on_diff INTEGER NOT NULL CHECK (on_diff IN (0, 1)),
     finding_id INTEGER REFERENCES findings(id),
     github_comment_id INTEGER,
     duplicate_of_draft_id INTEGER,
     duplicate_of_thread_id INTEGER,
     follow_up_thread_id TEXT,
     follow_up_comment_id INTEGER,
     CHECK ((origin = 'agent') = (agent_run_id IS NOT NULL)),
     CHECK (1 <= line AND line <= end_line),
     CHECK (github_comment_id IS NULL OR state = 'posted'),
     CHECK ((duplicate_of_draft_id IS NOT NULL) + (duplicate_of_thread_id IS NOT NULL) <= 1),
     CHECK (state <> 'suppressed' OR duplicate_of_draft_id IS NOT NULL OR duplicate_of_thread_id IS NOT NULL),
     CHECK ((duplicate_of_draft_id IS NULL AND duplicate_of_thread_id IS NULL) OR origin = 'agent'),
     CHECK ((follow_up_thread_id IS NULL) = (follow_up_comment_id IS NULL)),
     CHECK (follow_up_thread_id IS NULL OR (origin = 'agent' AND state <> 'suppressed'
       AND finding_id IS NULL AND duplicate_of_draft_id IS NULL AND duplicate_of_thread_id IS NULL))
   );
   INSERT INTO drafts (id, session_id, origin, agent_run_id, state, file, line, end_line, body,
                       suggested_fix, anchored_sha, on_diff, finding_id, github_comment_id,
                       duplicate_of_draft_id, duplicate_of_thread_id)
     SELECT id, session_id, origin, agent_run_id, state, file, line, end_line, body,
            suggested_fix, anchored_sha, on_diff, finding_id, github_comment_id,
            duplicate_of_draft_id, duplicate_of_thread_id FROM drafts_old;
   DROP TABLE drafts_old;
   CREATE INDEX drafts_by_session ON drafts (session_id);`,
  // #42: node chat, one thread per (session, diagram node id); each turn keeps the head it ran
  // against. Deleted with the session.
  `CREATE TABLE node_chats (
     id INTEGER PRIMARY KEY,
     session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
     node_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
     text TEXT NOT NULL,
     head_sha TEXT NOT NULL,
     created_at TEXT NOT NULL,
     UNIQUE (session_id, node_id, seq)
   )`,
  // #69: explain symbols (JSON array) of a cached explanation; NULL = cached before #69, a cache miss.
  `ALTER TABLE explanations ADD COLUMN symbols TEXT`,
  // #8: update check preferences; NULL = default (check on, nothing skipped).
  `ALTER TABLE settings ADD COLUMN check_for_updates INTEGER;
   ALTER TABLE settings ADD COLUMN skipped_version TEXT`,
  // #88: a run's input split (fresh, cache read, cache write) and turns (API messages); NULL =
  // stored before #88, or no usage yet.
  `ALTER TABLE agent_runs ADD COLUMN fresh_input_tokens INTEGER;
   ALTER TABLE agent_runs ADD COLUMN cache_read_tokens INTEGER;
   ALTER TABLE agent_runs ADD COLUMN cache_creation_tokens INTEGER;
   ALTER TABLE agent_runs ADD COLUMN num_turns INTEGER;`,
];

// At startup only (buildApp), before the server listens, so the synchronous mkdir blocks nothing;
// db.ts is exempt from n/no-sync by path (eslint.config.js).
export function openDb(home: string): Db {
  mkdirSync(home, { recursive: true });
  const db = new Database(join(home, 'review-boss.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const current = Number(db.pragma('user_version', { simple: true }));
  for (const [v, migration] of migrations.entries()) {
    if (v < current) continue;
    db.transaction(() => {
      db.exec(migration);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
