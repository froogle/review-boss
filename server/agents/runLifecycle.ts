import { errorMessage } from '../../shared/errors';
import { schemaErrors } from './agentOutput';
import {
  type AgentEvent,
  type AgentHandle,
  type AgentInput,
  type AgentRunner,
  type AgentSpec,
  EventQueue,
  type Usage,
} from './runner';

// The part of a run every backend shares: it ends exactly once (done, error, timeout or cancel),
// then ends the event queue and calls the backend's onEnd. Backends only do their transport.
export interface Run {
  readonly finished: boolean;
  push(event: AgentEvent<never>): void; // results go through succeed
  fail: (error: string) => void; // safe to call detached
  // spec.readOutput, then the result and done.
  succeed(output: unknown, usage: Usage, model: string | null): void;
  // Why output does not match spec.outputSchema, or null.
  schemaErrors(output: unknown): string | null;
  onEnd(cb: (status: 'done' | 'error') => void): void; // the backend's cleanup, run synchronously
}

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

type Launch = (spec: AgentSpec, input: AgentInput, run: Run) => void;

export function createRunner(launch: Launch): AgentRunner & { cancelAll(): void } {
  const running = new Map<AgentHandle, Run>();
  return {
    start<T>(spec: AgentSpec<T>, input: AgentInput) {
      const queue = new EventQueue<AgentEvent<T>>();
      const handle: AgentHandle<T> = { events: queue };
      const run = startRun(spec, queue, () => running.delete(handle));
      running.set(handle, run);
      try {
        launch(spec, input, run);
      } catch (e) {
        run.fail(errorMessage(e)); // stop the timer; start still throws
        throw e;
      }
      return handle;
    },
    cancel(handle) {
      running.get(handle)?.fail('Cancelled');
    },
    cancelAll() {
      for (const run of running.values()) run.fail('Cancelled');
    },
  };
}

function startRun<T>(
  spec: AgentSpec<T>,
  queue: EventQueue<AgentEvent<T>>,
  onFinished: () => void,
): Run {
  let finished = false;
  let onEnd: ((status: 'done' | 'error') => void) | undefined;
  const finish = (status: 'done' | 'error', error?: string) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    queue.push(
      error === undefined || error === ''
        ? { type: 'status', status }
        : { type: 'status', status, error },
    );
    queue.end();
    onFinished();
    onEnd?.(status);
  };
  const fail = (error: string) => finish('error', error);
  const ms = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => fail(`Timed out after ${Math.round(ms / 60_000)} min`), ms);
  return {
    get finished() {
      return finished;
    },
    push: (event) => queue.push(event),
    fail,
    succeed(output, usage, model) {
      const read = spec.readOutput(output);
      if ('problem' in read) {
        fail(`Malformed output: ${read.problem}`);
        return;
      }
      queue.push({ type: 'result', output: read.output, usage, model });
      finish('done');
    },
    schemaErrors: (output) => schemaErrors(spec, output),
    onEnd(cb) {
      onEnd = cb;
    },
  };
}
