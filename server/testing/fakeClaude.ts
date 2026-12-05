import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';

import type { SpawnAgent } from '../agents/spawn';
import { isJsonObject, type JsonObject, parseJsonObject } from '../json';

const FIXTURES = new URL('../../test/fixtures/claude/', import.meta.url);

const readFixtureObject = (text: string, what: string): JsonObject => {
  const value = parseJsonObject(text);
  if (!value) throw new Error(`${what} is not a JSON object`);
  return value;
};

// A recorded `claude -p --output-format stream-json` transcript, one event object per line.
export function loadTranscript(name: string): JsonObject[] {
  return readFileSync(new URL(`${name}.jsonl`, FIXTURES), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l, i) => readFixtureObject(l, `${name}.jsonl line ${i + 1}`));
}

export function loadFixtureSchema(): JsonObject {
  return readFixtureObject(
    readFileSync(new URL('review-result.schema.json', FIXTURES), 'utf8'),
    'review-result.schema.json',
  );
}

// Replaces the final `result` event's fields (e.g. structured_output) in a transcript.
export function withResult(events: JsonObject[], patch: JsonObject): JsonObject[] {
  return events.map((e) => (e['type'] === 'result' ? { ...e, ...patch } : e));
}

// Gives a transcript one API message with `usage`: every assistant event carries its id and usage,
// and the `result` event the same usage.
export function withUsage(events: JsonObject[], usage: JsonObject): JsonObject[] {
  return events.map((e) => {
    if (e['type'] === 'result') return { ...e, usage };
    if (e['type'] !== 'assistant') return e;
    const message = isJsonObject(e['message']) ? e['message'] : {};
    return { ...e, message: { ...message, id: 'msg_fake', usage } };
  });
}

export interface FakeScript {
  events: JsonObject[] | string[]; // objects are JSON-encoded; strings written as-is
  stderr?: string;
  exitCode?: number;
  hang?: boolean; // write the events, then stay alive until killed
}

export interface SpawnCall {
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}

// The fake `claude` runner (spec §13): a SpawnAgent that replays a recorded stream-json
// transcript on stdout instead of starting a process. Each call takes the next script
// (the last one repeats), so a retry can get a different transcript.
export function fakeClaude(
  ...scripts: FakeScript[]
): SpawnAgent & { calls: SpawnCall[]; killed: NodeJS.Signals[] } {
  const calls: SpawnCall[] = [];
  const killed: NodeJS.Signals[] = [];
  const spawn: SpawnAgent = (cmd, args, opts) => {
    type CloseListener = (code: number | null, signal: NodeJS.Signals | null) => void;
    const script = scripts[Math.min(calls.length, scripts.length - 1)];
    if (!script) throw new Error('fakeClaude needs at least one script');
    calls.push({ cmd, args, cwd: opts.cwd, env: opts.env });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const closeListeners: CloseListener[] = [];
    let closed = false;
    const close = (code: number | null, signal: NodeJS.Signals | null) => {
      if (closed) return;
      closed = true;
      stdout.end();
      stderr.end();
      // Like a real child: 'close' fires after stdio has drained.
      setImmediate(() => {
        for (const cb of closeListeners.splice(0)) cb(code, signal);
      });
    };
    setImmediate(() => {
      if (closed) return;
      if ((script.stderr ?? '') !== '') stderr.write(script.stderr);
      for (const e of script.events) {
        if (stdout.writableEnded) return; // killed mid-stream (close() ends stdout)
        stdout.write((typeof e === 'string' ? e : JSON.stringify(e)) + '\n');
      }
      if (script.hang !== true) close(script.exitCode ?? 0, null);
    });
    return {
      stdout,
      stderr,
      kill(signal = 'SIGTERM') {
        killed.push(signal);
        close(null, signal);
      },
      // The fake never fails to start, so 'error' listeners are never called.
      once: (...[event, cb]: ['close', CloseListener] | ['error', (err: Error) => void]) => {
        if (event === 'close') closeListeners.push(cb);
      },
    };
  };
  return Object.assign(spawn, { calls, killed });
}
