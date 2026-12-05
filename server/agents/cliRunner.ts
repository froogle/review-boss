import { createInterface } from 'node:readline';

import { isJsonObject, type JsonObject, parseJson, stringOrEmpty } from '../json';
import { messageEntries, MessageUsage, tokenCounts } from './claudeMessages';
import { allowRules, DEFAULT_TOOLS, reviewerSettings } from './reviewerPolicy';
import { createRunner, type Run } from './runLifecycle';
import {
  type AgentInput,
  type AgentRunner,
  type AgentSpec,
  DEFAULT_EFFORT,
  type Usage,
} from './runner';
import type { SpawnAgent } from './spawn';

// The v1 AgentRunner backend: one `claude -p --output-format stream-json` child per run,
// in the worktree, with the flags settled in docs/adr/0001-claude-cli-reviewer-flags.md.

export interface CliRunnerOptions {
  spawn: SpawnAgent;
  userHome: string; // for claudeMdExcludes
  env?: Record<string, string | undefined>; // base env for the child (default: none extra)
}

export function createCliRunner(opts: CliRunnerOptions): AgentRunner {
  return createRunner((spec, input, run) => launch(opts, spec, input, run));
}

function launch(opts: CliRunnerOptions, spec: AgentSpec, input: AgentInput, run: Run) {
  const { cwd } = input;
  // The CLI ranks CLAUDE_CODE_EFFORT_LEVEL above --effort, so it must not reach claude.
  const { CLAUDE_CODE_EFFORT_LEVEL: _, ...env } = opts.env ?? {};
  const child = opts.spawn('claude', buildArgs(spec, input, opts), {
    cwd,
    env: { ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
  });
  let exited = false;
  run.onEnd((status) => status === 'error' && !exited && child.kill('SIGTERM'));
  const fail = run.fail;

  // stderr is kept for error messages only, never parsed (ADR 0001 §7).
  let stderrTail = '';
  child.stderr.on('data', (d: Buffer) => (stderrTail = (stderrTail + d.toString()).slice(-2000)));

  const liveUsage = new MessageUsage();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (run.finished || !line.trim()) return;
    let event: unknown;
    try {
      event = parseJson(line);
    } catch {
      fail('Unparseable line in claude output');
      return;
    }
    // Valid JSON that is not an object has no type, so it is ignored like unknown event types.
    if (isJsonObject(event)) handleEvent(event, spec, run, liveUsage);
  });

  child.once('error', (err) => {
    exited = true;
    fail(`Could not start claude: ${err.message}`);
  });
  child.once('close', (code, signal) => {
    exited = true;
    lines.close();
    if (run.finished) return;
    const how = signal ?? `code ${String(code)}`;
    const tail = stderrTail.trim().split('\n').slice(-3).join('\n');
    fail(`claude exited (${how}) without a result${tail === '' ? '' : ': ' + tail}`);
  });
}

// One stream-json event. Anything but system, assistant, user and result events
// (thinking_tokens, rate_limit_event, unknown types) is ignored.
function handleEvent(e: JsonObject, spec: AgentSpec, run: Run, liveUsage: MessageUsage) {
  switch (e['type']) {
    case 'system': {
      handleSystemEvent(e, spec, run);
      break;
    }
    case 'assistant':
    case 'user': {
      for (const entry of messageEntries(e)) run.push({ type: 'transcript', entry });
      if (liveUsage.add(e)) run.push({ type: 'usage', usage: liveUsage.total() });
      break;
    }
    case 'result': {
      finishWithResult(e, run, liveUsage);
      break;
    }
    default:
  }
}

// init (checked before the run counts as working) and permission_denied; other subtypes are ignored.
function handleSystemEvent(e: JsonObject, spec: AgentSpec, run: Run) {
  if (e['subtype'] === 'init') {
    const problem = checkInit(e, spec);
    if (problem !== null) {
      run.fail(`Refusing to run: ${problem}`);
      return;
    }
    run.push({ type: 'status', status: 'working' });
  } else if (e['subtype'] === 'permission_denied') {
    run.push({
      type: 'transcript',
      entry: {
        kind: 'denied',
        toolUseId: stringOrEmpty(e['tool_use_id']),
        toolName: stringOrEmpty(e['tool_name']),
        message: stringOrEmpty(e['message']),
      },
    });
  }
}

