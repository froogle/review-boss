import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Db, openDb } from './db';
import { getReviewThreads } from './reviewThreads';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'review-boss-db-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

// The drafts table as the migrations before #20 left it. Shipped migrations never change, so
// this copy of them can't drift.
const DRAFTS_BEFORE_POSTED = `
  DROP TABLE drafts;
  CREATE TABLE drafts (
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
  CREATE INDEX drafts_by_session ON drafts (session_id);
  ALTER TABLE drafts ADD COLUMN finding_id INTEGER REFERENCES findings(id);`;

// The drafts table as #20's migration left it (before #22).
const DRAFTS_BEFORE_SUPPRESSED = `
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
  CREATE INDEX drafts_by_session ON drafts (session_id);`;

// The drafts table as #22's migration left it (before #23).
const DRAFTS_BEFORE_FOLLOW_UPS = `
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
  CREATE INDEX drafts_by_session ON drafts (session_id);`;

// The review_comments table as it was before #23 (REST comments, no thread node id).
const REVIEW_COMMENTS_BEFORE_THREADS = `
  DROP TABLE review_comments;
  CREATE TABLE review_comments (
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
  );`;

// How many migrations came after a ticket's: rewinding user_version by it re-runs that ticket's
// migration and every later one (each later one needs its table as it was, too).
const AFTER_22 = 6; // #23: review_comments thread columns, the drafts follow-up columns; #42: node_chats; #69: explanations.symbols; #8: settings update columns; #88: agent_runs split
const AFTER_23 = 4; // #42: node_chats; #69: explanations.symbols; #8: settings update columns; #88: agent_runs split
// Rewinding past #42, #69, #8 and #88 re-creates node_chats and re-adds explanations.symbols, the
// settings update columns and the agent_runs split columns, so all of them go first.
const BEFORE_LATER = `DROP TABLE node_chats; ALTER TABLE explanations DROP COLUMN symbols;
  ALTER TABLE settings DROP COLUMN check_for_updates; ALTER TABLE settings DROP COLUMN skipped_version;
  ALTER TABLE agent_runs DROP COLUMN fresh_input_tokens; ALTER TABLE agent_runs DROP COLUMN cache_read_tokens;
  ALTER TABLE agent_runs DROP COLUMN cache_creation_tokens; ALTER TABLE agent_runs DROP COLUMN num_turns;`;

// Comment and thread ids beyond 2^53 compared as text, so no precision is lost on the way.
const draftRows = (d: Db) =>
  d
    .prepare<[], Record<string, unknown>>(
      `SELECT *, CAST(github_comment_id AS TEXT) AS comment,
         CAST(duplicate_of_thread_id AS TEXT) AS thread FROM drafts ORDER BY id`,
    )
    .all();

const SEED = `
  INSERT INTO repos (id, path) VALUES (1, '/dev/widgets');
  INSERT INTO sessions (id, repo_id, pr_number, title, base_sha, head_sha, worktree_path, status, created_at)
    VALUES (1, 1, 7, 'Add feature', 'b', 'h', '/w', 'open', '2026-11-30');
  INSERT INTO agent_runs (id, session_id, agent_key, model, status, started_at)
    VALUES (1, 1, 'security', 'opus', 'done', '2026-11-30');
  INSERT INTO findings (id, agent_run_id, severity, file, line, title, body)
    VALUES (1, 1, 'major', 'a.ts', 3, 'SQL injection', 'Bind params.');`;

