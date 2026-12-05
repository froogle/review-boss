import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

import { errorCode, errorMessage } from '../../shared/errors';
import type { Exec } from '../exec';
import { isJsonObject, type JsonObject, parseJson, parseJsonObject } from '../json';
import type { TrustLedger, TrustRecord } from './claudeTrust';
import {
  claudeArgs,
  claudeEnv,
  type ClaudePaths,
  type RunFiles,
  runFiles,
  taskFiles,
} from './hcClaude';
import { clearStale, ignoreFailure, runArgs, statusOf, terminalName } from './hcTerminal';
import { DEFAULT_TOOLS, reviewerSettings } from './reviewerPolicy';
import type { Run } from './runLifecycle';
import type { AgentInput, AgentSpec } from './runner';
import { SessionLog } from './sessionLog';
import type { AgentProcess, SpawnAgent } from './spawn';

// One hc run (ADR 0002): its run dir, the `hc events` subscription it is driven by, its
// terminal, folder trust and session log, and everything given back when it ends.

export interface HcRunnerOptions {
  exec: Exec; // hc run/get/keys/kill/rm
  spawn: SpawnAgent; // the long-lived `hc events`
  userHome: string;
  runsDir: string; // per-run dirs (task.md, findings.json), e.g. <REVIEW_BOSS_HOME>/runs
  env?: Record<string, string | undefined>;
  trustRetryMs?: number; // between presses on the trust prompt (default 1s)
}

// What every run of one hc runner shares. `track` receives a run's cleanup and launch, so close
// can wait for them.
export interface HcRunnerContext {
  opts: HcRunnerOptions;
  paths: ClaudePaths;
  trust: TrustLedger;
  track: (p: Promise<void>) => void;
}

// What a run leaves in its run dir (run.json) for recoverHcRuns, should the server die mid-run.
export interface RunRecord {
  name: string;
  sessionId: string;
  trust?: TrustRecord;
}

const NUDGE = 'Write your result to findings.json now, as described in task.md';

export class HcTerminalRun {
  private readonly id = randomBytes(6).toString('hex');
  private readonly sessionId = randomUUID();
  private readonly name: string;
  private readonly files: RunFiles;
  private readonly log: SessionLog;
  private events: AgentProcess | undefined;
  private logTimer: NodeJS.Timeout | undefined;
  private launched = false;
  private working = false;
  private trusted = false;
  private nudged = false;
  private releaseTrust: (() => Promise<void>) | undefined;
  // Events are handled one at a time, in order: a done's findings.json is read before the next.
  private handled: Promise<void> = Promise.resolve();

  constructor(
    private readonly ctx: HcRunnerContext,
    private readonly spec: AgentSpec,
    private readonly input: AgentInput,
    private readonly run: Run,
  ) {
    this.name = terminalName(input.name ?? `review-${spec.key}-${this.id}`);
    this.files = runFiles(ctx.opts.runsDir, this.id);
    const tools = [...(spec.tools ?? DEFAULT_TOOLS), 'Write'];
    this.log = new SessionLog(ctx.paths.projectsDir, this.sessionId, tools);
  }

  private hc(...args: string[]) {
    return this.ctx.opts.exec('hc', [...args, '--json']);
  }

  // run.finished re-read after an await: the run can end (cancel, timeout) while we wait.
  private stopped(): boolean {
    return this.run.finished;
  }

