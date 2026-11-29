import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Exec } from '../exec';

// Rules discovery (spec §5). Everything is read from the BASE commit, never the PR head or
// worktree, so a PR can't rewrite its own rules (ADR 0001).

// Precedence tiers, highest first.
export type RuleTier = 'pr-review' | 'agents' | 'adr' | 'tool-config' | 'default';

export interface Rule {
  name: string; // repo path for project rules, `default/<reviewer>/<concern>.md` for bundled ones
  source: 'project' | 'default';
  tier: RuleTier;
  content: string;
  scope?: string; // nested AGENTS.md/CLAUDE.md: the directory it governs, e.g. `app/models/`
  truncated?: boolean;
}

export interface ReviewerRules {
  rules: Rule[]; // highest precedence first
  missing: string | null; // set when the reviewer has nothing to review against ("No domain rules found")
  skipped: string[]; // nested AGENTS.md/CLAUDE.md left out to keep the prompt bounded
}

export interface DiscoveredRules {
  forReviewer(key: string): ReviewerRules;
}

const MAX_CHARS = 20_000; // per file, so one huge ADR or config can't swamp the prompt
const ROOT_MAX_CHARS = 40_000; // root AGENTS.md / CLAUDE.md: the main project rules, often long
const NESTED_BUDGET = 50_000; // all scoped nested AGENTS.md/CLAUDE.md together
const TRUNCATED = '\n[truncated]\n';

const AGENT_FILES = ['CLAUDE.md', 'AGENTS.md'];
// First line is the card label; the rest says where domain rules are looked for.
const NO_DOMAIN_RULES =
  'No domain rules found.\n\nAdd `.pr-review/rules/domain/*.md`, or an `AGENTS.md` / `CLAUDE.md` in a directory containing the changed files.';
// Tool configs, matched by file name anywhere in the tree. Standards reviewer only.
const TOOL_CONFIG = [
  /^\.eslintrc(?:$|\..)/, // `.eslintrc` or `.eslintrc.<ext>`
  /^eslint\.config\.\w+$/,
  /^\.prettierrc(?:$|\..)/,
  /^prettier\.config\.\w+$/,
  /^\.rubocop\.yml$/,
  /^\.editorconfig$/,
  /^tsconfig(?:\.json|\..+\.json)$/,
  /^CONTRIBUTING\.md$/,
];

// Bundled packs: server/review/default-rules/<reviewer>/<concern>.md, shipped with the app.
const DEFAULTS_DIR = join(fileURLToPath(new URL('.', import.meta.url)), 'default-rules');
// Read once, when the module loads.
const DEFAULTS: Record<string, Rule[]> = Object.fromEntries(
  await Promise.all(
    (await readdir(DEFAULTS_DIR)).map(async (key) => {
      const files = (await readdir(join(DEFAULTS_DIR, key)))
        .filter((f) => f.endsWith('.md'))
        .toSorted((a, b) => Number(a > b) - Number(a < b));
      const rules = await Promise.all(
        files.map(async (f) => ({
          name: `default/${key}/${f}`,
          source: 'default' as const,
          tier: 'default' as const,
          content: await readFile(join(DEFAULTS_DIR, key, f), 'utf8'),
        })),
      );
      return [key, rules] as const;
    }),
  ),
);

// A nested AGENTS.md/CLAUDE.md governs its directory subtree (Claude Code convention). Only those
// above a changed file are used, nearest (deepest) first. `changedPaths` should include both sides
// of a rename.
const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/') + 1);
const depthOf = (p: string) => p.split('/').length;

function scopedAgentFiles(paths: string[], changedPaths: string[]): string[] {
  return paths
    .filter((p) => p.includes('/') && AGENT_FILES.includes(basename(p)))
    .filter((p) => changedPaths.some((c) => c.startsWith(dirOf(p))))
    .toSorted((a, b) => {
      const deeper = depthOf(b) - depthOf(a);
      return deeper === 0 ? a.localeCompare(b) : deeper;
    });
}