describe('migrations', () => {
  it("keeps every draft and its columns when drafts gain the 'suppressed' state (#22)", () => {
    const db = openDb(home);
    const version = Number(db.pragma('user_version', { simple: true }));
    db.exec(DRAFTS_BEFORE_SUPPRESSED + REVIEW_COMMENTS_BEFORE_THREADS + BEFORE_LATER);
    db.pragma(`user_version = ${version - 1 - AFTER_22}`);
    db.exec(`${SEED}
      INSERT INTO drafts (id, session_id, origin, agent_run_id, state, file, line, end_line, body,
                          suggested_fix, anchored_sha, on_diff, finding_id, github_comment_id) VALUES
        (4, 1, 'user', NULL, 'posted', 'a.ts', 1, 2, 'Mine', NULL, 'h', 1, NULL, 9007199254740993),
        (7, 1, 'agent', 1, 'suggested', 'a.ts', 3, 3, 'Bind params.', 'db.query(sql, [id])', 'h', 1, 1, NULL),
        (9, 1, 'agent', 1, 'discarded', 'b.ts', 5, 6, 'Nit', NULL, 'old', 0, NULL, NULL);`);
    // Comment ids beyond 2^53 compared as text, so no precision is lost on the way.
    const rows = (d: typeof db) =>
      d
        .prepare<[], Record<string, unknown>>(
          'SELECT *, CAST(github_comment_id AS TEXT) AS comment FROM drafts ORDER BY id',
        )
        .all();
    const before = rows(db);
    db.close();

    const migrated = openDb(home);

    expect(rows(migrated)).toEqual(
      before.map((row) => ({
        ...row,
        duplicate_of_draft_id: null,
        duplicate_of_thread_id: null,
        follow_up_thread_id: null,
        follow_up_comment_id: null,
      })),
    );
    expect(rows(migrated)[0]?.['comment']).toBe('9007199254740993');
    expect(migrated.pragma('foreign_key_check')).toEqual([]);
    expect(
      migrated
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'drafts'")
        .all(),
    ).toEqual([{ name: 'drafts_by_session' }]);
    const run = (sql: string) => () => migrated.prepare(sql).run();
    // A suppressed draft links to exactly one prior draft or thread; a restored one keeps it.
    run("UPDATE drafts SET state = 'suppressed', duplicate_of_draft_id = 9 WHERE id = 7")();
    run("UPDATE drafts SET state = 'suggested' WHERE id = 7")();
    expect(run('UPDATE drafts SET duplicate_of_thread_id = 11 WHERE id = 7')).toThrow(/CHECK/);
    expect(
      run("UPDATE drafts SET state = 'suppressed', duplicate_of_draft_id = NULL WHERE id = 7"),
    ).toThrow(/CHECK/);
    expect(run('UPDATE drafts SET duplicate_of_thread_id = 11 WHERE id = 4')).toThrow(/CHECK/);
    // The older rules still hold.
    expect(run('UPDATE drafts SET github_comment_id = 6 WHERE id = 9')).toThrow(/CHECK/);
    expect(run('UPDATE drafts SET end_line = 0 WHERE id = 9')).toThrow(/CHECK/);
    expect(run('UPDATE drafts SET agent_run_id = NULL WHERE id = 9')).toThrow(/CHECK/);
    migrated.close();
  });

  it("keeps every draft and its columns when drafts gain the 'posted' state (#20)", () => {
    const db = openDb(home);
    const version = Number(db.pragma('user_version', { simple: true }));
    db.exec(DRAFTS_BEFORE_POSTED + REVIEW_COMMENTS_BEFORE_THREADS + BEFORE_LATER);
    // Back to before #20's migration (#22's came after it).
    db.pragma(`user_version = ${version - 2 - AFTER_22}`);
    db.exec(`
      INSERT INTO repos (id, path) VALUES (1, '/dev/widgets');
      INSERT INTO sessions (id, repo_id, pr_number, title, base_sha, head_sha, worktree_path, status, created_at)
        VALUES (1, 1, 7, 'Add feature', 'b', 'h', '/w', 'open', '2026-11-30');
      INSERT INTO agent_runs (id, session_id, agent_key, model, status, started_at)
        VALUES (1, 1, 'security', 'opus', 'done', '2026-11-30');
      INSERT INTO findings (id, agent_run_id, severity, file, line, title, body)
        VALUES (1, 1, 'major', 'a.ts', 3, 'SQL injection', 'Bind params.');
      INSERT INTO drafts (id, session_id, origin, agent_run_id, state, file, line, end_line, body,
                          suggested_fix, anchored_sha, on_diff, finding_id) VALUES
        (4, 1, 'user', NULL, 'accepted', 'a.ts', 1, 2, 'Mine', NULL, 'h', 1, NULL),
        (7, 1, 'agent', 1, 'suggested', 'a.ts', 3, 3, 'Bind params.', 'db.query(sql, [id])', 'h', 1, 1),
        (9, 1, 'agent', 1, 'discarded', 'b.ts', 5, 6, 'Nit', NULL, 'old', 0, NULL);`);
    const before = db
      .prepare<[], Record<string, unknown>>('SELECT * FROM drafts ORDER BY id')
      .all();
    db.close();

    const migrated = openDb(home);

    expect(migrated.prepare('SELECT * FROM drafts ORDER BY id').all()).toEqual(
      before.map((row) => ({
        ...row,
        github_comment_id: null,
        duplicate_of_draft_id: null,
        duplicate_of_thread_id: null,
        follow_up_thread_id: null,
        follow_up_comment_id: null,
      })),
    );
    expect(migrated.pragma('foreign_key_check')).toEqual([]);
    expect(
      migrated
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'drafts'")
        .all(),
    ).toEqual([{ name: 'drafts_by_session' }]);
    // 'posted' is a state now, and only a posted draft has a GitHub comment
    migrated
      .prepare("UPDATE drafts SET state = 'posted', github_comment_id = 5 WHERE id = 4")
      .run();
    expect(() =>
      migrated.prepare('UPDATE drafts SET github_comment_id = 6 WHERE id = 7').run(),
    ).toThrow(/CHECK constraint failed/);
    migrated.close();
  });

  it('keeps every draft and its columns when drafts gain follow-up links (#23)', () => {
    const db = openDb(home);
    const version = Number(db.pragma('user_version', { simple: true }));
    db.exec(DRAFTS_BEFORE_FOLLOW_UPS + BEFORE_LATER);
    db.pragma(`user_version = ${version - 1 - AFTER_23}`);
    db.exec(`${SEED}
      INSERT INTO drafts (id, session_id, origin, agent_run_id, state, file, line, end_line, body,
                          suggested_fix, anchored_sha, on_diff, finding_id, github_comment_id,
                          duplicate_of_draft_id, duplicate_of_thread_id) VALUES
        (4, 1, 'user', NULL, 'posted', 'a.ts', 1, 2, 'Mine', NULL, 'h', 1, NULL, 9007199254740993, NULL, NULL),
        (5, 1, 'user', NULL, 'accepted', 'a.ts', 2, 2, 'Also mine', NULL, 'h', 0, NULL, NULL, NULL, NULL),
        (7, 1, 'agent', 1, 'suggested', 'a.ts', 3, 3, 'Bind params.', 'db.query(sql, [id])', 'h', 1, 1, NULL, NULL, NULL),
        (8, 1, 'agent', 1, 'suppressed', 'a.ts', 3, 4, 'Again', NULL, 'h', 1, 1, NULL, 4, NULL),
        (9, 1, 'agent', 1, 'suppressed', 'b.ts', 5, 6, 'Nit', NULL, 'old', 0, NULL, NULL, NULL, 9007199254740995),
        (10, 1, 'agent', 1, 'discarded', 'b.ts', 7, 7, 'Meh', NULL, 'old', 0, NULL, NULL, NULL, NULL);`);
    const before = draftRows(db);
    db.close();

    const migrated = openDb(home);

    expect(draftRows(migrated)).toEqual(
      before.map((row) => ({ ...row, follow_up_thread_id: null, follow_up_comment_id: null })),
    );
    expect(draftRows(migrated).map((row) => [row['comment'], row['thread']])).toEqual([
      ['9007199254740993', null],
      [null, null],
      [null, null],
      [null, null],
      [null, '9007199254740995'],
      [null, null],
    ]);
    expect(migrated.pragma('foreign_key_check')).toEqual([]);
    expect(
      migrated
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'drafts'")
        .all(),
    ).toEqual([{ name: 'drafts_by_session' }]);
    const run = (sql: string) => () => migrated.prepare(sql).run();
    // A follow-up: an agent draft linked to a thread and the reply it answers.
    migrated
      .prepare(
        `INSERT INTO drafts (id, session_id, origin, agent_run_id, state, file, line, end_line, body,
           anchored_sha, on_diff, follow_up_thread_id, follow_up_comment_id)
         VALUES (11, 1, 'agent', 1, 'suggested', 'a.ts', 1, 1, 'Fair point', 'h', 0, 'PRRT_1', ?)`,
      )
      .run('9007199254740997');
    expect(
      migrated
        .prepare('SELECT CAST(follow_up_comment_id AS TEXT) AS c FROM drafts WHERE id = 11')
        .get(),
    ).toEqual({ c: '9007199254740997' });
    run("UPDATE drafts SET state = 'discarded' WHERE id = 11")();
    // Both links or neither; never on your own draft, a suppressed one, a finding's or a repeat's.
    expect(run('UPDATE drafts SET follow_up_comment_id = NULL WHERE id = 11')).toThrow(/CHECK/);
    expect(run("UPDATE drafts SET follow_up_thread_id = 'PRRT_1' WHERE id = 7")).toThrow(/CHECK/);
    expect(
      run(
        "UPDATE drafts SET follow_up_thread_id = 'PRRT_1', follow_up_comment_id = 2 WHERE id = 5",
      ),
    ).toThrow(/CHECK/);
    expect(
      run(
        "UPDATE drafts SET follow_up_thread_id = 'PRRT_1', follow_up_comment_id = 2 WHERE id = 8",
      ),
    ).toThrow(/CHECK/);
    // A plain agent draft without a finding may be one.
    run(
      "UPDATE drafts SET follow_up_thread_id = 'PRRT_1', follow_up_comment_id = 2 WHERE id = 10",
    )();
    expect(run('UPDATE drafts SET finding_id = 1 WHERE id = 11')).toThrow(/CHECK/);
    expect(run('UPDATE drafts SET duplicate_of_draft_id = 4 WHERE id = 11')).toThrow(/CHECK/);
    // The older rules still hold.
    expect(run('UPDATE drafts SET github_comment_id = 6 WHERE id = 10')).toThrow(/CHECK/);
    expect(
      run("UPDATE drafts SET state = 'suppressed', duplicate_of_draft_id = NULL WHERE id = 7"),
    ).toThrow(/CHECK/);
    migrated.close();
  });

  it('keeps threads fetched before #23 readable, with no node id until the next fetch', () => {
    const db = openDb(home);
    const version = Number(db.pragma('user_version', { simple: true }));
    db.exec(DRAFTS_BEFORE_FOLLOW_UPS + REVIEW_COMMENTS_BEFORE_THREADS + BEFORE_LATER);
    db.pragma(`user_version = ${version - AFTER_22}`);
    db.exec(`${SEED}
      INSERT INTO review_comments (session_id, github_id, in_reply_to, path, line, start_line, side,
                                   outdated, author, body, created_at, url) VALUES
        (1, 10, NULL, 'a.ts', 3, NULL, 'RIGHT', 0, 'alice', 'Why?', '2026-11-27T10:00:00Z', 'u10'),
        (1, 11, 10, 'a.ts', 3, NULL, 'RIGHT', 0, 'bob', 'Because', '2026-11-27T10:01:00Z', 'u11');`);
    db.close();

    const migrated = openDb(home);

    expect(getReviewThreads(migrated, 1)).toEqual([
      {
        id: '10',
        nodeId: null,
        resolved: false,
        fileLevel: false,
        path: 'a.ts',
        line: 3,
        startLine: null,
        side: 'RIGHT',
        outdated: false,
        comments: [
          {
            id: '10',
            author: 'alice',
            body: 'Why?',
            createdAt: '2026-11-27T10:00:00Z',
            url: 'u10',
          },
          {
            id: '11',
            author: 'bob',
            body: 'Because',
            createdAt: '2026-11-27T10:01:00Z',
            url: 'u11',
          },
        ],
      },
    ]);
    migrated.close();
  });
});