// The result event: the final usage, then the run succeeds with its output or fails. Input, its
// split and turns come from the API messages (#88); output and cost from the result.
function finishWithResult(e: JsonObject, run: Run, liveUsage: MessageUsage) {
  const usage: Usage = {
    ...liveUsage.total(),
    outputTokens: tokenCounts(e['usage']).output,
    costUsd: typeof e['total_cost_usd'] === 'number' ? e['total_cost_usd'] : null,
  };
  run.push({ type: 'usage', usage });
  if (e['subtype'] !== 'success' || Boolean(e['is_error'])) {
    run.fail(resultError(e));
    return;
  }
  const output = e['structured_output'];
  const why = run.schemaErrors(output);
  if (why !== null) {
    run.fail(`Output does not match the schema: ${why}`);
    return;
  }
  const modelUsage = e['modelUsage'];
  const model =
    modelUsage === undefined || modelUsage === null ? undefined : Object.keys(modelUsage)[0];
  run.succeed(output, usage, model ?? null);
}

// A failed result names its subtype, except success (a rejected API call is_error with subtype
// success, #52), and adds the reason claude gave in result, if any.
function resultError(e: JsonObject): string {
  const subtype = e['subtype'];
  const what = typeof subtype === 'string' && subtype !== 'success' ? subtype : 'an error';
  const reason = typeof e['result'] === 'string' ? e['result'].trim() : '';
  return `claude finished with ${what}${reason === '' ? '' : ': ' + reason}`;
}

// ADR 0001: the CLI flags change often, so fail closed if the session isn't what we asked for.
function checkInit(init: JsonObject, spec: AgentSpec): string | null {
  const toolProblem = checkTools(init['tools'] ?? [], spec);
  if (toolProblem !== null) return toolProblem;
  const mcpServers = init['mcp_servers'];
  if (Array.isArray(mcpServers) && mcpServers.length > 0) return 'MCP servers are configured';
  const mem = init['memory_paths'];
  if (mem !== undefined && mem !== null && Object.keys(mem).length > 0)
    return 'auto-memory is enabled';
  const mode = init['permissionMode'];
  if (mode !== 'dontAsk' && Boolean(mode)) return `permission mode is ${String(mode)}`;
  return null;
}

function checkTools(tools: unknown, spec: AgentSpec): string | null {
  if (!Array.isArray(tools)) return 'the tool list is not a list';
  // EndConversation is a Claude Code built-in that only ends the session (no file, command or network access).
  const expected = new Set<unknown>([
    ...(spec.tools ?? DEFAULT_TOOLS),
    'StructuredOutput',
    'EndConversation',
  ]);
  const extra = tools.filter((t) => !expected.has(t));
  return extra.length > 0 ? `unexpected tools ${extra.map(String).join(', ')}` : null;
}

function buildArgs(spec: AgentSpec, input: AgentInput, opts: CliRunnerOptions): string[] {
  const settings = reviewerSettings(input.cwd, opts.userHome, opts.env?.['CLAUDE_CONFIG_DIR']);
  return [
    '-p',
    input.prompt,
    '--model',
    spec.model,
    '--effort',
    spec.effort ?? DEFAULT_EFFORT,
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--settings',
    JSON.stringify(settings),
    '--tools',
    (spec.tools ?? DEFAULT_TOOLS).join(','),
    '--allowedTools',
    ...allowRules(spec),
    '--disallowedTools',
    'Bash(git * --output*)',
    '--permission-mode',
    'dontAsk',
    '--append-system-prompt',
    // How to return the result is the backend's business: -p --json-schema adds StructuredOutput.
    `${spec.systemPrompt}\n\nReturn the result through the StructuredOutput tool.`,
    '--json-schema',
    JSON.stringify(spec.outputSchema),
  ];
}
