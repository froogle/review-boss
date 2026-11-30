import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb } from './db';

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
    db.exec(DRAFTS_BEFORE_SUPPRESSED);
    db.pragma(`user_version = ${version - 1}`);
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
      before.map((row) => ({ ...row, duplicate_of_draft_id: null, duplicate_of_thread_id: null })),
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
    db.exec(DRAFTS_BEFORE_POSTED);
    // Back to before #20's migration, the second last (#22's came after it).
    db.pragma(`user_version = ${version - 2}`);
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
});
