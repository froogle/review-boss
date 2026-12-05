import { errorMessage } from '../../shared/errors';
import type { Db } from '../db';
import { type ChangedFile, listChangedFiles } from '../diff';
import { addDraft, isOnDiff } from '../drafts';
import { type DuplicateLink, matchDuplicates } from './matching';
import type { Brief } from './plan';
import type { Finding, ReviewResult } from './reviewers';
import type { RunDriver } from './runDriver';

// A reviewer's run: one agent, then the matching agent (#22), then its findings stored and turned
// into suggested drafts, or suppressed ones where they repeat a prior issue.
export async function runReviewer(run: RunDriver, brief: Brief<ReviewResult>): Promise<void> {
  const r = await run.runAgent(brief.spec, brief.prompt, { diff: brief.diff });
  if (!r) return;
  if ('error' in r) {
    run.fail(r.error);
    return;
  }
  const matched = await matchDuplicates(run, brief.prior, r.output.findings, r.usage);
  if (!matched) return;
  // A git failure here (the repo gone, or the server stopping mid-save) must end the run, not
  // escape the detached drive as an unhandled rejection.
  try {
    await saveResult(run, r.output, r.model, matched.links);
  } catch (e) {
    run.fail(`Could not save the result: ${errorMessage(e)}`);
    return;
  }
  run.finish(matched.note);
}

// Stores the result and turns each finding into a suggested draft (spec §6.4, §9).
async function saveResult(
  run: RunDriver,
  result: ReviewResult,
  model: string | null,
  duplicates: Map<number, DuplicateLink>,
) {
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
    for (const [i, f] of result.findings.entries()) addFinding(run, f, changed, duplicates.get(i));
  })();
}

// One finding and the draft it becomes, on the head, on the diff if its lines are: suggested, or
// suppressed when it repeats `duplicate`.
function addFinding(
  run: RunDriver,
  f: Finding,
  changed: ChangedFile[],
  duplicate: DuplicateLink | undefined,
) {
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
    state: duplicate ? 'suppressed' : 'suggested',
    duplicateOfDraftId: duplicate && 'draftId' in duplicate ? duplicate.draftId : null,
    duplicateOfThreadId: duplicate && 'threadId' in duplicate ? duplicate.threadId : null,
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
// ones the user acted on: accepted, discarded, edited (body no longer the generated one), or
// restored from suppressed (still linked, #22). Its earlier suppressed drafts are replaced too.
function dropUntouchedSuggestions(db: Db, runId: number) {
  const rows = db
    .prepare<[number], { id: number; body: string; title: string; findingBody: string }>(
      `SELECT d.id, d.body, f.title, f.body AS findingBody
       FROM drafts d JOIN findings f ON f.id = d.finding_id JOIN agent_runs r ON r.id = d.agent_run_id
       JOIN agent_runs cur ON cur.id = ? AND cur.session_id = r.session_id AND cur.agent_key = r.agent_key
       WHERE r.id <> cur.id AND (d.state = 'suppressed' OR (d.state = 'suggested'
         AND d.duplicate_of_draft_id IS NULL AND d.duplicate_of_thread_id IS NULL))`,
    )
    .all(runId);
  const del = db.prepare(`DELETE FROM drafts WHERE id = ?`);
  for (const r of rows)
    if (r.body === suggestionBody({ title: r.title, body: r.findingBody })) del.run(r.id);
}
