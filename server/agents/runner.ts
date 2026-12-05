// The AgentRunner seam (spec §6.8). Backends: the CLI one in cliRunner.ts (v1) and the `hc`
// one in hcRunner.ts, both on runLifecycle.ts. A runner knows nothing about reviewers or findings: it runs an agent
// spec against an input and yields events, ending with a validated `result` (output that
// matched spec.outputSchema, read by spec.readOutput) or an `error` status.

export type AgentStatus = 'queued' | 'working' | 'done' | 'error';

// The claude CLI's --effort levels.
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

// Every agent's effort unless its spec sets one (none does).
export const DEFAULT_EFFORT: Effort = 'medium';

// T: the output type, the one outputSchema describes. ajv's JSONSchemaType<T> could tie the two
// only for schemas without optional fields (it needs `nullable` on them, which would change the
// schema the agent is given), so each spec reads its output with a typed guard written next to
// its schema (agentOutput.ts: outputReader).
export interface AgentSpec<T = unknown> {
  key: string; // e.g. 'security'; later 'performance', 'cartographer', ...
  model: string; // CLI alias or full model id
  effort?: Effort; // default DEFAULT_EFFORT
  systemPrompt: string;
  outputSchema: object; // JSON Schema the final result must match
  // Reads output that matched the schema as a T, with the checks JSON Schema can't express;
  // a problem = malformed.
  readOutput: (output: unknown) => { output: T } | { problem: string };
  tools?: string[]; // built-in tools; default read-only set (ADR 0001)
  allowedTools?: string[]; // permission allow rules; default read + read-only git
  // Extra shell commands allowed by prefix on top of allowedTools (per-repo opt-in, spec §6.7).
  // Validated plain commands (server/review/config.ts); the CLI backend makes each `Bash(<cmd>:*)`.
  allowedCommands?: string[];
  timeoutMs?: number; // default 15 min (spec §6.6)
}

export interface AgentInput {
  cwd: string; // the session worktree
  prompt: string;
  // For backends that show the run somewhere (hc: the terminal name and labels). The CLI ignores them.
  name?: string;
  labels?: Record<string, string>;
  // The diff `prompt` carries, for a backend that hands it over as files (hc, #90). The CLI ignores it.
  diff?: PromptDiff;
}

// The changed-files list and diff inside a prompt, as data.
export interface PromptDiff {
  section: string; // that part of `prompt`, exactly as it appears there (its last occurrence)
  files: { path: string; entry: string }[]; // per changed file, in list order: head path, its line in the list
  note: string; // the rest of the section, as in `prompt`: the excluded list, why no diff is sent ('' if neither)
  diff: string | null; // the raw combined `git diff` of `files`; null = stats only (§6.5)
}

export interface Usage {
  inputTokens: number; // fresh + cache read + cache write
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  numTurns: number; // API messages (distinct message ids)
  costUsd: number | null; // null while running (no live cost in the stream)
}

export type TranscriptEntry =
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; id: string; name: string; input: unknown }
  | { kind: 'tool_result'; toolUseId: string; isError: boolean; content: string }
  | { kind: 'denied'; toolUseId: string; toolName: string; message: string };

// T: the spec's output type. AgentEvent<never> is any event but a result.
export type AgentEvent<T = unknown> =
  | { type: 'status'; status: AgentStatus; error?: string }
  | { type: 'transcript'; entry: TranscriptEntry }
  | { type: 'usage'; usage: Usage }
  | { type: 'result'; output: T; usage: Usage; model: string | null };

export interface AgentHandle<T = unknown> {
  // Single consumer. Ends after the terminal status ('done' or 'error').
  events: AsyncIterable<AgentEvent<T>>;
}

export interface AgentRunner {
  start<T>(spec: AgentSpec<T>, input: AgentInput): AgentHandle<T>;
  cancel(handle: AgentHandle): void; // ends the run with status error 'Cancelled'
}

// A push-to-pull queue backing AgentHandle.events.
export class EventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private waiting: ((r: IteratorResult<T>) => void) | null = null;
  private ended = false;

  push(item: T): void {
    if (this.ended) return;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w({ value: item, done: false });
    } else this.items.push(item);
  }

  end(): void {
    this.ended = true;
    if (this.waiting) this.waiting({ value: undefined, done: true });
    this.waiting = null;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    for (;;) {
      if (this.items.length > 0) {
        yield* this.items.splice(0);
        continue;
      }
      if (this.ended) return;
      const r = await new Promise<IteratorResult<T>>((res) => (this.waiting = res));
      if (r.done) return;
      yield r.value;
    }
  }
}