describe('agent run token split (#88)', () => {
  const SPLIT = ['fresh_input_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'num_turns'];

  it('adds the split and turn columns, nullable without a default, and leaves earlier runs null', () => {
    const db = openDb(home);
    const columns = db
      .prepare<[], { name: string; type: string; notnull: number; dflt_value: unknown }>(
        'PRAGMA table_info(agent_runs)',
      )
      .all()
      .filter((c) => SPLIT.includes(c.name))
      .map(({ name, type, notnull, dflt_value }) => ({ name, type, notnull, dflt_value }));
    expect(columns).toEqual(
      SPLIT.map((name) => ({ name, type: 'INTEGER', notnull: 0, dflt_value: null })),
    );

    // A run stored before #88 keeps its tokens; its split is NULL (no backfill).
    const version = Number(db.pragma('user_version', { simple: true }));
    db.exec(SPLIT.map((c) => `ALTER TABLE agent_runs DROP COLUMN ${c};`).join(' ') + SEED);
    db.exec('UPDATE agent_runs SET input_tokens = 500 WHERE id = 1');
    db.pragma(`user_version = ${version - 1}`);
    db.close();
    const migrated = openDb(home);
    expect(
      migrated
        .prepare(`SELECT input_tokens AS input, ${SPLIT.join(', ')} FROM agent_runs WHERE id = 1`)
        .get(),
    ).toEqual({
      input: 500,
      fresh_input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      num_turns: null,
    });
    migrated.close();
  });
});

describe('node_chats', () => {
  it("deletes a session's node chat turns with the session (#42)", () => {
    const db = openDb(home);
    db.exec(`
      INSERT INTO repos (id, path) VALUES (1, '/dev/widgets');
      INSERT INTO sessions (id, repo_id, pr_number, title, base_sha, head_sha, worktree_path, status, created_at)
        VALUES (1, 1, 7, 'Add feature', 'b', 'h', '/w', 'open', '2026-11-30'),
               (2, 1, 8, 'Other', 'b', 'h', '/w2', 'open', '2026-11-30');
      INSERT INTO node_chats (session_id, node_id, seq, role, text, head_sha, created_at) VALUES
        (1, 'api', 1, 'user', 'What does it do?', 'h', '2026-11-30'),
        (1, 'api', 2, 'assistant', 'It serves.', 'h', '2026-11-30'),
        (2, 'api', 1, 'user', 'Kept?', 'h', '2026-11-30');`);
    db.exec('DELETE FROM sessions WHERE id = 1');
    expect(db.prepare('SELECT session_id, text FROM node_chats').all()).toEqual([
      { session_id: 2, text: 'Kept?' },
    ]);
    db.close();
  });
});
