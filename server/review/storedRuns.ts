import type { AgentStatus, TranscriptEntry } from '../agents/runner';
import type { Db } from '../db';
import { readStoredJson } from '../json';
import { FOLLOW_UP } from './followUp';
import type { Finding, ReviewResult } from './reviewers';
import type { ReviewerRules } from './rules';

// Agent runs as stored in agent_runs, findings and transcript_entries, read back as the API and
// SSE send them. AgentRuns (agentRuns.ts) writes them.

// One row of agent_runs plus its findings, as the API and SSE send it.
export interface AgentRun {
  id: number;
  sessionId: number;
  agentKey: string;
  name: string;
  model: string;
  status: AgentStatus;
  // Which phase a multi-phase run is in: the Cartographer's 'base-map' (building the cached
  // repo map) then 'slice'. null for single-phase agents.
  step: 'base-map' | 'slice' | null;
  // 'blocker' = red, 'clean' = green (spec §6.4); 'no-rules' = skipped for lack of rules
  // (Domain, spec §5: grey, never green); null until done, and always for a follow-up run (#23).
  verdict: 'blocker' | 'clean' | 'no-rules' | null;
  startedAt: string;
  finishedAt: string | null;
  inputTokens: number;
  // The input split and turns (API messages, #88); null for a run stored before #88 or with no
  // usage yet.
  freshInputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  numTurns: number | null;
  outputTokens: number;
  costUsd: number | null;
  summary: string | null;
  error: string | null;
  extraInstructions: string | null; // the user's text for a re-run (spec §6.9)
  findings: StoredFinding[];
  rulesUsed: ReviewResult['rulesUsed']; // as reported by the reviewer; [] until done
  rulesSent: SentRule[]; // what the server put in the prompt; [] until the context is gathered
}

// A finding as stored: the optional fields come back null.
export interface StoredFinding extends Omit<Finding, 'endLine' | 'suggestedFix'> {
  id: number;
  endLine: number | null;
  suggestedFix: string | null;
}

// One rule as sent to a run (spec §5): `skipped` = left out to keep the prompt bounded.
export interface SentRule {
  name: string;
  source: 'project' | 'default';
  scope?: string;
  truncated?: true;
  skipped?: true;
}

const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/') + 1);

export function sentRules({ rules, skipped }: ReviewerRules): SentRule[] {
  return [
    ...rules.map((r) => ({
      name: r.name,
      source: r.source,
      ...(r.scope !== undefined && r.scope !== '' && { scope: r.scope }),
      ...(r.truncated === true && { truncated: true as const }),
    })),
    ...skipped.map((name) => ({
      name,
      source: 'project' as const,
      scope: dirOf(name),
      skipped: true as const,
    })),
  ];
}

export type SessionEvent =
  | { event: 'run'; data: AgentRun }
  | { event: 'transcript'; data: { runId: number; agentKey: string } & StoredEntry };

// A transcript entry as stored: `seq` counts from 1 per run, so live SSE entries and the
// stored copy can be merged without duplicates.
export interface StoredEntry {
  seq: number;
  entry: TranscriptEntry;
}

// One run with its findings; undefined for an unknown id. `names`: an agent's display name, for
// rows stored before agent_name.
export function readRun(
  db: Db,
  id: number,
  names: (agentKey: string) => string,
): AgentRun | undefined {
  const row = db
    .prepare<
      [number],
      Omit<AgentRun, 'name' | 'verdict' | 'findings' | 'rulesUsed' | 'rulesSent'> & {
        rawResult: string | null;
        agentName: string | null;
        rulesSent: string | null;
      }
    >(
      `SELECT id, session_id AS sessionId, agent_key AS agentKey, model, status, started_at AS startedAt,
         step, finished_at AS finishedAt, input_tokens AS inputTokens,
         fresh_input_tokens AS freshInputTokens, cache_read_tokens AS cacheReadTokens,
         cache_creation_tokens AS cacheCreationTokens, num_turns AS numTurns, output_tokens AS outputTokens, cost_usd AS costUsd,
         summary, error, extra_instructions AS extraInstructions, raw_result AS rawResult, agent_name AS agentName,
         rules_sent AS rulesSent FROM agent_runs WHERE id = ?`,
    )
    .get(id);
  if (!row) return undefined;
  const { rawResult, agentName, rulesSent, ...run } = row;
  const findings = db
    .prepare<[number], StoredFinding>(
      `SELECT id, severity, file, line, end_line AS endLine, title, body, suggested_fix AS suggestedFix
       FROM findings WHERE agent_run_id = ? ORDER BY id`,
    )
    .all(id);
  return {
    ...run,
    name: agentName ?? names(row.agentKey),
    // A follow-up run answers threads; it doesn't judge the PR (#23).
    verdict: row.agentKey === FOLLOW_UP.key ? null : verdictOf(row.status, rawResult, findings),
    findings,
    // Only a reviewer's result has rules (the Cartographer's and the follow-up agent's don't).
    rulesUsed:
      rawResult === null ? [] : (readStoredJson<Partial<ReviewResult>>(rawResult).rulesUsed ?? []),
    rulesSent: rulesSent === null ? [] : readStoredJson<SentRule[]>(rulesSent),
  };
}

// A done run always has raw_result, unless it was skipped for lack of rules (see drive()).
function verdictOf(
  status: AgentStatus,
  rawResult: string | null,
  findings: StoredFinding[],
): AgentRun['verdict'] {
  if (status !== 'done') return null;
  if (rawResult === null) return 'no-rules';
  return findings.some((f) => f.severity === 'blocker') ? 'blocker' : 'clean';
}

// The id of the latest run per agent, in agent-key order of first run.
export function latestRunIds(db: Db, sessionId: number): number[] {
  return db
    .prepare<[number], { id: number }>(
      `SELECT MAX(id) AS id FROM agent_runs WHERE session_id = ? GROUP BY agent_key ORDER BY MIN(id)`,
    )
    .all(sessionId)
    .map((r) => r.id);
}

// Whether any of the session's agents is queued or working.
export function anyRunActive(db: Db, sessionId: number): boolean {
  return (
    db
      .prepare<[number]>(
        `SELECT 1 FROM agent_runs WHERE session_id = ? AND status IN ('queued', 'working') LIMIT 1`,
      )
      .get(sessionId) !== undefined
  );
}

// Whether any agent run, in any session, is queued or working. One-shot runs (explain,
// consolidation, node chat) aren't agent runs, so they don't count.
export function anyRunActiveAnywhere(db: Db): boolean {
  return (
    db.prepare(`SELECT 1 FROM agent_runs WHERE status IN ('queued', 'working') LIMIT 1`).get() !==
    undefined
  );
}

// The stored transcript of one of this session's runs; undefined for an unknown run.
export function readTranscript(
  db: Db,
  sessionId: number,
  runId: number,
): StoredEntry[] | undefined {
  const run = db
    .prepare<[number, number]>(`SELECT 1 FROM agent_runs WHERE id = ? AND session_id = ?`)
    .get(runId, sessionId);
  if (run === undefined) return undefined;
  const rows = db
    .prepare<[number], { seq: number; json: string }>(
      `SELECT seq, entry_json AS json FROM transcript_entries WHERE agent_run_id = ? ORDER BY seq`,
    )
    .all(runId);
  return rows.map((r) => ({ seq: r.seq, entry: readStoredJson<TranscriptEntry>(r.json) }));
}