  // Subscribes to the run's `hc events`; the first line starts the terminal (launch).
  private follow() {
    const { opts } = this.ctx;
    const { run } = this;
    const events = opts.spawn('hc', ['events', '--json', '--label', `review-boss-run=${this.id}`], {
      cwd: this.files.dir,
      env: { ...opts.env },
    });
    this.events = events;
    this.logTimer = setInterval(() => {
      if (!run.finished) void this.pollLog();
    }, 250);
    run.onEnd(() => this.ctx.track(this.cleanup()));

    let subscribed = false;
    const lines = createInterface({ input: events.stdout });
    lines.on('line', (line) => {
      if (run.finished || !line.trim()) return;
      let msg: unknown;
      try {
        msg = parseJson(line);
      } catch {
        return;
      }
      // The first line is the snapshot: the subscription is live, so nothing can be missed now.
      if (!subscribed) {
        subscribed = true;
        this.ctx.track(this.launch());
      }
      if (isJsonObject(msg) && msg['method'] === 'event') {
        const params = isJsonObject(msg['params']) ? msg['params'] : {};
        this.handled = this.handled
          .then(() => this.handleEvent(params))
          .catch((e: unknown) => run.fail(errorMessage(e)));
      }
    });
    events.once('error', (err) => run.fail(`Could not run hc: ${err.message}`));
    // After the events already read: a done's findings.json is still being read when hc exits.
    events.once('close', () => {
      void this.handled.then(() => run.fail('hc events stopped before the run finished'));
    });
  }

  private async cleanup() {
    clearInterval(this.logTimer);
    this.events?.kill('SIGTERM');
    if (this.launched) {
      await this.hc('kill', this.name).catch(ignoreFailure);
      await this.hc('rm', this.name).catch(ignoreFailure);
    }
    await this.releaseTrust?.(); // after rm: claude has exited, so it can't write the trust back
    await this.log.remove(); // like --no-session-persistence in the CLI backend
    await rm(this.files.dir, { recursive: true, force: true });
  }

  // The transcript and usage come from claude's session log; a failed startup check ends the run.
  // False when the run must not go on (or has ended). Never rejects.
  private async pollLog(): Promise<boolean> {
    const { run } = this;
    let polled;
    try {
      polled = await this.log.poll();
    } catch (e) {
      run.fail(`Could not read the session log: ${errorMessage(e)}`);
      return false;
    }
    const { events: found, problem } = polled;
    for (const e of found) run.push(e);
    if (problem !== null) run.fail(`Refusing to run: ${problem}`);
    return problem === null && !run.finished;
  }

  private async launch() {
    const { input } = this;
    try {
      await clearStale(this.ctx.opts.exec, this.name, input.cwd);
      if (this.stopped()) return;
      const acquired = await this.ctx.trust.acquire(input.cwd);
      this.releaseTrust = acquired.release;
      if (this.stopped()) {
        await acquired.release();
        return;
      }
      const record: RunRecord = {
        name: this.name,
        sessionId: this.sessionId,
        trust: acquired.record,
      };
      await writeFile(this.files.record, JSON.stringify(record));
      if (this.stopped()) return; // ended while writing: its cleanup has run, so start no terminal
      await this.startTerminal();
      this.launched = true;
      if (this.stopped()) await this.cleanup(); // cancelled while starting
    } catch (e) {
      this.run.fail(`Could not start the hc terminal: ${errorMessage(e)}`);
    }
  }

  private async startTerminal() {
    const { opts, paths } = this.ctx;
    const settings = reviewerSettings(this.input.cwd, opts.userHome, paths.configDir);
    await opts.exec(
      'hc',
      runArgs(this.name, this.id, this.input, [
        ...claudeEnv(paths.configDir),
        'claude',
        ...claudeArgs(this.spec, this.files, this.sessionId, settings),
      ]),
    );
  }

  // A TUI that is still booting drops keys, so press until the prompt is gone. The menu
  // doesn't wrap, so a repeated `down` stays on "Yes, I trust this folder".
  private async acceptTrust() {
    const { name, run } = this;
    for (let i = 0; i < 10 && !run.finished; i++) {
      await this.hc('keys', name, 'down', 'enter');
      await new Promise((r) => setTimeout(r, this.ctx.opts.trustRetryMs ?? 1000));
      if (this.stopped()) return;
      const s = statusOf(parseJsonObject((await this.hc('get', name)).stdout));
      if (s?.['state'] !== 'blocked' || s['msg'] !== 'trust this folder') return;
    }
    if (!run.finished) run.fail('The folder trust prompt did not go away');
  }

