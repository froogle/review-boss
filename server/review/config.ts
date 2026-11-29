import { Ajv, type ErrorObject } from 'ajv';

import { errorMessage } from '../../shared/errors';
import type { AgentSpec } from '../agents/runner';
import type { Exec } from '../exec';
import { parseJson } from '../json';
import { DEFAULT_LARGE_PR, type LargePrOptions } from './largePr';

// Per-repo `.pr-review/config.json` (spec §5, §6.2, §6.5, §6.6, §6.7). Always read from the
// BASE commit, so a PR can't grant itself models, time or commands (ADR 0001).

export interface ReviewerConfig {
  model?: string; // CLI alias or full model id
  timeoutMinutes?: number;
  // Extra commands this reviewer may run, each an exact `Bash(<cmd>:*)` prefix rule (ADR 0001).
  allowedCommands?: string[];
}

export interface RepoConfig {
  reviewers: Record<string, ReviewerConfig>;
  exclusions: string[]; // globs added to the default large-PR exclusions; `!<default glob>` removes one
  largePrThreshold: number | null; // null = default
}

export const EMPTY_CONFIG: RepoConfig = { reviewers: {}, exclusions: [], largePrThreshold: null };

export type ParsedConfig = { ok: true; config: RepoConfig } | { ok: false; error: string };

// One command of plain words: no shell operators, quotes, substitutions, redirects, wildcards,
// colons (the rule syntax's own separator) or leading option. Single spaces only, so the
// command is exactly the prefix the permission rule matches.
const COMMAND = '^[A-Za-z0-9_./@=+,%][A-Za-z0-9_./@=+,%-]*( [A-Za-z0-9_./@=+,%-]+)*$';

const schema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    reviewers: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        properties: {
          model: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._\\[\\]-]*$' },
          timeoutMinutes: { type: 'integer', minimum: 1, maximum: 240 },
          allowedCommands: { type: 'array', items: { type: 'string', pattern: COMMAND } },
        },
      },
    },
    exclusions: { type: 'array', items: { type: 'string', minLength: 1 } },
    largePrThreshold: { type: 'integer', minimum: 1 },
  },
};

// The file as the schema allows it: every field optional.
interface ConfigFile {
  reviewers?: Record<string, ReviewerConfig>;
  exclusions?: string[];
  largePrThreshold?: number;
}

const validate = new Ajv({ allErrors: true }).compile<ConfigFile>(schema);

const describe = (e: ErrorObject) => {
  const where = e.instancePath || '/';
  if (e.keyword === 'additionalProperties')
    return `${where} must NOT have additional properties (${String(e.params['additionalProperty'])})`;
  if (e.keyword === 'pattern' && where.includes('/allowedCommands/'))
    return `${where} must be one plain command (words separated by single spaces; no shell operators, quotes, wildcards, colons or leading "-")`;
  return `${where} ${e.message}`;
};

// `knownReviewers` = the reviewer keys config may name; anything else is reported as a typo.
export function parseRepoConfig(raw: string | null, knownReviewers: string[]): ParsedConfig {
  if (raw === null) return { ok: true, config: EMPTY_CONFIG };
  const fail = (why: string): ParsedConfig => ({
    ok: false,
    error: `Invalid .pr-review/config.json: ${why}`,
  });

  let value: unknown;
  try {
    value = parseJson(raw);
  } catch (e) {
    return fail(`not valid JSON (${errorMessage(e)})`);
  }
  if (!validate(value)) return fail((validate.errors ?? []).map(describe).join('; '));

  const unknown = Object.keys(value.reviewers ?? {}).filter((k) => !knownReviewers.includes(k));
  if (unknown.length > 0)
    return fail(`unknown reviewer "${unknown[0]}" (known: ${knownReviewers.join(', ')})`);
  return {
    ok: true,
    config: {
      reviewers: value.reviewers ?? {},
      exclusions: value.exclusions ?? [],
      largePrThreshold: value.largePrThreshold ?? null,
    },
  };
}

export class ConfigError extends Error {}

// An agent's spec with its entry in the repo config applied (model, timeout, extra commands).
export function applyAgentConfig<T>(spec: AgentSpec<T>, config: ReviewerConfig = {}): AgentSpec<T> {
  const commands = config.allowedCommands ?? [];
  const listed = commands.map((c) => `\`${c}\``).join(', ');
  const note =
    commands.length > 0
      ? `\n\nThis repository also lets you run these commands (and their arguments) from the worktree, still read-only and without network: ${listed}.`
      : '';
  return {
    ...spec,
    model: config.model ?? spec.model,
    systemPrompt: spec.systemPrompt + note,
    ...(config.timeoutMinutes !== undefined && { timeoutMs: config.timeoutMinutes * 60_000 }),
    ...(commands.length > 0 && { allowedCommands: commands }),
  };
}

// The raw file at the base commit, or null if there is none.
export async function readRepoConfig(
  exec: Exec,
  cwd: string,
  baseSha: string,
): Promise<string | null> {
  const { stdout } = await exec(
    'git',
    ['ls-tree', '--name-only', baseSha, '.pr-review/config.json'],
    { cwd },
  );
  return stdout.trim()
    ? (await exec('git', ['show', `${baseSha}:.pr-review/config.json`], { cwd })).stdout
    : null;
}

// Config exclusions EXTEND the defaults (lockfiles, generated, vendored); `!<glob>` drops the
// default written exactly that way. The threshold replaces 3000.
export function largePrOptions(config: RepoConfig): LargePrOptions {
  const dropped = new Set(
    config.exclusions.filter((e) => e.startsWith('!')).map((e) => e.slice(1)),
  );
  return {
    threshold: config.largePrThreshold ?? DEFAULT_LARGE_PR.threshold,
    exclusions: [
      ...DEFAULT_LARGE_PR.exclusions.filter((e) => !dropped.has(e)),
      ...config.exclusions.filter((e) => !e.startsWith('!')),
    ],
  };
}