// Reads rule files at the base commit: whole, or cut to their size limit (larger for the root
// agent files).
function ruleReader(
  git: (...args: string[]) => Promise<string>,
  baseSha: string,
): (tier: RuleTier, selected: string[]) => Promise<Rule[]> {
  const show = async (path: string) => {
    const text = await git('show', `${baseSha}:${path}`);
    const max = AGENT_FILES.includes(path) ? ROOT_MAX_CHARS : MAX_CHARS;
    return text.length > max
      ? { content: `${text.slice(0, max)}${TRUNCATED}`, truncated: true }
      : { content: text };
  };
  return async (tier, selected) =>
    Promise.all(
      selected.map(async (name) => ({
        name,
        source: 'project' as const,
        tier,
        ...(await show(name)),
      })),
    );
}

// Nested agent files, nearest first, scoped to their folder within the shared budget: when it
// runs out it's the broadest ones that are cut, then skipped.
function withinBudget(agentFiles: Rule[]): { scoped: Rule[]; skipped: string[] } {
  const scoped: Rule[] = [];
  const skipped: string[] = [];
  let left = NESTED_BUDGET;
  for (const r of agentFiles) {
    const scope = r.name.slice(0, r.name.lastIndexOf('/') + 1);
    if (left <= 0) skipped.push(r.name);
    else if (r.content.length <= left) scoped.push({ ...r, scope });
    else
      scoped.push({
        ...r,
        scope,
        truncated: true,
        content: `${r.content.slice(0, left)}${TRUNCATED}`,
      });
    left -= r.content.length;
  }
  return { scoped, skipped };
}

// A reviewer's project rules (`.pr-review/rules/<key>/`) and the bundled defaults for it. A project
// rule with the same concern (file name) as a bundled one replaces it.
function ownRules(key: string, prReview: Rule[]): { own: Rule[]; defaults: Rule[] } {
  const own = prReview.filter((r) => r.name.startsWith(`.pr-review/rules/${key}/`));
  const overridden = new Set(own.map((r) => basename(r.name)));
  const defaults = (DEFAULTS[key] ?? []).filter((r) => !overridden.has(basename(r.name)));
  return { own, defaults };
}

export async function discoverRules(
  exec: Exec,
  cwd: string,
  baseSha: string,
  changedPaths: string[] = [],
): Promise<DiscoveredRules> {
  const git = async (...args: string[]) => (await exec('git', args, { cwd })).stdout;
  const paths = (await git('ls-tree', '-r', '--name-only', '-z', baseSha))
    .split('\0')
    .filter(Boolean);
  const read = ruleReader(git, baseSha);

  const prReview = await read(
    'pr-review',
    paths.filter((p) => /^\.pr-review\/rules\/[^/]+\/.+\.md$/.test(p)),
  );
  const { scoped, skipped } = withinBudget(
    await read('agents', scopedAgentFiles(paths, changedPaths)),
  );
  const rootAgentFiles = AGENT_FILES.filter((p) => paths.includes(p));
  const agents = [...scoped, ...(await read('agents', rootAgentFiles))];
  const adrs = await read(
    'adr',
    paths.filter((p) => p.startsWith('docs/adr/')),
  );
  const toolConfigs = await read(
    'tool-config',
    paths.filter((p) => TOOL_CONFIG.some((re) => re.test(basename(p)))),
  );
  return {
    forReviewer(key) {
      const { own, defaults } = ownRules(key, prReview);
      return {
        rules: [
          ...own,
          ...agents,
          ...adrs,
          ...(key === 'standards' ? toolConfigs : []),
          ...defaults,
        ],
        // Domain rules: `.pr-review/rules/domain/*.md`, or nested AGENTS.md/CLAUDE.md scoped to the change.
        missing:
          key === 'domain' && own.length === 0 && scoped.length === 0 ? NO_DOMAIN_RULES : null,
        skipped,
      };
    },
  };
}
