import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { consolidationSpec } from '../consolidation';
import { explainSpec } from '../explain';
import { isJsonObject, type JsonObject, parseJson, parseJsonObject } from '../json';
import { baseMapSpec } from '../review/architectureMap';
import { CARTOGRAPHER, cartographerSpec } from '../review/cartographer';
import { expandSpec } from '../review/expand';
import { REVIEWERS, reviewerSpec } from '../review/reviewers';
import { loadFixtureSchema } from '../testing/fakeClaude';
import { type FakeHc, fakeHc, type HcRun } from '../testing/fakeHc';
import { createHcRunner, recoverHcRuns } from './hcRunner';
import type { AgentEvent, AgentSpec } from './runner';

const securitySpec: AgentSpec = {
  key: 'security',
  model: 'haiku',
  systemPrompt: 'You are the Security reviewer.',
  outputSchema: loadFixtureSchema(),
  readOutput: (output) => ({ output }),
};
const input = {
  cwd: '/work/pr-1',
  prompt: 'Review this PR.',
  name: 'review-7-security',
  labels: { pr: '7' },
};
const good = {
  summary: 'One injection.',
  findings: [
    {
      severity: 'blocker',
      file: 'a.js',
      line: 4,
      title: 'SQL injection',
      body: 'Uses string concat.',
    },
  ],
  rulesUsed: [],
};

async function collect(events: AsyncIterable<AgentEvent>) {
  const out: AgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

function setup(
  onRun: (run: HcRun) => void,
  opts: { timeoutMs?: number; existing?: Parameters<typeof fakeHc>[1]; userHome?: string } = {},
) {
  const hc = fakeHc(onRun, opts.existing);
  const runsDir = mkdtempSync(join(tmpdir(), 'rb-hc-'));
  const runner = createHcRunner({
    exec: hc.exec,
    spawn: hc.spawn,
    userHome: opts.userHome ?? '/home/user',
    runsDir,
    trustRetryMs: 1,
  });
  return {
    hc,
    runner,
    runsDir,
    spec: { ...securitySpec, ...(opts.timeoutMs !== undefined && { timeoutMs: opts.timeoutMs }) },
  };
}

// A user home with a ~/.claude.json, for the trust and session-log tests.
function tempHome(projects: Record<string, object> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'rb-home-'));
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ numStartups: 3, projects }, null, 2));
  const config = (): JsonObject => {
    const c = parseJsonObject(readFileSync(join(home, '.claude.json'), 'utf8'));
    if (!c) throw new Error('~/.claude.json is not a JSON object');
    return c;
  };
  const projectEntries = (): JsonObject => {
    const p = config()['projects'];
    if (!isJsonObject(p)) throw new Error('~/.claude.json has no projects');
    return p;
  };
  // One project's entry in ~/.claude.json.
  const project = (path: string): unknown => projectEntries()[path];
  // What claude does on "Yes, I trust this folder": trust is keyed by the main repo root.
  const acceptTrust = () => {
    const entry = project('/repo');
    const c = config();
    c['projects'] = {
      ...projectEntries(),
      '/repo': {
        ...(isJsonObject(entry) && entry),
        hasTrustDialogAccepted: true,
        lastCost: 0.01,
      },
    };
    writeFileSync(join(home, '.claude.json'), JSON.stringify(c));
  };
  return { home, config, project, acceptTrust };
}

// The argv of the first `hc run`.
function hcRunCall(hc: FakeHc) {
  const call = hc.calls.find((c) => c[1] === 'run');
  if (!call) throw new Error('hc run was not called');
  return call;
}

const ok = (run: HcRun) => {
  run.status('idle');
  run.status('working');
  run.writeFindings(good);
  run.status('done');
};

