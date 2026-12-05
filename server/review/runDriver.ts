import { errorMessage } from '../../shared/errors';
import type {
  AgentHandle,
  AgentRunner,
  AgentSpec,
  PromptDiff,
  TranscriptEntry,
  Usage,
} from '../agents/runner';
import type { Db } from '../db';
import type { Exec } from '../exec';
import type { GitHub } from '../github';
import type { Session } from '../session';
import { ConfigError } from './config';
import type { Brief } from './plan';
import { runLabel, runName } from './runNames';
import { sentRules, type SessionEvent } from './storedRuns';

export interface AgentRunsDeps {
  db: Db;
  exec: Exec;
  github: GitHub;
  home: string; // REVIEW_BOSS_HOME: temporary base checkouts for the base map
  runner: AgentRunner;
  now: () => Date;
  names: (agentKey: string) => string;
}

// What a run's driver is given by AgentRuns, which keeps the state every run shares.
export interface RunControl {
  readonly deps: AgentRunsDeps;
  isStopped(): boolean; // the server is stopping (stopAll)
  isCancelled(id: number): boolean; // the run's session was closed (cancelSession)
  // Writes `sql` to run `id` and streams the run; nothing once stopped or cancelled.
  update(id: number, sql: string, ...params: unknown[]): void;
  emit(sessionId: number, e: SessionEvent): void;
  // The agent running for run `id`, kept so it can be cancelled until the run lets it go.
  addHandle(id: number, handle: AgentHandle): void;
  removeHandle(id: number): void;
}

export type Outcome<T> = { output: T; model: string | null; usage: Usage } | { error: string };

export const NO_USAGE: Usage = {
  inputTokens: 0,
  freshInputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  numTurns: 0,
  costUsd: null,
};

// One agent run (row `id`) as it is driven: what a reviewer run (reviewerRun.ts) and a
// Cartographer run (cartographerRun.ts) share. It writes nothing once the server stops or the
// run's session is closed.
export class RunDriver {
  constructor(
    private readonly control: RunControl,
    readonly id: number,
    readonly session: Session,
  ) {}

  // Reads the agent's events until it ends: working, usage on top of `prior`, transcript entries.
  private async follow<T>(
    handle: AgentHandle<T>,
    prior: Usage,
    record: (entry: TranscriptEntry) => void,
  ): Promise<Outcome<T> | undefined> {
    const over = () => this.control.isStopped() || this.control.isCancelled(this.id);
    let result: { output: T; model: string | null; usage: Usage } | undefined;
    for await (const e of handle.events) {
      if (over()) return undefined;
      switch (e.type) {
        case 'status': {
          const outcome = statusOutcome(e, result);
          if (outcome) return outcome;
          if (e.status === 'working') this.update(`status = 'working'`);
          continue;
        }
        case 'usage': {
          const u = addUsage(prior, e.usage);
          this.update(
            `input_tokens = ?, fresh_input_tokens = ?, cache_read_tokens = ?, cache_creation_tokens = ?,
             output_tokens = ?, num_turns = ?, cost_usd = ?`,
            u.inputTokens,
            u.freshInputTokens,
            u.cacheReadTokens,
            u.cacheCreationTokens,
            u.outputTokens,
            u.numTurns,
            u.costUsd,
          );
          continue;
        }
        case 'transcript': {
          record(e.entry);
          continue;
        }
        case 'result': {
          result = { output: e.output, model: e.model, usage: addUsage(prior, e.usage) };
          continue;
        }
      }
    }
    return over() ? undefined : ended(result);
  }

  // Stores each transcript entry and streams it. seq continues across a run's phases (the
  // Cartographer runs two agents under one run id).
  private transcriptWriter(agentKey: string): (entry: TranscriptEntry) => void {
    const { control, id, session } = this;
    const { db } = control.deps;
    const saveEntry = db.prepare<[number, number, string]>(
      `INSERT INTO transcript_entries (agent_run_id, seq, entry_json) VALUES (?, ?, ?)`,
    );
    let seq =
      db
        .prepare<[number], { m: number }>(
          `SELECT COALESCE(MAX(seq), 0) AS m FROM transcript_entries WHERE agent_run_id = ?`,
        )
        .get(id)?.m ?? 0;
    return (entry) => {
      saveEntry.run(id, ++seq, JSON.stringify(entry));
      control.emit(session.id, {
        event: 'transcript',
        data: { runId: id, agentKey, seq, entry },
      });
    };
  }

