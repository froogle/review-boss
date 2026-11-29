import { errorMessage } from '../../shared/errors';
import type { Db } from '../db';
import { type ChangedFile, listChangedFiles } from '../diff';
import { addDraft, isOnDiff } from '../drafts';
import type { Brief } from './plan';
import type { Finding, ReviewResult } from './reviewers';
import type { RunDriver } from './runDriver';

// A reviewer's run: one agent, then its findings stored and turned into suggested drafts.
export async function runReviewer(run: RunDriver, brief: Brief<ReviewResult>): Promise<void> {
  const r = await run.runAgent(brief.spec, brief.prompt);
  if (!r) return;
  if ('error' in r) {
    run.fail(r.error);
    return;
  }
  // A git failure here (the repo gone, or the server stopping mid-save) must end the run, not
  // escape the detached drive as an unhandled rejection.
  try {
    await saveResult(run, r.output, r.model);
  } catch (e) {
    run.fail(`Could not save the result: ${errorMessage(e)}`);
    return;
  }
  run.finish();
}

// Stores the result and turns each finding into a suggested draft (spec §6.4, §9).
async function saveResult(run: RunDriver, result: ReviewResult, model: string | null) {
  if (run.isStopped()) return;
  const { id, session } = run;
  const { db, exec } = run.deps;
  // Same range as the diff view: the main repo holds the fetched objects.
  const changed = await listChangedFiles({
    exec,
    cwd: session.repo,
    baseSha: session.baseSha,
    headSha: session.headSha,
  });
  if (run.isStopped()) return;
  db.transaction(() => {
    dropUntouchedSuggestions(db, id);
    db.prepare(
      `UPDATE agent_runs SET summary = ?, raw_result = ?, model = COALESCE(?, model) WHERE id = ?`,
    ).run(result.summary, JSON.stringify(result), model, id);
    for (const f of result.findings) addFinding(run, f, changed);
  })();
}

// One finding and the suggested draft it becomes, on the head, on the diff if its lines are.
function addFinding(run: RunDriver, f: Finding, changed: ChangedFile[]) {
  const { id, session } = run;
  const { db } = run.deps;
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO findings (agent_run_id, severity, file, line, end_line, title, body, suggested_fix)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      f.severity,
      f.file,
      f.line,
      f.endLine ?? null,
      f.title,
      f.body,
      f.suggestedFix ?? null,
    );
  // Drafts need 1 <= line <= endLine; the schema doesn't promise that.
  const line = Math.max(1, f.line);
  const endLine = Math.max(f.endLine ?? line, line);
  const hunks = changed.find((c) => c.path === f.file)?.hunks ?? [];
  addDraft(db, {
    sessionId: session.id,
    origin: 'agent',
    agentRunId: id,
    findingId: Number(lastInsertRowid),
    state: 'suggested',
    file: f.file,
    line,
    endLine,
    body: suggestionBody(f),
    suggestedFix: f.suggestedFix ?? null,
    anchoredSha: session.headSha,
    onDiff: isOnDiff(hunks, line, endLine),
  });
}

const suggestionBody = (f: { title: string; body: string }): string =>
  `**${f.title}**\n\n${f.body}`;

// Spec §6.9: a new result replaces the agent's earlier suggestions in this session, except
// ones the user acted on: accepted, discarded, or edited (body no longer the generated one).
function dropUntouchedSuggestions(db: Db, runId: number) {
  const rows = db
    .prepare<[number], { id: number; body: string; title: string; findingBody: string }>(
      `SELECT d.id, d.body, f.title, f.body AS findingBody
       FROM drafts d JOIN findings f ON f.id = d.finding_id JOIN agent_runs r ON r.id = d.agent_run_id
       JOIN agent_runs cur ON cur.id = ? AND cur.session_id = r.session_id AND cur.agent_key = r.agent_key
       WHERE d.state = 'suggested' AND r.id <> cur.id`,
    )
    .all(runId);
  const del = db.prepare(`DELETE FROM drafts WHERE id = ?`);
  for (const r of rows)
    if (r.body === suggestionBody({ title: r.title, body: r.findingBody })) del.run(r.id);
}
