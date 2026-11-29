import {
  type AgentEvent,
  type AgentHandle,
  type AgentInput,
  type AgentRunner,
  type AgentSpec,
  EventQueue,
} from './runner';

// Spec §6.6: at most 5 agents at once (the four reviewers plus Cartographer). buildApp wraps
// the configured runner once, so every agent started through it shares this queue.
export const MAX_CONCURRENT_AGENTS = 5;

// Wraps a runner so at most `max` agents run at once; the rest wait (in start order) after one
// status 'queued' event, so callers can say they are waiting for a slot. A queued agent's timeout only starts once it runs.
export function limitConcurrency(inner: AgentRunner, max: number): AgentRunner {
  let active = 0;
  const waiting: (() => void)[] = [];
  const cancels = new Map<AgentHandle, () => void>();

  const release = () => {
    active--;
    waiting.shift()?.();
  };

  return {
    start<T>(spec: AgentSpec<T>, input: AgentInput) {
      const queue = new EventQueue<AgentEvent<T>>();
      const handle: AgentHandle<T> = { events: queue };
      let innerHandle: AgentHandle<T> | null = null;

      const run = async () => {
        active++;
        innerHandle = inner.start(spec, input);
        try {
          for await (const e of innerHandle.events) queue.push(e);
        } finally {
          queue.end();
          cancels.delete(handle);
          release();
        }
      };
      const go = () => void run();

      cancels.set(handle, () => {
        if (innerHandle) {
          inner.cancel(innerHandle);
          return;
        }
        waiting.splice(waiting.indexOf(go), 1);
        cancels.delete(handle);
        queue.push({ type: 'status', status: 'error', error: 'Cancelled' });
        queue.end();
      });

      if (active < max) go();
      else {
        waiting.push(go);
        queue.push({ type: 'status', status: 'queued' });
      }
      return handle;
    },
    cancel(handle) {
      cancels.get(handle)?.();
    },
  };
}
