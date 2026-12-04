import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import type { SpawnAgent } from '../agents/spawn';
import type { Exec } from '../exec';
import type { JsonObject } from '../json';

export interface FakeTerminal {
  name: string;
  cwd: string;
  labels: Record<string, string>;
  state: 'live' | 'finished';
  status?: JsonObject | null; // the last hc status, as `hc get` reports it
}

export interface HcRun {
  name: string;
  argv: string[]; // the program after `--`
  sessionId: string; // claude's --session-id
  // The file the agent was told to write (the allow rule on it).
  findingsPath: string;
  status(state: string, extra?: JsonObject): void; // emits an hc `status` event
  finished(exitCode: number): void; // emits `finished`
  writeFindings(content: unknown): void;
  eventsExit(): void; // `hc events` exits, as if hc itself stopped
}

export interface FakeHc {
  exec: Exec;
  spawn: SpawnAgent;
  calls: string[][];
  terminals: Map<string, FakeTerminal>;
  openStreams(): number;
  gitCommonDir: string;
  onKeys: ((keys: string[]) => void) | undefined; // called after each `hc keys`
  onSend: ((text: string) => void) | undefined; // called after each `hc send`
  onKill: ((name: string) => void) | undefined; // called when `hc kill` ends a live program
}

// The argument at `i`. The fake is only driven by hcRunner, so a missing one is a bug there.
function argAt(args: string[], i: number): string {
  const arg = args[i];
  if (arg === undefined) throw new Error(`fake hc: no argument ${i} in: ${args.join(' ')}`);
  return arg;
}

// A `key=value` label.
function splitLabel(label: string): [string, string] {
  const [k, v] = label.split('=', 2);
  if (k === undefined || v === undefined) throw new Error(`fake hc: bad label ${label}`);
  return [k, v];
}

interface EventStream {
  label: string; // the `--label k=v` it subscribed with
  out: PassThrough;
  close(): void;
}

const reply = (stdout: string) => ({ stdout, stderr: '' });

// A fake `hc`: an Exec for the one-shot commands (run, get, keys, kill, rm) and a SpawnAgent
// for `hc events`, which streams JSON-RPC lines the test emits through the HcRun passed to
// `onRun`. Terminals named in `existing` are there before any run.
export function fakeHc(
  onRun: (run: HcRun) => void = () => {},
  existing: FakeTerminal[] = [],
): FakeHc {
  return new FakeHcServer(onRun, existing);
}

class FakeHcServer implements FakeHc {
  private readonly streams = new Set<EventStream>();
  private seq = 0;
  readonly calls: string[][] = [];
  readonly terminals: Map<string, FakeTerminal>;
  gitCommonDir = '/repo/.git';
  onKeys: ((keys: string[]) => void) | undefined;
  onSend: ((text: string) => void) | undefined;
  onKill: ((name: string) => void) | undefined;

  readonly exec: Exec = async (cmd, args) => {
    this.calls.push([cmd, ...args]);
    // `git rev-parse --git-common-dir` in the worktree: the main repo's .git.
    if (cmd === 'git') return reply(`${this.gitCommonDir}\n`);
    switch (args[0]) {
      case 'get': {
        return reply(this.get(argAt(args, 1)));
      }
      case 'keys': {
        setImmediate(() => this.onKeys?.(args.slice(2, -1)));
        return reply('{}');
      }
      case 'send': {
        const text = argAt(args, 2);
        setImmediate(() => this.onSend?.(text));
        return reply('{}');
      }
      case 'run': {
        return reply(this.run(args));
      }
      case 'kill': {
        this.kill(argAt(args, 1));
        return reply('{}');
      }
      case 'rm': {
        this.terminals.delete(argAt(args, 1));
        return reply('{}');
      }
      default: {
        return reply('{}');
      }
    }
  };

