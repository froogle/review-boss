import type { Db } from '../db';
import { MAX_CHARS } from './extraReviewers'; // the same limit as an extra reviewer's file

// Prompt overrides (#45): a repo's replacement for an agent's editable prompt part, stored in
// review-boss's database (never in the repo, so a PR can't set one). A repo is its repos row,
// found by path.

// A save or reset that can't be done (bad text, an agent that can't be edited); the message is
// for the user.
export class OverrideError extends Error {}

export function readOverride(db: Db, repo: string, agentKey: string): string | undefined {
  return db
    .prepare<[string, string], { text: string }>(
      `SELECT o.text FROM prompt_overrides o JOIN repos r ON r.id = o.repo_id
       WHERE r.path = ? AND o.agent_key = ?`,
    )
    .get(repo, agentKey)?.text;
}

// The keys of the agents the repo has an override for, in key order.
export function overriddenAgents(db: Db, repo: string): string[] {
  return db
    .prepare<[string], { key: string }>(
      `SELECT o.agent_key AS key FROM prompt_overrides o JOIN repos r ON r.id = o.repo_id
       WHERE r.path = ? ORDER BY o.agent_key`,
    )
    .all(repo)
    .map((r) => r.key);
}

// Throws OverrideError for empty, whitespace-only or over-long text, and Error when `repo` has no
// repos row (every session's repo has one, so that is a bug).
export function saveOverride(
  db: Db,
  repo: string,
  agentKey: string,
  text: string,
  now: Date,
): void {
  if (text.trim() === '')
    throw new OverrideError('The prompt is empty: use Reset to default to go back to the default');
  if (text.length > MAX_CHARS)
    throw new OverrideError(
      `The prompt is ${text.length.toLocaleString('en')} characters; the limit is ${MAX_CHARS.toLocaleString('en')}`,
    );
  const { changes } = db
    .prepare<[string, string, string, string]>(
      `INSERT INTO prompt_overrides (repo_id, agent_key, text, updated_at)
       SELECT id, ?, ?, ? FROM repos WHERE path = ?
       ON CONFLICT (repo_id, agent_key) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
    )
    .run(agentKey, text, now.toISOString(), repo);
  if (changes === 0) throw new Error(`No repos row for ${repo}`);
}

// Back to the built-in default; a no-op when there is no override.
export function deleteOverride(db: Db, repo: string, agentKey: string): void {
  db.prepare<[string, string]>(
    `DELETE FROM prompt_overrides
     WHERE repo_id = (SELECT id FROM repos WHERE path = ?) AND agent_key = ?`,
  ).run(repo, agentKey);
}