  private async handleEvent(p: JsonObject) {
    if (this.run.finished) return; // ended while an earlier event was handled
    const data = isJsonObject(p['data']) ? p['data'] : undefined;
    if (p['type'] === 'finished') {
      const code = data?.['exit_code'];
      this.run.fail(
        `The terminal exited (code ${typeof code === 'number' ? code : '?'}) without a result`,
      );
      return;
    }
    if (p['type'] === 'status') await this.handleStatus(statusOf(data));
  }

  private async handleStatus(s: JsonObject | undefined) {
    const { run } = this;
    const msg = typeof s?.['msg'] === 'string' ? s['msg'] : undefined;
    switch (s?.['state']) {
      case 'working': {
        this.markWorking();
        break;
      }
      case 'blocked': {
        this.handleBlocked(s, msg);
        break;
      }
      case 'error': {
        run.fail(`claude reported an error${msg === undefined || msg === '' ? '' : ': ' + msg}`);
        break;
      }
      case 'done': {
        await this.readResult();
        break;
      }
      default:
      // idle and other states change nothing
    }
  }

  // The run is working from the first working status on.
  private markWorking() {
    if (this.working) return;
    this.working = true;
    this.run.push({ type: 'status', status: 'working' });
  }

  private handleBlocked(s: JsonObject, msg: string | undefined) {
    const { run } = this;
    if (msg === 'trust this folder' && !this.trusted) {
      // Interactive claude asks to trust each new worktree. Settings sources are empty, so
      // trusting it loads nothing from the PR (ADR 0002).
      this.trusted = true;
      this.acceptTrust().catch((e: unknown) =>
        run.fail(`Could not answer the trust prompt: ${errorMessage(e)}`),
      );
      return;
    }
    const kind = typeof s['kind'] === 'string' ? s['kind'] : undefined;
    run.push({
      type: 'transcript',
      entry: {
        kind: 'text',
        text: `Waiting for input in the terminal: ${msg ?? kind ?? 'blocked'}`,
      },
    });
  }

  // Models sometimes end the turn without a usable findings.json (ADR 0002): remind once,
  // naming the problem, and wait for the next done.
  private remind(problem: string | null) {
    const { run } = this;
    if (this.nudged) {
      run.fail(
        problem === null
          ? 'claude finished without writing findings.json, even after a reminder'
          : `${problem}, even after a reminder`,
      );
      return;
    }
    this.nudged = true;
    const text =
      problem === null
        ? NUDGE
        : `${problem}. Fix it and write findings.json again, as described in task.md`;
    this.hc('send', this.name, text).catch((err: unknown) =>
      run.fail(`Could not remind claude to write findings.json: ${errorMessage(err)}`),
    );
  }

  private async readResult() {
    const { run } = this;
    if (!(await this.pollLog())) return;
    let raw: string;
    try {
      raw = await readFile(this.files.findings, 'utf8');
    } catch (e) {
      if (this.stopped()) return;
      if (errorCode(e) !== 'ENOENT') {
        run.fail(`Could not read findings.json: ${errorMessage(e)}`);
        return;
      }
      this.remind(null);
      return;
    }
    if (this.stopped()) return;
    let output: unknown;
    try {
      output = parseJson(raw);
    } catch (e) {
      this.remind(`findings.json is not valid JSON (${errorMessage(e)})`);
      return;
    }
    const why = run.schemaErrors(output);
    if (why !== null) {
      this.remind(`findings.json does not match the schema: ${why}`);
      return;
    }
    run.succeed(output, this.log.usage(), this.log.model ?? this.spec.model);
  }

  // Makes the run dir, its diff files and task.md, then follows the run's events.
  async start(): Promise<void> {
    const { task, diffs } = taskFiles(this.spec, this.input, this.files);
    await mkdir(this.files.dir, { recursive: true });
    if (diffs.length > 0) await mkdir(this.files.diffDir);
    for (const d of diffs) await writeFile(d.path, d.text);
    await writeFile(this.files.task, task);
    if (this.run.finished) {
      // Cancelled or timed out while the run dir was being made: nothing else was started.
      await rm(this.files.dir, { recursive: true, force: true });
      return;
    }
    this.follow();
  }
}
