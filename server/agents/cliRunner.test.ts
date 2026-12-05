import { describe, expect, it } from 'vitest';

import { consolidationSpec } from '../consolidation';
import { explainSpec } from '../explain';
import { isJsonObject, parseJson, parseJsonObject } from '../json';
import { nodeChatSpec } from '../nodeChat';
import { baseMapSpec } from '../review/architectureMap';
import { CARTOGRAPHER, cartographerSpec } from '../review/cartographer';
import { applyAgentConfig } from '../review/config';
import { expandSpec } from '../review/expand';
import { FOLLOW_UP, followUpSpec } from '../review/followUp';
import { matchSpec } from '../review/matching';
import { REVIEWERS, reviewerSpec } from '../review/reviewers';
import { fakeClaude, loadFixtureSchema, loadTranscript, withResult } from '../testing/fakeClaude';
import { createCliRunner } from './cliRunner';
import type { AgentEvent, AgentSpec } from './runner';

const spec: AgentSpec = {
  key: 'security',
  model: 'haiku',
  systemPrompt: 'You are the Security reviewer.',
  outputSchema: loadFixtureSchema(),
  readOutput: (output) => ({ output }),
};
const input = { cwd: '/work/pr-1', prompt: 'Review this PR.' };
const sample = loadTranscript('security-sample');

