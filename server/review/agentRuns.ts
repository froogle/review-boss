import { errorMessage } from '../../shared/errors';
import type { AgentHandle } from '../agents/runner';
import { runCartographer } from './cartographerRun';
import { FOLLOW_UP, isFollowUpAgent } from './followUp';
import { runFollowUp } from './followUpRun';
import type { Agent, ReviewPlan } from './plan';
import { runReviewer } from './reviewerRun';
import { type AgentRunsDeps, type RunControl, RunDriver } from './runDriver';
import {
  type AgentRun,
  anyRunActive,
  anyRunActiveAnywhere,
  latestRunIds,
  readRun,
  readTranscript,
  type SessionEvent,
  type StoredEntry,
} from './storedRuns';

export class ActiveRunError extends Error {}

// Starts agent runs, persists their progress in agent_runs/findings, and fans their events out
// to SSE subscribers. A RunDriver (runDriver.ts) drives each run; this class keeps what they
// share: the subscribers, the running agents, and whether the server or a session has stopped.
export class AgentRuns {
  private readonly listeners = new Map<number, Set<(e: SessionEvent) => void>>();
  private readonly handles = new Map<number, AgentHandle>();
  private readonly cancelled = new Set<number>(); // runs of closed sessions: no further writes or agents
  private readonly stop = new AbortController(); // aborted by stopAll
  private readonly sessionAborts = new Map<number, AbortController>(); // aborted by cancelSession
  private readonly control: RunControl;

  constructor(private readonly deps: AgentRunsDeps) {
    // Nothing survives a restart: any run still marked active was orphaned.
    deps.db
      .prepare(
        `UPDATE agent_runs SET status = 'error', error = 'Interrupted by a server restart'
         WHERE status IN ('queued', 'working')`,
      )
      .run();
    this.control = {
      deps,
      isStopped: () => this.isStopped(),
      isCancelled: (id) => this.cancelled.has(id),
      update: (id, sql, ...params) => this.update(id, sql, ...params),
      emit: (sessionId, e) => this.emit(sessionId, e),
      addHandle: (id, handle) => this.handles.set(id, handle),
      removeHandle: (id) => this.handles.delete(id),
    };
  }

  // A method, not a field: stopAll() can abort during any await, and a call is never narrowed.
  private isStopped(): boolean {
    return this.stop.signal.aborted;
  }

  // A run this class just wrote or read the id of: missing only if the database lost it.
  private existing(id: number): AgentRun {
    const run = this.get(id);
    if (!run) throw new Error(`Agent run ${id} not found`);
    return run;
  }

  private update(id: number, sql: string, ...params: unknown[]) {
    if (this.isStopped() || this.cancelled.has(id)) return;
    this.deps.db.prepare(`UPDATE agent_runs SET ${sql} WHERE id = ?`).run(...params, id);
    this.emitRun(id);
  }

  private async drive(
    run: RunDriver,
    plan: ReviewPlan,
    agent: Agent,
    options: { extraInstructions: string | null; regenerateBaseMap: boolean },
  ) {
    if ('focus' in agent) {
      const brief = await run.prepare(() => plan.brief(agent), options.extraInstructions);
      if (brief) await runReviewer(run, brief);
      return;
    }
    if (isFollowUpAgent(agent)) {
      const brief = await run.prepare(() => plan.brief(agent), options.extraInstructions);
      if (brief) await runFollowUp(run, brief);
      return;
    }
    const brief = await run.prepare(() => plan.brief(agent), options.extraInstructions);
    if (brief) await runCartographer(run, agent, brief, options.regenerateBaseMap);
  }

  private emitRun(id: number) {
    const run = this.existing(id);
    this.emit(run.sessionId, { event: 'run', data: run });
  }

  private emit(sessionId: number, e: SessionEvent) {
    const listeners = this.listeners.get(sessionId) ?? [];
    for (const fn of listeners) fn(e);
  }

  subscribe(sessionId: number, fn: (e: SessionEvent) => void): () => void {
    const set = this.listeners.get(sessionId) ?? new Set();
    this.listeners.set(sessionId, set);
    set.add(fn);
    return () => set.delete(fn);
  }

  // Latest run per agent, in agent-key order of first run.
  latest(sessionId: number): AgentRun[] {
    return latestRunIds(this.deps.db, sessionId).map((id) => this.existing(id));
  }