describe('hc AgentRunner', () => {
  it('runs claude in a named terminal: working from hc events, then the validated findings.json, then done', async () => {
    const { hc, runner, spec } = setup(ok);
    const events = await collect(runner.start(spec, input).events);

    expect(events.filter((e) => e.type === 'status').map((e) => e.status)).toEqual([
      'working',
      'done',
    ]);
    const result = events.find((e) => e.type === 'result');
    expect(result).toMatchObject({ output: good, model: 'haiku' });
    expect(events.at(-1)).toEqual({ type: 'status', status: 'done' });

    const run = hcRunCall(hc);
    const after = (flag: string) => run[run.indexOf(flag) + 1];
    expect(after('--name')).toBe('review-7-security');
    expect(after('--cwd')).toBe('/work/pr-1');
    expect(run).toEqual(
      expect.arrayContaining(['--bg', '--no-parent', '--no-notify', '--label', 'pr=7']),
    );
    // The terminal is ended and removed once the result is in, and the event stream closed.
    await vi.waitFor(() => {
      expect(hc.calls).toContainEqual(['hc', 'kill', 'review-7-security', '--json']);
      expect(hc.calls).toContainEqual(['hc', 'rm', 'review-7-security', '--json']);
      expect(hc.openStreams()).toBe(0);
    });
  });

  it('still succeeds when hc events exits right after done, while findings.json is read', async () => {
    const { runner, spec } = setup((run) => {
      ok(run);
      run.eventsExit();
    });
    const events = await collect(runner.start(spec, input).events);

    expect(events.find((e) => e.type === 'result')).toMatchObject({ output: good });
    expect(events.at(-1)).toEqual({ type: 'status', status: 'done' });
  });
  it('passes the ADR 0001 isolation flags to an interactive claude, and lets it write only findings.json', async () => {
    const { hc, runner, spec, runsDir } = setup(ok);
    await collect(runner.start({ ...spec, allowedCommands: ['npm run lint'] }, input).events);

    const run = hcRunCall(hc);
    const argv = run.slice(run.indexOf('--') + 1);
    expect(argv[0]).toBe('env');
    expect(argv.slice(argv.indexOf('claude') - 1, argv.indexOf('claude') + 1)).toEqual([
      'CLAUDE_CODE_DISABLE_AUTO_MEMORY=1',
      'claude',
    ]);
    // The hc core's environment can carry a parent Claude session's ids and messaging socket (ADR 0002).
    const unset = argv.slice(0, argv.indexOf('claude')).filter((_, i, a) => a[i - 1] === '-u');
    expect(unset).toEqual(
      expect.arrayContaining([
        'CLAUDECODE',
        'CLAUDE_CODE_SESSION_ID',
        'CLAUDE_CODE_MESSAGING_SOCKET',
        'CLAUDE_CODE_MESSAGING_TOKEN',
        'CLAUDE_CODE_CHILD_SESSION',
      ]),
    );
    const after = (flag: string) => argv[argv.indexOf(flag) + 1];
    expect(argv).toContain('--no-chrome');
    expect(argv).not.toContain('-p');
    expect(after('--model')).toBe('haiku');
    expect(after('--setting-sources')).toBe('');
    expect(argv).toContain('--strict-mcp-config');
    expect(after('--permission-mode')).toBe('dontAsk');
    expect(argv.join(' ')).not.toMatch(/bypass|dangerously/i);
    expect(after('--tools')).toBe('Read,Grep,Glob,Bash,Write');
    expect(after('--disallowedTools')).toBe('Bash(git * --output*)');
    expect(parseJson(after('--settings') ?? '')).toEqual({
      disableAllHooks: true,
      claudeMdExcludes: ['/home/user/.claude/**'],
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: false,
        allowUnsandboxedCommands: false,
        filesystem: { denyWrite: ['/work/pr-1'] },
        network: { allowedDomains: [] },
      },
    });
    const allowed = argv.slice(
      argv.indexOf('--allowedTools') + 1,
      argv.indexOf('--disallowedTools'),
    );
    const edits = allowed.filter((a) => a.startsWith('Edit('));
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatch(
      // eslint-disable-next-line security/detect-non-literal-regexp -- built from this test's own temp dir
      new RegExp(String.raw`^Edit\(/${runsDir}/[0-9a-f]+/findings\.json\)$`),
    );
    expect(allowed).toEqual(
      expect.arrayContaining(['Read(./**)', 'Bash(git log:*)', 'Bash(npm run lint:*)']),
    );
    // The prompt (with the output schema) goes in a task file beside findings.json, not on the command line.
    expect(argv.at(-1)).toMatch(/^Read \/.+\/task\.md and follow/);
  });

  it('starts claude at medium effort, with the env vars that would override it unset', async () => {
    const { hc, runner, spec } = setup(ok);
    await collect(runner.start(spec, input).events);

    const run = hcRunCall(hc);
    const argv = run.slice(run.indexOf('--') + 1);
    const claudeAt = argv.indexOf('claude');
    // A claude flag, after the env prefix.
    expect(argv.indexOf('--effort')).toBeGreaterThan(claudeAt);
    expect(argv[argv.indexOf('--effort') + 1]).toBe('medium');
    const unset = argv.slice(0, claudeAt).filter((_, i, a) => a[i - 1] === '-u');
    expect(unset).toEqual(expect.arrayContaining(['CLAUDE_CODE_EFFORT_LEVEL', 'CLAUDE_EFFORT']));
  });

  // hc has no StructuredOutput tool (that comes from -p --json-schema): the runner says how to return.
  it('tells claude to write findings.json, and no agent spec mentions StructuredOutput', async () => {
    const { hc, runner, spec } = setup(ok);
    await collect(runner.start(spec, input).events);
    const run = hcRunCall(hc);
    const system = run[run.indexOf('--append-system-prompt') + 1];
    expect(system).toMatch(/^You are the Security reviewer\./);
    expect(system).toMatch(/write your result to \/.+\/findings\.json with the Write tool/);
    expect(system).not.toMatch(/StructuredOutput/);

    const specs = [
      ...REVIEWERS.map(reviewerSpec),
      cartographerSpec(CARTOGRAPHER),
      baseMapSpec(CARTOGRAPHER),
      expandSpec(),
      consolidationSpec(),
      explainSpec(),
    ];
    expect(
      specs.filter((s) => s.systemPrompt.includes('StructuredOutput')).map((s) => s.key),
    ).toEqual([]);
  });

  it('writes the prompt and the output schema to the task file', async () => {
    let task = '';
    const { runner, spec } = setup((run) => {
      task = readFileSync(join(dirname(run.findingsPath), 'task.md'), 'utf8');
      ok(run);
    });
    await collect(runner.start(spec, input).events);
    expect(task).toContain('Review this PR.');
    expect(task).toContain('"rulesUsed"');
    expect(task).toMatch(/findings\.json/);
  });

  it('accepts the folder trust prompt once, then carries on', async () => {
    const { hc, runner, spec } = setup((run) => {
      run.status('blocked', { kind: 'permission', msg: 'trust this folder' });
      ok(run);
    });
    const events = await collect(runner.start(spec, input).events);
    expect(hc.calls.filter((c) => c[1] === 'keys')).toEqual([
      ['hc', 'keys', 'review-7-security', 'down', 'enter', '--json'],
    ]);
    expect(events.at(-1)).toEqual({ type: 'status', status: 'done' });
  });

  it('presses again while the trust prompt is still up (a booting TUI drops keys)', async () => {
    let presses = 0;
    const hc = fakeHc((run) => {
      run.status('blocked', { kind: 'permission', msg: 'trust this folder' });
      hc.onKeys = () => {
        if (++presses < 3) return; // dropped
        hc.onKeys = undefined;
        ok(run);
      };
    });
    const runner = createHcRunner({
      exec: hc.exec,
      spawn: hc.spawn,
      userHome: '/home/user',
      runsDir: mkdtempSync(join(tmpdir(), 'rb-hc-')),
      trustRetryMs: 1,
    });
    const events = await collect(runner.start(securitySpec, input).events);
    expect(presses).toBe(3);
    expect(events.at(-1)).toEqual({ type: 'status', status: 'done' });
  });

  describe('a turn that ends without findings.json', () => {
    const NUDGE = 'Write your result to findings.json now, as described in task.md';

    it('gets one nudge in the terminal, and the run succeeds if the second turn writes it', async () => {
      const hc = fakeHc((run) => {
        run.status('working');
        run.status('done');
        hc.onSend = () => {
          run.status('working');
          run.writeFindings(good);
          run.status('done');
        };
      });
      const runner = createHcRunner({
        exec: hc.exec,
        spawn: hc.spawn,
        userHome: '/home/user',
        runsDir: mkdtempSync(join(tmpdir(), 'rb-hc-')),
        trustRetryMs: 1,
      });
      const events = await collect(runner.start(securitySpec, input).events);
      expect(hc.calls.filter((c) => c[1] === 'send')).toEqual([
        ['hc', 'send', 'review-7-security', NUDGE, '--json'],
      ]);
      expect(events.find((e) => e.type === 'result')).toMatchObject({ output: good });
      expect(events.filter((e) => e.type === 'status').map((e) => e.status)).toEqual([
        'working',
        'done',
      ]);
    });

    it('errors after the second turn also ends without it, having nudged only once', async () => {
      const hc = fakeHc((run) => {
        run.status('working');
        run.status('done');
        hc.onSend = () => {
          run.status('working');
          run.status('done');
        };
      });
      const runner = createHcRunner({
        exec: hc.exec,
        spawn: hc.spawn,
        userHome: '/home/user',
        runsDir: mkdtempSync(join(tmpdir(), 'rb-hc-')),
        trustRetryMs: 1,
      });
      const events = await collect(runner.start(securitySpec, input).events);
      expect(hc.calls.filter((c) => c[1] === 'send')).toHaveLength(1);
      expect(events.at(-1)).toEqual({
        type: 'status',
        status: 'error',
        error: 'claude finished without writing findings.json, even after a reminder',
      });
    });
  });

  describe('a findings.json that is not valid JSON or does not match the schema', () => {
    const cases: [string, unknown, RegExp][] = [
      ['invalid JSON', '{nope', /^findings\.json is not valid JSON \(.*JSON.*\)\. Fix it/],
      [
        'a schema mismatch',
        { summary: 1 },
        /^findings\.json does not match the schema: \/ must have required property 'findings'; .*\/summary must be string\. Fix it/,
      ],
    ];

    it.each(cases)(
      '%s gets one reminder naming the problem, and the run succeeds if the next turn fixes it',
      async (_, bad, reminder) => {
        const hc = fakeHc((run) => {
          run.status('working');
          run.writeFindings(bad);
          run.status('done');
          hc.onSend = () => {
            run.status('working');
            run.writeFindings(good);
            run.status('done');
          };
        });
        const runner = createHcRunner({
          exec: hc.exec,
          spawn: hc.spawn,
          userHome: '/home/user',
          runsDir: mkdtempSync(join(tmpdir(), 'rb-hc-')),
          trustRetryMs: 1,
        });
        const events = await collect(runner.start(securitySpec, input).events);
        const sends = hc.calls.filter((c) => c[1] === 'send');
        expect(sends).toHaveLength(1);
        expect(sends[0]?.[3]).toMatch(reminder);
        expect(events.find((e) => e.type === 'result')).toMatchObject({ output: good });
        expect(events.at(-1)).toEqual({ type: 'status', status: 'done' });
      },
    );

    it.each(cases)(
      '%s errors with the specific problem if it is still wrong after the reminder',
      async (_, bad) => {
        const hc = fakeHc((run) => {
          run.status('working');
          run.writeFindings(bad);
          run.status('done');
          hc.onSend = () => {
            run.status('working');
            run.status('done');
          };
        });
        const runner = createHcRunner({
          exec: hc.exec,
          spawn: hc.spawn,
          userHome: '/home/user',
          runsDir: mkdtempSync(join(tmpdir(), 'rb-hc-')),
          trustRetryMs: 1,
        });
        const events = await collect(runner.start(securitySpec, input).events);
        expect(hc.calls.filter((c) => c[1] === 'send')).toHaveLength(1);
        const sent = hc.calls.find((c) => c[1] === 'send')?.[3];
        if (sent === undefined) throw new Error('nothing was sent to the terminal');
        const problem = sent.slice(0, sent.indexOf('. Fix it'));
        expect(events.at(-1)).toEqual({
          type: 'status',
          status: 'error',
          error: `${problem}, even after a reminder`,
        });
      },
    );

    it('shares the one reminder with a missing findings.json', async () => {
      const hc = fakeHc((run) => {
        run.status('working');
        run.status('done');
        hc.onSend = () => {
          run.status('working');
          run.writeFindings('{nope');
          run.status('done');
        };
      });
      const runner = createHcRunner({
        exec: hc.exec,
        spawn: hc.spawn,
        userHome: '/home/user',
        runsDir: mkdtempSync(join(tmpdir(), 'rb-hc-')),
        trustRetryMs: 1,
      });
      const events = await collect(runner.start(securitySpec, input).events);
      expect(hc.calls.filter((c) => c[1] === 'send')).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        type: 'status',
        status: 'error',
        error: expect.stringMatching(
          /^findings\.json is not valid JSON \(.+\), even after a reminder$/,
        ) as unknown,
      });
    });
  });

  it.each([
    [
      'the program exiting',
      (run: HcRun) => {
        run.status('working');
        run.finished(1);
      },
      'The terminal exited (code 1) without a result',
    ],
  ])('errors on %s, and still ends the terminal', async (_, script, message) => {
    const { hc, runner, spec } = setup(script);
    const events = await collect(runner.start(spec, input).events);
    expect(events.at(-1)).toMatchObject({
      type: 'status',
      status: 'error',
      error: expect.stringContaining(message) as unknown,
    });
    expect(events.some((e) => e.type === 'result')).toBe(false);
    await vi.waitFor(() =>
      expect(hc.calls).toContainEqual(['hc', 'kill', 'review-7-security', '--json']),
    );
  });

  it('kills the terminal and removes the run dir on timeout', async () => {
    let dir = '';
    const { hc, runner, spec } = setup(
      (run) => {
        dir = dirname(run.findingsPath);
        run.status('working');
      },
      { timeoutMs: 30 },
    );
    const events = await collect(runner.start(spec, input).events);
    expect(events.at(-1)).toEqual({
      type: 'status',
      status: 'error',
      error: 'Timed out after 0 min',
    });
    // Cleanup goes on after the last event, so wait for it rather than for a fixed time.
    await vi.waitFor(() => {
      expect(hc.calls).toContainEqual(['hc', 'kill', 'review-7-security', '--json']);
      expect(hc.terminals.has('review-7-security')).toBe(false);
      expect(existsSync(dir)).toBe(false);
    });
  });

  it('close cancels what is still running and waits until its terminal, trust and run dir are gone', async () => {
    const { home, config, acceptTrust } = tempHome();
    const { hc, runner, runsDir, spec } = setup(
      (run) => {
        acceptTrust();
        run.status('working');
      },
      { userHome: home },
    );
    const handle = runner.start(spec, input);
    for await (const e of handle.events) if (e.type === 'status' && e.status === 'working') break;
    await runner.close();
    expect(hc.calls).toContainEqual(['hc', 'rm', 'review-7-security', '--json']);
    expect(config()).toEqual({ numStartups: 3, projects: {} });
    expect(readdirSync(runsDir)).toEqual([]);
  });

  it('settled waits until the runs that ended are cleaned up, and leaves running ones alone', async () => {
    let second: HcRun | undefined;
    const { hc, runner, runsDir, spec } = setup((run) => {
      if (run.name.endsWith('security')) {
        ok(run);
        return;
      }
      second = run;
      run.status('working');
    });
    const other = runner.start(spec, { ...input, name: 'review-7-domain' });
    await vi.waitFor(() => expect(second).toBeDefined());
    await collect(runner.start(spec, input).events);
    await runner.settled();
    expect(hc.calls).toContainEqual(['hc', 'rm', 'review-7-security', '--json']);
    expect(readdirSync(runsDir)).toHaveLength(1); // the running one's
    expect(hc.calls.some((c) => c[2] === 'review-7-domain' && c[1] === 'kill')).toBe(false);
    runner.cancel(other);
    await runner.close();
  });

  it('kills the terminal on cancel', async () => {
    const { hc, runner, spec } = setup((run) => run.status('working'));
    const handle = runner.start(spec, input);
    const seen: AgentEvent[] = [];
    for await (const e of handle.events) {
      seen.push(e);
      if (e.type === 'status' && e.status === 'working') runner.cancel(handle);
    }
    expect(seen.at(-1)).toEqual({ type: 'status', status: 'error', error: 'Cancelled' });
    await vi.waitFor(() => {
      expect(hc.calls).toContainEqual(['hc', 'kill', 'review-7-security', '--json']);
      expect(hc.openStreams()).toBe(0);
    });
  });

  it("replaces a terminal of the same name left from this worktree, but not someone else's", async () => {
    const stale = {
      name: 'review-7-security',
      cwd: '/work/pr-1',
      labels: { 'review-boss': '1' },
      state: 'live' as const,
    };
    const mine = setup(ok, { existing: [stale] });
    const events = await collect(mine.runner.start(mine.spec, input).events);
    expect(events.at(-1)).toEqual({ type: 'status', status: 'done' });

    const other = setup(ok, { existing: [{ ...stale, cwd: '/elsewhere' }] });
    const failed = await collect(other.runner.start(other.spec, input).events);
    expect(failed.at(-1)).toMatchObject({
      status: 'error',
      error: expect.stringContaining('terminal review-7-security is already in use') as unknown,
    });
    expect(other.hc.calls.some((c) => c[1] === 'kill' || c[1] === 'run')).toBe(false);
  });

  describe('folder trust', () => {
    const trusting = (acceptTrust: () => void) => (run: HcRun) => {
      run.status('blocked', { kind: 'permission', msg: 'trust this folder' });
      acceptTrust();
      ok(run);
    };

    it('removes the trust entry the run created once the run ends, leaving every other key alone', async () => {
      const { home, config, acceptTrust } = tempHome({
        '/other': { hasTrustDialogAccepted: true },
      });
      const { runner, spec } = setup(trusting(acceptTrust), { userHome: home });
      const events = await collect(runner.start(spec, input).events);
      expect(events.at(-1)).toEqual({ type: 'status', status: 'done' });
      await vi.waitFor(() =>
        expect(config()).toEqual({
          numStartups: 3,
          projects: { '/other': { hasTrustDialogAccepted: true } },
        }),
      );
    });

    it('takes back only the trust flag from an entry that was there, untrusted, before the run', async () => {
      const { home, project, acceptTrust } = tempHome({ '/repo': { allowedTools: [] } });
      const { runner, spec } = setup(trusting(acceptTrust), { userHome: home });
      await collect(runner.start(spec, input).events);
      await vi.waitFor(() =>
        expect(project('/repo')).toEqual({ allowedTools: [], lastCost: 0.01 }),
      );
    });

    it('leaves a repo the user had already trusted as it is', async () => {
      const { home, project } = tempHome({ '/repo': { hasTrustDialogAccepted: true } });
      const { runner, spec } = setup(ok, { userHome: home });
      await collect(runner.start(spec, input).events);
      await runner.settled();
      expect(project('/repo')).toEqual({ hasTrustDialogAccepted: true });
    });

    it('keeps the trust while another run in the same repo is still going', async () => {
      const { home, project, acceptTrust } = tempHome();
      let second: HcRun | undefined;
      const { runner, spec } = setup(
        (run) => {
          if (run.name.endsWith('security')) {
            trusting(acceptTrust)(run);
            return;
          }
          second = run;
          run.status('working');
        },
        { userHome: home },
      );
      const other = runner.start(spec, { ...input, name: 'review-7-domain' });
      // The other run holds its trust claim once it is running: only then start the first.
      await vi.waitFor(() => expect(second).toBeDefined());
      await collect(runner.start(spec, input).events);
      await runner.settled();
      expect(project('/repo')).toMatchObject({ hasTrustDialogAccepted: true });
      if (!second) throw new Error('the second run did not start');
      ok(second);
      await collect(other.events);
      await vi.waitFor(() => expect(project('/repo')).toBeUndefined());
    });
  });

  describe('recovery after the server died mid-run', () => {
    it('gives back the trust, deletes the session log and run dir, and ends only its own terminal', async () => {
      const { home, config, project, acceptTrust } = tempHome({
        '/other': { hasTrustDialogAccepted: true },
      });
      const runsDir = mkdtempSync(join(tmpdir(), 'rb-hc-'));
      let logPath = '';
      let runDir = '';
      let started!: () => void;
      const working = new Promise<void>((r) => (started = r));
      const before = fakeHc((run) => {
        run.status('blocked', { kind: 'permission', msg: 'trust this folder' });
        acceptTrust();
        run.status('working');
        const dir = join(home, '.claude', 'projects', '-work-pr-1');
        mkdirSync(dir, { recursive: true });
        logPath = join(dir, `${run.sessionId}.jsonl`);
        writeFileSync(logPath, '');
        runDir = dirname(run.findingsPath);
        started();
      });
      // The run gets as far as working, then the server "dies": nothing of this runner runs again.
      const dead = createHcRunner({
        exec: before.exec,
        spawn: before.spawn,
        userHome: home,
        runsDir,
        trustRetryMs: 1,
      });
      const handle = dead.start(securitySpec, input);
      await working;
      await dead.settled();
      expect(project('/repo')).toMatchObject({ hasTrustDialogAccepted: true });

      const ours = before.terminals.get('review-7-security');
      if (!ours) throw new Error('the run has no terminal');
      const hc = fakeHc(() => {}, [
        { ...ours },
        { name: 'review-8-security', cwd: '/work/pr-8', labels: {}, state: 'live' }, // not labelled by review-boss
        {
          name: 'review-9-domain',
          cwd: '/work/pr-9',
          labels: { 'review-boss': '1', 'review-boss-run': 'f00' },
          state: 'live',
        }, // not from this runs dir
      ]);
      // A claude that is killed writes its (stale, trusted) copy of ~/.claude.json on the way out.
      hc.onKill = (name) => name === 'review-7-security' && acceptTrust();
      await recoverHcRuns({ exec: hc.exec, spawn: hc.spawn, userHome: home, runsDir });

      expect(config()).toEqual({
        numStartups: 3,
        projects: { '/other': { hasTrustDialogAccepted: true } },
      });
      expect(existsSync(logPath)).toBe(false);
      expect(existsSync(runDir)).toBe(false);
      expect(hc.terminals.has('review-7-security')).toBe(false);
      expect(hc.calls.filter((c) => c[1] === 'kill' || c[1] === 'rm').map((c) => c[2])).toEqual([
        'review-7-security',
        'review-7-security',
      ]);
      expect([...hc.terminals.keys()]).toEqual(['review-8-security', 'review-9-domain']);
      dead.cancel(handle);
    });

    it("leaves a terminal alone when it is no longer the run's (same name, other run label)", async () => {
      const runsDir = mkdtempSync(join(tmpdir(), 'rb-hc-'));
      mkdirSync(join(runsDir, 'abc'));
      writeFileSync(
        join(runsDir, 'abc', 'run.json'),
        JSON.stringify({ name: 'review-7-security', sessionId: 'x' }),
      );
      const hc = fakeHc(() => {}, [
        {
          name: 'review-7-security',
          cwd: '/w',
          labels: { 'review-boss': '1', 'review-boss-run': 'other' },
          state: 'live',
        },
      ]);
      await recoverHcRuns({
        exec: hc.exec,
        spawn: hc.spawn,
        userHome: mkdtempSync(join(tmpdir(), 'rb-home-')),
        runsDir,
      });
      expect(hc.terminals.has('review-7-security')).toBe(true);
      expect(hc.calls.some((c) => c[1] === 'kill' || c[1] === 'rm')).toBe(false);
      expect(existsSync(join(runsDir, 'abc'))).toBe(false);
    });
  });

  describe('CLAUDE_CONFIG_DIR', () => {
    it("uses its .claude.json and projects dir, and gives the terminal's claude the same one", async () => {
      const {
        home: configDir,
        config,
        acceptTrust,
      } = tempHome({ '/other': { hasTrustDialogAccepted: true } });
      const userHome = mkdtempSync(join(tmpdir(), 'rb-home-'));
      const hc = fakeHc((run) => {
        run.status('blocked', { kind: 'permission', msg: 'trust this folder' });
        acceptTrust();
        run.status('working');
        const dir = join(configDir, 'projects', '-work-pr-1');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, `${run.sessionId}.jsonl`),
          JSON.stringify({ type: 'api-request', params: { model: 'claude-haiku-5-5' } }) + '\n',
        );
        run.writeFindings(good);
        run.status('done');
      });
      const runner = createHcRunner({
        exec: hc.exec,
        spawn: hc.spawn,
        userHome,
        env: { CLAUDE_CONFIG_DIR: configDir },
        runsDir: mkdtempSync(join(tmpdir(), 'rb-hc-')),
        trustRetryMs: 1,
      });
      const events = await collect(runner.start(securitySpec, input).events);
      expect(events.find((e) => e.type === 'result')).toMatchObject({ model: 'claude-haiku-5-5' });
      await vi.waitFor(() => {
        expect(config()).toEqual({
          numStartups: 3,
          projects: { '/other': { hasTrustDialogAccepted: true } },
        });
        expect(existsSync(join(configDir, 'projects', '-work-pr-1'))).toBe(true);
        expect(readdirSync(join(configDir, 'projects', '-work-pr-1'))).toEqual([]);
      });
      const run = hcRunCall(hc);
      const argv = run.slice(run.indexOf('--') + 1);
      expect(argv.slice(0, argv.indexOf('claude'))).toContain(`CLAUDE_CONFIG_DIR=${configDir}`);
      // Its CLAUDE.md files are the user's own instructions too: excluded like ~/.claude's.
      const settings = parseJsonObject(argv[argv.indexOf('--settings') + 1] ?? '');
      expect(settings?.['claudeMdExcludes']).toEqual([`${userHome}/.claude/**`, `${configDir}/**`]);
    });

    it("unsets it in the terminal when review-boss doesn't have it (the hc core's own may differ)", async () => {
      const { hc, runner, spec } = setup(ok);
      await collect(runner.start(spec, input).events);
      const run = hcRunCall(hc);
      const argv = run.slice(run.indexOf('--') + 1);
      expect(argv.slice(0, argv.indexOf('claude')).join(' ')).toContain('-u CLAUDE_CONFIG_DIR');
    });
  });

  describe("claude's session log", () => {
    const log = (home: string, run: HcRun, lines: object[]) => {
      const dir = join(home, '.claude', 'projects', '-work-pr-1');
      mkdirSync(dir, { recursive: true });
      appendFileSync(
        join(dir, `${run.sessionId}.jsonl`),
        lines.map((l) => JSON.stringify(l) + '\n').join(''),
      );
      return join(dir, `${run.sessionId}.jsonl`);
    };
    const usage = {
      input_tokens: 2,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 10,
      output_tokens: 40,
    };
    const shape = (tools: string[]) => ({
      type: 'api-request-shape',
      shape: { system: [], tools: tools.map((name) => ({ name })) },
    });
    const goodStart = [
      { type: 'permission-mode', permissionMode: 'dontAsk' },
      shape([
        'Bash',
        'Glob',
        'Grep',
        'Read',
        'DeferredToolPlaceholder',
        'Write',
        'advisor',
        'EndConversation',
      ]),
      { type: 'api-request', params: { model: 'claude-haiku-5-5' } },
    ];

    it('gives the transcript, token usage and resolved model, then deletes the log', async () => {
      const { home } = tempHome();
      let path = '';
      const { runner, spec } = setup(
        (run) => {
          run.status('working');
          path = log(home, run, [
            ...goodStart,
            {
              type: 'assistant',
              message: {
                id: 'm1',
                content: [{ type: 'text', text: 'Looking at the diff.' }],
                usage,
              },
            },
            {
              type: 'assistant',
              message: {
                id: 'm1',
                content: [
                  { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git log -1' } },
                ],
                usage,
              },
            },
            {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 't1',
                    content: 'abc123 init',
                    is_error: false,
                  },
                ],
              },
            },
            {
              type: 'assistant',
              message: {
                id: 'm2',
                content: [{ type: 'text', text: 'Done.' }],
                usage: { ...usage, output_tokens: 8 },
              },
            },
          ]);
          run.writeFindings(good);
          run.status('done');
        },
        { userHome: home },
      );
      const events = await collect(runner.start(spec, input).events);

      expect(events.filter((e) => e.type === 'transcript').map((e) => e.entry)).toEqual([
        { kind: 'text', text: 'Looking at the diff.' },
        { kind: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git log -1' } },
        { kind: 'tool_result', toolUseId: 't1', isError: false, content: 'abc123 init' },
        { kind: 'text', text: 'Done.' },
      ]);
      // Usage repeats per content block of one message: counted once per message id.
      expect(events.find((e) => e.type === 'result')).toMatchObject({
        usage: { inputTokens: 224, outputTokens: 48, costUsd: null },
        model: 'claude-haiku-5-5',
      });
      await vi.waitFor(() => expect(existsSync(path)).toBe(false));
    });

    it.each([
      ['an unexpected tool', [shape(['Bash', 'Read', 'Edit'])], 'unexpected tools: Edit'],
      [
        'a tool list that is not a list',
        [{ type: 'api-request-shape', shape: { system: [], tools: 'Bash' } }],
        'the tool list is not a list',
      ],
      [
        'another permission mode',
        [{ type: 'permission-mode', permissionMode: 'default' }],
        'permission mode is default',
      ],
    ])('refuses to go on with %s, and ends the terminal', async (_, lines, message) => {
      const { home } = tempHome();
      const { hc, runner, spec } = setup(
        (run) => {
          run.status('working');
          log(home, run, lines);
        },
        { userHome: home },
      );
      const events = await collect(runner.start(spec, input).events);
      expect(events.at(-1)).toMatchObject({
        status: 'error',
        error: expect.stringContaining(`Refusing to run: ${message}`) as unknown,
      });
      await vi.waitFor(() =>
        expect(hc.calls).toContainEqual(['hc', 'kill', 'review-7-security', '--json']),
      );
    });
  });
});