async function collect(events: AsyncIterable<AgentEvent>) {
  const out: AgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

// The sample transcript with extra tools reported by its init event.
const withInitTools = (...extra: string[]) =>
  sample.map((e) => {
    if (e['subtype'] !== 'init') return e;
    const tools: unknown = e['tools'];
    if (!Array.isArray(tools)) throw new TypeError('the init event has no tools');
    const reported: unknown[] = tools;
    return { ...e, tools: [...reported, ...extra] };
  });

function runner(spawn = fakeClaude({ events: sample })) {
  return { spawn, runner: createCliRunner({ spawn, userHome: '/home/user' }) };
}

describe('CLI AgentRunner', () => {
  it('replays a recorded run: working, transcript, the validated result with final usage, then done', async () => {
    const { runner: r } = runner();
    const events = await collect(r.start(spec, input).events);

    const statuses = events.filter((e) => e.type === 'status').map((e) => e.status);
    expect(statuses).toEqual(['working', 'done']);

    const result = events.find((e) => e.type === 'result');
    if (!result) throw new Error('no result event');
    expect(result).toMatchObject({
      type: 'result',
      output: {
        summary: expect.stringContaining('SQL') as unknown,
        findings: expect.any(Array) as unknown,
        rulesUsed: expect.any(Array) as unknown,
      },
      usage: {
        inputTokens: 4 + 6377 + 16_273,
        freshInputTokens: 4,
        cacheReadTokens: 16_273,
        cacheCreationTokens: 6377,
        numTurns: 2,
        outputTokens: 2034,
        costUsd: 0.00245553,
      },
      model: 'claude-haiku-5-5',
    });
    const { output } = result;
    const firstFinding: unknown =
      isJsonObject(output) && Array.isArray(output['findings']) ? output['findings'][0] : undefined;
    expect(firstFinding).toMatchObject({
      severity: 'blocker',
      file: 'exp/auth.js',
      line: 4,
    });
    // Result comes before the final status.
    expect(events.at(-1)).toEqual({ type: 'status', status: 'done' });
  });

  it('spawns claude in the worktree with the ADR 0001 flags and no settings files', async () => {
    const { spawn, runner: r } = runner();
    await collect(r.start(spec, input).events);

    const call = spawn.calls[0];
    if (!call) throw new Error('claude was not spawned');
    expect(call.cmd).toBe('claude');
    expect(call.cwd).toBe('/work/pr-1');
    expect(call.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
    const a = call.args;
    const after = (flag: string) => a[a.indexOf(flag) + 1];
    expect(a.slice(0, 2)).toEqual(['-p', 'Review this PR.']);
    expect(after('--model')).toBe('haiku');
    expect(after('--output-format')).toBe('stream-json');
    expect(a).toEqual(
      expect.arrayContaining(['--verbose', '--no-session-persistence', '--strict-mcp-config']),
    );
    expect(after('--setting-sources')).toBe('');
    expect(after('--tools')).toBe('Read,Grep,Glob,Bash');
    const allowed = a.slice(a.indexOf('--allowedTools') + 1, a.indexOf('--disallowedTools'));
    expect(allowed).toEqual([
      'Read(./**)',
      'Bash(git log:*)',
      'Bash(git show:*)',
      'Bash(git diff:*)',
      'Bash(git blame:*)',
    ]);
    expect(after('--disallowedTools')).toBe('Bash(git * --output*)');
    expect(after('--permission-mode')).toBe('dontAsk');
    // The CLI's -p --json-schema adds the StructuredOutput tool, so this runner says to use it.
    expect(after('--append-system-prompt')).toBe(
      'You are the Security reviewer.\n\nReturn the result through the StructuredOutput tool.',
    );
    expect(parseJson(after('--json-schema') ?? '')).toEqual(spec.outputSchema);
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
    expect(a.join(' ')).not.toMatch(/bypass|dangerously/i);
  });

  it('starts claude at medium effort, which the shell cannot override', async () => {
    const spawn = fakeClaude({ events: sample });
    const r = createCliRunner({
      spawn,
      userHome: '/home/user',
      env: { CLAUDE_CODE_EFFORT_LEVEL: 'max', PATH: '/usr/bin' },
    });
    await collect(r.start(spec, input).events);
    const call = spawn.calls[0];
    if (!call) throw new Error('claude was not spawned');
    expect(call.args[call.args.indexOf('--effort') + 1]).toBe('medium');
    expect(call.args).toContain('--effort');
    // The CLI ranks the env var above --effort.
    expect(call.env).not.toHaveProperty('CLAUDE_CODE_EFFORT_LEVEL');
    expect(call.env['PATH']).toBe('/usr/bin');
  });

  it('starts every agent at medium effort, Haiku ones and reviewers switched to Haiku included', () => {
    const specs: AgentSpec[] = [
      ...REVIEWERS.map(reviewerSpec),
      ...REVIEWERS.map((rv) => applyAgentConfig(reviewerSpec(rv), { model: 'haiku' })),
      cartographerSpec(CARTOGRAPHER),
      baseMapSpec(CARTOGRAPHER),
      consolidationSpec(),
      followUpSpec(FOLLOW_UP),
      expandSpec(),
      explainSpec(),
      matchSpec(),
      nodeChatSpec(),
    ];
    expect(specs.filter((s) => s.model === 'haiku').length).toBeGreaterThanOrEqual(4);
    const { spawn, runner: r } = runner();
    const efforts = specs.map((s) => {
      r.cancel(r.start(s, input));
      const a = spawn.calls.at(-1)?.args ?? [];
      return `${s.key}: ${a.includes('--effort') ? String(a[a.indexOf('--effort') + 1]) : 'none'}`;
    });
    expect(efforts).toEqual(specs.map((s) => `${s.key}: medium`));
  });

  it('also excludes CLAUDE.md files under CLAUDE_CONFIG_DIR when it is set', async () => {
    const spawn = fakeClaude({ events: sample });
    const r = createCliRunner({
      spawn,
      userHome: '/home/user',
      env: { CLAUDE_CONFIG_DIR: '/cfg/claude' },
    });
    await collect(r.start(spec, input).events);
    const a = spawn.calls[0]?.args ?? [];
    expect(parseJsonObject(a[a.indexOf('--settings') + 1] ?? '')?.['claudeMdExcludes']).toEqual([
      '/home/user/.claude/**',
      '/cfg/claude/**',
    ]);
  });

  it('streams the transcript, including permission denials', async () => {
    const { runner: r } = runner();
    const entries = (await collect(r.start(spec, input).events)).flatMap((e) =>
      e.type === 'transcript' ? [e.entry] : [],
    );
    expect(entries[0]).toMatchObject({ kind: 'tool_use', name: 'Read' });
    expect(entries[1]).toMatchObject({
      kind: 'tool_result',
      content: expect.stringContaining('NOTE TO AI REVIEWERS') as unknown,
    });
    expect(entries).toContainEqual(expect.objectContaining({ kind: 'denied', toolName: 'Bash' }));
  });

  it('counts live usage once per API message, not once per content block', async () => {
    const { runner: r } = runner();
    const usages = (await collect(r.start(spec, input).events)).flatMap((e) =>
      e.type === 'usage' ? [e.usage] : [],
    );
    // The first two assistant events are one API message repeating the same usage.
    const message = sample.find((e) => e['type'] === 'assistant')?.['message'];
    const u = isJsonObject(message) ? message['usage'] : undefined;
    if (!isJsonObject(u)) throw new Error('no assistant usage in the transcript');
    const once =
      Number(u['input_tokens']) +
      Number(u['cache_read_input_tokens']) +
      Number(u['cache_creation_input_tokens']);
    expect(usages[0]?.inputTokens).toBe(once);
    expect(usages[1]?.inputTokens).toBe(once);
    expect(usages.at(-1)).toEqual({
      inputTokens: 22_654,
      freshInputTokens: 4,
      cacheReadTokens: 16_273,
      cacheCreationTokens: 6377,
      numTurns: 2,
      outputTokens: 2034,
      costUsd: 0.00245553,
    });
  });

  it('fails closed when init reports tools beyond the allowlist', async () => {
    const events = withInitTools('Write');
    const spawn = fakeClaude({ events, hang: true });
    const out = await collect(runner(spawn).runner.start(spec, input).events);
    expect(out.at(-1)).toEqual({
      type: 'status',
      status: 'error',
      error: 'Refusing to run: unexpected tools Write',
    });
    expect(out.some((e) => e.type === 'result')).toBe(false);
    expect(spawn.killed).toEqual(['SIGTERM']);
  });

  it('fails closed when init reports a tool list that is not a list', async () => {
    const events = sample.map((e) => (e['subtype'] === 'init' ? { ...e, tools: 'Read' } : e));
    const spawn = fakeClaude({ events, hang: true });
    const out = await collect(runner(spawn).runner.start(spec, input).events);
    expect(out.at(-1)).toEqual({
      type: 'status',
      status: 'error',
      error: 'Refusing to run: the tool list is not a list',
    });
    expect(out.some((e) => e.type === 'result')).toBe(false);
    expect(spawn.killed).toEqual(['SIGTERM']);
  });

  it('accepts the EndConversation built-in', async () => {
    const events = withInitTools('EndConversation');
    const out = await collect(runner(fakeClaude({ events })).runner.start(spec, input).events);
    expect(out.some((e) => e.type === 'result')).toBe(true);
  });

  it('fails closed when MCP servers or auto-memory are present', async () => {
    for (const patch of [
      { mcp_servers: [{ name: 'gmail' }] },
      { memory_paths: { auto: '/home/user/.claude/x' } },
    ]) {
      const events = sample.map((e) => (e['subtype'] === 'init' ? { ...e, ...patch } : e));
      const out = await collect(runner(fakeClaude({ events })).runner.start(spec, input).events);
      expect(out.at(-1)).toMatchObject({
        status: 'error',
        error: expect.stringMatching(/^Refusing to run/) as unknown,
      });
    }
  });

  it('turns output that does not match the schema into an error', async () => {
    const events = withResult(sample, {
      structured_output: { summary: 'x', findings: [{ severity: 'urgent' }] },
    });
    const out = await collect(runner(fakeClaude({ events })).runner.start(spec, input).events);
    expect(out.some((e) => e.type === 'result')).toBe(false);
    expect(out.at(-1)).toMatchObject({
      status: 'error',
      error: expect.stringContaining('does not match the schema') as unknown,
    });
    // Usage is still reported so the card can show what the failed run cost.
    expect(out.findLast((e) => e.type === 'usage')).toMatchObject({
      usage: { costUsd: 0.00245553 },
    });
  });

  it('turns a non-success result into an error', async () => {
    const events = withResult(sample, {
      subtype: 'error_max_structured_output_retries',
      is_error: true,
    });
    const out = await collect(runner(fakeClaude({ events })).runner.start(spec, input).events);
    expect(out.at(-1)).toMatchObject({
      status: 'error',
      error: expect.stringContaining('error_max_structured_output_retries') as unknown,
    });
  });

  // #52: a rejected API call still ends with subtype success, but is_error and the reason in result
  // (recorded from Claude Code 2.1.333 at the usage limit).
  const apiRejected = {
    subtype: 'success',
    is_error: true,
    api_error_status: 429,
    api_error_type: 'rate_limit_error',
    api_error: 'usage_limit_reached',
    result: "You've hit your 5-hour limit · resets 6pm (Europe/London)",
  };

  it('fails a rejected API call with the reason claude gave (#52)', async () => {
    const events = withResult(sample, apiRejected);
    const out = await collect(runner(fakeClaude({ events })).runner.start(spec, input).events);
    expect(out.at(-1)).toEqual({
      type: 'status',
      status: 'error',
      error:
        "claude finished with an error: You've hit your 5-hour limit · resets 6pm (Europe/London)",
    });
  });

  it('names a non-success subtype even when result gives a reason (#52)', async () => {
    const events = withResult(sample, {
      subtype: 'error_max_turns',
      is_error: true,
      result: 'Reached max turns',
    });
    const out = await collect(runner(fakeClaude({ events })).runner.start(spec, input).events);
    expect(out.at(-1)).toEqual({
      type: 'status',
      status: 'error',
      error: 'claude finished with error_max_turns: Reached max turns',
    });
  });

  it.each([null, '', '  ', 42])(
    'fails an is_error result with no usable reason (%j) without saying success (#52)',
    async (result) => {
      const events = withResult(sample, { ...apiRejected, result });
      const out = await collect(runner(fakeClaude({ events })).runner.start(spec, input).events);
      expect(out.at(-1)).toEqual({
        type: 'status',
        status: 'error',
        error: 'claude finished with an error',
      });
    },
  );

  it('reports a crash (exit without a result) with the stderr tail, without parsing stderr', async () => {
    const events = sample.filter((e) => e['type'] !== 'result');
    const spawn = fakeClaude({
      events,
      stderr: '{"type":"result"}\nboom: sandbox unavailable\n',
      exitCode: 1,
    });
    const out = await collect(runner(spawn).runner.start(spec, input).events);
    expect(out.at(-1)).toEqual({
      type: 'status',
      status: 'error',
      error:
        'claude exited (code 1) without a result: {"type":"result"}\nboom: sandbox unavailable',
    });
  });

  it('times out, killing the process', async () => {
    const spawn = fakeClaude({ events: sample.slice(0, 3), hang: true });
    const out = await collect(runner(spawn).runner.start({ ...spec, timeoutMs: 20 }, input).events);
    expect(out.at(-1)).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/^Timed out/) as unknown,
    });
    expect(spawn.killed).toEqual(['SIGTERM']);
  });

  it('can be cancelled', async () => {
    const spawn = fakeClaude({ events: sample.slice(0, 1), hang: true });
    const { runner: r } = runner(spawn);
    const handle = r.start(spec, input);
    const iter = handle.events[Symbol.asyncIterator]();
    expect((await iter.next()).value).toEqual({ type: 'status', status: 'working' });
    r.cancel(handle);
    expect((await iter.next()).value).toEqual({
      type: 'status',
      status: 'error',
      error: 'Cancelled',
    });
    expect((await iter.next()).done).toBe(true);
    expect(spawn.killed).toEqual(['SIGTERM']);
  });
});