  readonly spawn: SpawnAgent = (cmd, args) => {
    this.calls.push([cmd, ...args]);
    const out = new PassThrough();
    const closeListeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
    const stream: EventStream = {
      label: argAt(args, args.indexOf('--label') + 1),
      out,
      close: () => {
        this.streams.delete(stream);
        out.end();
        setImmediate(() => {
          for (const cb of closeListeners.splice(0)) cb(null, 'SIGTERM');
        });
      },
    };
    this.streams.add(stream);
    // Like the real one: a snapshot line first, once subscribed.
    setImmediate(() =>
      out.write(JSON.stringify({ channel: null, seq: this.seq, terminals: [] }) + '\n'),
    );
    return {
      stdout: out,
      stderr: new PassThrough(),
      kill: () => stream.close(),
      // `hc events` never fails to start here, so 'error' listeners are never called.
      once: (
        ...[event, cb]:
          | ['close', (code: number | null, signal: NodeJS.Signals | null) => void]
          | ['error', (err: Error) => void]
      ) => {
        if (event === 'close') closeListeners.push(cb);
      },
    };
  };

  constructor(
    private readonly onRun: (run: HcRun) => void,
    existing: FakeTerminal[],
  ) {
    this.terminals = new Map(existing.map((t) => [t.name, { ...t }]));
  }

  // The event streams subscribed to one of `labels`.
  private streamsFor(labels: Record<string, string>): EventStream[] {
    return [...this.streams].filter((s) => {
      const [k, v] = splitLabel(s.label);
      return labels[k] === v;
    });
  }

  private emit(labels: Record<string, string>, type: string, data: object) {
    const line = {
      jsonrpc: '2.0',
      method: 'event',
      params: { data, seq: ++this.seq, terminal: 't9', type },
    };
    for (const s of this.streamsFor(labels)) s.out.write(JSON.stringify(line) + '\n');
  }

  private get(name: string): string {
    const t = this.terminals.get(name);
    if (!t) throw Object.assign(new Error('not_found'), { code: 3 });
    return JSON.stringify({
      name: t.name,
      cwd: t.cwd,
      labels: t.labels,
      state: t.state,
      status: t.status ?? null,
    });
  }

  // `hc run`: a live terminal, and the HcRun handed to onRun for the test to drive.
  private run(args: string[]): string {
    const flag = (f: string) => argAt(args, args.indexOf(f) + 1);
    const name = flag('--name');
    if (this.terminals.get(name)?.state === 'live') throw new Error(`name ${name} is taken`);
    const labels: Record<string, string> = {};
    for (const [i, a] of args.entries()) {
      if (a !== '--label') {
        continue;
      }

      const [k, v] = splitLabel(argAt(args, i + 1));
      labels[k] = v;
    }
    const t: FakeTerminal = { name, cwd: flag('--cwd'), labels, state: 'live' };
    this.terminals.set(name, t);
    const argv = args.slice(args.indexOf('--') + 1);
    const edit = argv.find((a) => a.startsWith('Edit(//'));
    if (edit === undefined) throw new Error('fake hc: run has no Edit(//…) allow rule');
    const findingsPath = edit.slice('Edit(/'.length, -1);
    const sessionId = argAt(argv, argv.indexOf('--session-id') + 1);
    setImmediate(() =>
      this.onRun({
        name,
        argv,
        sessionId,
        findingsPath,
        status: (state, extra) => {
          t.status = { app: 'claude-code', state, ...extra };
          this.emit(labels, 'status', { reported: true, status: t.status });
        },
        finished: (exitCode) => {
          t.state = 'finished';
          this.emit(labels, 'finished', { exit_code: exitCode, reason: 'exited' });
        },
        writeFindings: (content) =>
          writeFileSync(
            findingsPath,
            typeof content === 'string' ? content : JSON.stringify(content),
          ),
        eventsExit: () => {
          for (const s of this.streamsFor(labels)) s.close();
        },
      }),
    );
    return JSON.stringify({ address: 't9', name, state: 'live' });
  }

  private kill(name: string) {
    const t = this.terminals.get(name);
    if (t?.state === 'live') this.onKill?.(name);
    if (t) t.state = 'finished';
  }

  openStreams(): number {
    return this.streams.size;
  }
}

// Appends `lines` to the session log interactive claude keeps under `home` for session `sessionId`
// (the session log is found by its name in any project dir); returns its path.
export function writeSessionLog(home: string, sessionId: string, lines: object[]): string {
  const dir = join(home, '.claude', 'projects', '-work-pr-1');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sessionId}.jsonl`);
  appendFileSync(path, lines.map((l) => JSON.stringify(l) + '\n').join(''));
  return path;
}
