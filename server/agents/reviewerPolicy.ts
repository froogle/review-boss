import type { AgentSpec } from './runner';

// The reviewer isolation both backends apply (ADR 0001; ADR 0002 for what hc adds or drops).

export const DEFAULT_TOOLS = ['Read', 'Grep', 'Glob', 'Bash'];
const DEFAULT_ALLOWED_TOOLS = [
  'Read(./**)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git diff:*)',
  'Bash(git blame:*)',
];

// The --allowedTools values: the spec's rules (default read + read-only git), plus its opt-in commands.
export function allowRules(spec: AgentSpec): string[] {
  return [
    ...(spec.allowedTools ?? DEFAULT_ALLOWED_TOOLS),
    ...(spec.allowedCommands ?? []).map((c) => `Bash(${c}:*)`),
  ];
}

export interface ReviewerSettings {
  disableAllHooks: true;
  claudeMdExcludes: string[];
  sandbox: {
    enabled: true;
    failIfUnavailable: true;
    autoAllowBashIfSandboxed: false;
    allowUnsandboxedCommands: false;
    filesystem: { denyWrite: string[] };
    network: { allowedDomains: string[] };
  };
}

// The --settings JSON from ADR 0001. `configDir` = CLAUDE_CONFIG_DIR,
// which holds the user's own CLAUDE.md instead of ~/.claude when set.
export function reviewerSettings(
  worktree: string,
  userHome: string,
  configDir?: string,
): ReviewerSettings {
  return {
    disableAllHooks: true,
    claudeMdExcludes: [
      `${userHome}/.claude/**`,
      ...(configDir === undefined || configDir === '' ? [] : [`${configDir}/**`]),
    ],
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      filesystem: { denyWrite: [worktree] },
      network: { allowedDomains: [] },
    },
  };
}