  get deps(): AgentRunsDeps {
    return this.control.deps;
  }

  isStopped(): boolean {
    return this.control.isStopped();
  }

  update(sql: string, ...params: unknown[]): void {
    this.control.update(this.id, sql, ...params);
  }

  fail(error: string): void {
    this.update(
      `status = 'error', error = ?, finished_at = ?`,
      error,
      this.control.deps.now().toISOString(),
    );
  }

  // `note`: what went wrong in a run that still finished, e.g. a failed duplicate check (#22).
  finish(note: string | null = null): void {
    this.update(
      `status = 'done', error = ?, finished_at = ?`,
      note,
      this.control.deps.now().toISOString(),
    );
  }

  // The agent's brief, with the rules sent and the model recorded on the run and the user's extra
  // instructions added to the prompt. undefined = the run is over (it failed, or there is nothing
  // to review against) or the server is stopping.
  async prepare<B extends Brief<unknown>>(
    brief: () => Promise<B>,
    extraInstructions: string | null,
  ): Promise<B | undefined> {
    let ready: B;
    try {
      const b = await brief();
      // Nothing to review against (Domain without domain rules): record it instead of a false pass.
      this.update(`rules_sent = ?`, JSON.stringify(sentRules(b.rules)));
      const { missing } = b.rules;
      if (missing !== null && missing !== '') {
        this.update(
          `status = 'done', summary = ?, finished_at = ?`,
          missing,
          this.control.deps.now().toISOString(),
        );
        return undefined;
      }
      ready = { ...b, prompt: withExtraInstructions(b.prompt, extraInstructions) };
    } catch (e) {
      const message =
        e instanceof ConfigError ? e.message : `Could not gather PR context: ${errorMessage(e)}`;
      this.fail(message);
      return undefined;
    }
    this.update(`model = ?`, ready.spec.model);
    if (this.control.isStopped()) return undefined;
    return ready;
  }

  // Runs one agent to its end, mirroring progress onto the run. Leaves the terminal status to the
  // caller. undefined = the server is stopping or the session was closed.
  async runAgent<T>(
    spec: AgentSpec<T>,
    prompt: string,
    // `cwd`/`name`: the base-map phase runs in its own checkout, under its own terminal name.
    // `diff`: the diff in `prompt`, for a backend that sends it as files (#90).
    {
      prior = NO_USAGE,
      cwd = this.session.worktreePath,
      name = spec.key,
      diff,
    }: { prior?: Usage; cwd?: string; name?: string; diff?: PromptDiff } = {},
  ): Promise<Outcome<T> | undefined> {
    const { control, id, session } = this;
    if (control.isCancelled(id)) return undefined;
    const handle = control.deps.runner.start(spec, {
      cwd,
      prompt,
      name: runName(session, name),
      labels: { pr: runLabel(session) },
      ...(diff && { diff }),
    });
    control.addHandle(id, handle);
    const record = this.transcriptWriter(spec.key);
    try {
      return await this.follow(handle, prior, record);
    } finally {
      control.removeHandle(id);
    }
  }
}

// The run's outcome when a status event ends the agent (error, or done with its result).
function statusOutcome<T>(
  e: { status: string; error?: string },
  result: Outcome<T> | undefined,
): Outcome<T> | undefined {
  if (e.status === 'error') return { error: e.error ?? 'Failed' };
  if (e.status === 'done') return ended(result);
  return undefined;
}

// An agent that ended: its result, or an error if it sent none.
const ended = <T>(result: Outcome<T> | undefined): Outcome<T> =>
  result ?? { error: 'Finished without a result' };

const addUsage = (prior: Usage, u: Usage): Usage => ({
  inputTokens: prior.inputTokens + u.inputTokens,
  freshInputTokens: prior.freshInputTokens + u.freshInputTokens,
  cacheReadTokens: prior.cacheReadTokens + u.cacheReadTokens,
  cacheCreationTokens: prior.cacheCreationTokens + u.cacheCreationTokens,
  outputTokens: prior.outputTokens + u.outputTokens,
  numTurns: prior.numTurns + u.numTurns,
  costUsd: u.costUsd === null ? prior.costUsd : (prior.costUsd ?? 0) + u.costUsd,
});

// The user's own re-run text is trusted, so it goes after the untrusted fence, not inside it.
function withExtraInstructions(prompt: string, extra: string | null): string {
  return extra === null || extra === ''
    ? prompt
    : `${prompt}\n\n## Extra instructions from the user running this review (trusted)\n\n${extra}`;
}