  // Whether any of the session's agents is queued or working (spec §10: post only once every
  // agent has finished or errored).
  running(sessionId: number): boolean {
    return anyRunActive(this.deps.db, sessionId);
  }

  // Whether any session's agents are queued or working (an update waits for them).
  anyRunning(): boolean {
    return anyRunActiveAnywhere(this.deps.db);
  }

  get(id: number): AgentRun | undefined {
    return readRun(this.deps.db, id, this.deps.names);
  }

  // The stored transcript of one of this session's runs; undefined for an unknown run.
  transcript(sessionId: number, runId: number): StoredEntry[] | undefined {
    return readTranscript(this.deps.db, sessionId, runId);
  }

  // Starts one of the plan's agents on its session; runs started from one plan share its context.
  // Throws ActiveRunError if this agent is already queued or working in the session.
  // `extraInstructions`: the user's text for a re-run. `regenerateBaseMap` (Cartographer only):
  // build a fresh base map even if a cached one is reusable.
  start(
    plan: ReviewPlan,
    reviewer: Agent,
    {
      extraInstructions = null,
      regenerateBaseMap = false,
    }: { extraInstructions?: string | null; regenerateBaseMap?: boolean } = {},
  ): AgentRun {
    const { db, now } = this.deps;
    const { session } = plan;
    const active = db
      .prepare<[number, string]>(
        `SELECT 1 FROM agent_runs WHERE session_id = ? AND agent_key = ? AND status IN ('queued', 'working')`,
      )
      .get(session.id, reviewer.key);
    if (active !== undefined) throw new ActiveRunError(`${reviewer.name} is already running`);

    // The default model until the driver has read the repo config.
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO agent_runs (session_id, agent_key, agent_name, model, status, started_at, extra_instructions) VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
      )
      .run(
        session.id,
        reviewer.key,
        reviewer.name,
        reviewer.model,
        now().toISOString(),
        extraInstructions,
      );
    const id = Number(lastInsertRowid);
    this.emitRun(id);
    void this.drive(new RunDriver(this.control, id, session), plan, reviewer, {
      extraInstructions,
      regenerateBaseMap,
    });
    return this.existing(id);
  }

  // After a Run review has started its agents: starts the follow-up agent (#23) once the plan's
  // context is gathered, if any thread has pushback, or as a failed run saying why the threads
  // couldn't be checked. Nothing when the session is closed or the server stops meanwhile, or when
  // the context itself fails (the other agents' runs report that). Never rejects.
  async startFollowUp(plan: ReviewPlan): Promise<void> {
    const signal = this.sessionSignal(plan.session.id);
    try {
      const check = await plan.pushback().catch(() => null);
      if (check === null || signal.aborted || this.isStopped()) return;
      if ('error' in check || check.threads.length > 0) this.start(plan, FOLLOW_UP);
    } catch (e) {
      if (e instanceof ActiveRunError || signal.aborted || this.isStopped()) return;
      console.error(`Could not start the follow-up agent: ${errorMessage(e)}`);
    }
  }

  // For agents a request waits on (consolidation, explain, expand), which are not agent runs:
  // aborts when the session is closed or the server stops.
  sessionSignal(sessionId: number): AbortSignal {
    const session = this.sessionAborts.get(sessionId) ?? new AbortController();
    this.sessionAborts.set(sessionId, session);
    return AbortSignal.any([session.signal, this.stop.signal]);
  }

  // Cancels everything (server shutdown). Rows are left as they are and swept on next start.
  stopAll(): void {
    this.stop.abort();
    for (const h of this.handles.values()) this.deps.runner.cancel(h);
  }

  // Cancels the session's queued/working runs (closing it): each ends as an error at once,
  // its agent is killed, and the run writes nothing more. Also aborts its sessionSignal.
  cancelSession(sessionId: number): void {
    const { db, now } = this.deps;
    this.sessionAborts.get(sessionId)?.abort();
    this.sessionAborts.delete(sessionId);
    const ids = db
      .prepare<[number], { id: number }>(
        `SELECT id FROM agent_runs WHERE session_id = ? AND status IN ('queued', 'working')`,
      )
      .all(sessionId);
    for (const { id } of ids) {
      this.update(
        id,
        `status = 'error', error = 'Cancelled: the session was closed', finished_at = ?`,
        now().toISOString(),
      );
      this.cancelled.add(id);
      const handle = this.handles.get(id);
      if (handle) this.deps.runner.cancel(handle);
    }
  }
}
