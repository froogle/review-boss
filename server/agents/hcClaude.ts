import { join } from 'node:path';

import { allowRules, DEFAULT_TOOLS } from './reviewerPolicy';
import { type AgentSpec, DEFAULT_EFFORT } from './runner';

// The interactive claude an hc run starts in its terminal (ADR 0002): where claude keeps its
// files, the run dir it is given, task.md, and its command line (the ADR 0001 flags).

// Where claude keeps ~/.claude.json and its session logs; CLAUDE_CONFIG_DIR moves both.
export interface ClaudePaths {
  configDir: string | undefined;
  configFile: string;
  projectsDir: string;
}

export function claudePaths(opts: {
  userHome: string;
  env?: Record<string, string | undefined>;
}): ClaudePaths {
  const dir = opts.env?.['CLAUDE_CONFIG_DIR'];
  return {
    configDir: dir,
    configFile: join(dir ?? opts.userHome, '.claude.json'),
    projectsDir: join(dir ?? join(opts.userHome, '.claude'), 'projects'),
  };
}

// A run's dir under runsDir: task.md for the agent to read, findings.json the only file it may
// write, and run.json for recoverHcRuns.
export interface RunFiles {
  dir: string;
  task: string;
  findings: string;
  record: string;
}

export function runFiles(runsDir: string, id: string): RunFiles {
  const dir = join(runsDir, id);
  return {
    dir,
    task: join(dir, 'task.md'),
    findings: join(dir, 'findings.json'),
    record: join(dir, 'run.json'),
  };
}

export function taskText(spec: AgentSpec, prompt: string, findingsPath: string): string {
  return `${prompt}

## Your output
When you have finished, write your result to \`${findingsPath}\` with the Write tool: one JSON object
matching the JSON Schema below, and nothing else. That is the only file you may write. Then stop.

\`\`\`json
${JSON.stringify(spec.outputSchema, null, 2)}
\`\`\`
`;
}

// hc terminals get the hc core's environment, which holds whatever Claude session started the
// core: its session id and a messaging socket + token into it. The reviewer must not inherit them.
const INHERITED_CLAUDE_VARS = [
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'AI_AGENT',
  // The CLI ranks it above --effort; it can come from the shell that started the core.
  'CLAUDE_CODE_EFFORT_LEVEL',
];

// The `env` arguments claude is started with in the terminal.
export function claudeEnv(configDir: string | undefined): string[] {
  return [
    'env',
    ...INHERITED_CLAUDE_VARS.flatMap((v) => ['-u', v]),
    // The terminal has the hc core's environment: make claude use the config dir we watch.
    ...(configDir === undefined || configDir === ''
      ? ['-u', 'CLAUDE_CONFIG_DIR']
      : [`CLAUDE_CONFIG_DIR=${configDir}`]),
    'CLAUDE_CODE_DISABLE_AUTO_MEMORY=1',
  ];
}

// ADR 0001 flags for an interactive session: -p only flags (--output-format, --verbose,
// --no-session-persistence, --json-schema) are dropped; Write is added, allowed for findings.json only.
// `settings`: the reviewer settings (reviewerPolicy.ts) for the run's worktree.
export function claudeArgs(
  spec: AgentSpec,
  files: RunFiles,
  sessionId: string,
  settings: object,
): string[] {
  return [
    '--model',
    spec.model,
    '--effort',
    spec.effort ?? DEFAULT_EFFORT,
    '--session-id',
    sessionId, // to find its session log (transcript, usage, checks)
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--no-chrome', // interactive claude otherwise adds the user's Claude in Chrome tools
    '--settings',
    JSON.stringify(settings),
    '--tools',
    [...(spec.tools ?? DEFAULT_TOOLS), 'Write'].join(','),
    '--allowedTools',
    ...allowRules(spec),
    // `//` = an absolute path in permission rules.
    `Read(/${files.dir}/**)`,
    `Edit(/${files.findings})`,
    '--disallowedTools',
    'Bash(git * --output*)',
    '--permission-mode',
    'dontAsk',
    // No StructuredOutput tool in an interactive session: the result is a file (task.md says how).
    '--append-system-prompt',
    `${spec.systemPrompt}\n\nWhen you have finished, write your result to ${files.findings} with the Write tool, as described in ${files.task}.`,
    `Read ${files.task} and follow the instructions in it.`,
  ];
}
