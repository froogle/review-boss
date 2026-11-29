import type { Exec } from '../exec';
import type { Reviewer } from './reviewers';

// Per-repo extra reviewers (spec §6.1): every `.pr-review/reviewers/<key>.md` at the BASE
// commit (ADR 0001) is one more reviewer with the built-ins' runner, prompt contract and
// output schema. The file only supplies a name and instructions: model, timeout and extra
// commands come from .pr-review/config.json like any reviewer's, so a prompt file can't
// widen its own tools.

export interface ExtraReviewers {
  reviewers: Reviewer[];
  errors: string[]; // files that could not become a reviewer (shown in the sidebar, never run)
}

const EXTRA_REVIEWER_MODEL = 'sonnet';
const DIR = '.pr-review/reviewers/';
const KEY = /^[a-z0-9][a-z0-9_-]*$/;
export const MAX_CHARS = 20_000; // also the limit on a prompt override

// The repo file that defines the extra reviewer `key`.
export const extraReviewerFile = (key: string): string => `${DIR}${key}.md`;

// `reserved` = keys an extra may not take (built-in reviewers, Cartographer).
export async function discoverExtraReviewers(
  exec: Exec,
  cwd: string,
  baseSha: string,
  reserved: string[],
): Promise<ExtraReviewers> {
  const git = async (...args: string[]) => (await exec('git', args, { cwd })).stdout;
  const paths = (await git('ls-tree', '--name-only', '-z', `${baseSha}:${DIR}`).catch(() => ''))
    .split('\0')
    .filter((p) => p.endsWith('.md'));
  const result: ExtraReviewers = { reviewers: [], errors: [] };
  const files = paths.toSorted((a, b) => Number(a > b) - Number(a < b));
  for (const file of files) {
    const parsed = parseReviewerFile(
      file.slice(0, -3),
      await git('show', `${baseSha}:${DIR}${file}`),
      reserved,
    );
    if (typeof parsed === 'string') result.errors.push(`${DIR}${file}: ${parsed}`);
    else result.reviewers.push(parsed);
  }
  return result;
}

// A reviewer, or why the file can't be one.
function parseReviewerFile(key: string, text: string, reserved: string[]): Reviewer | string {
  if (!KEY.test(key)) return 'the file name must be a lowercase key (letters, digits, "-" or "_")';
  if (reserved.includes(key)) return `"${key}" is a built-in agent; rename the file`;

  const front = readFrontMatter(text);
  if (typeof front === 'string') return front;
  let { body } = front;
  const name = nameOf(front.name, body, key);
  if (!body.trim()) return 'the prompt is empty';
  if (body.length > MAX_CHARS) body = `${body.slice(0, MAX_CHARS)}\n[truncated]\n`;

  return {
    key,
    name,
    model: EXTRA_REVIEWER_MODEL,
    focus: `You are the ${name} reviewer, a reviewer this repository defines in ${extraReviewerFile(key)}. Its instructions:\n\n${body.trim()}\n\nRate a finding "blocker" only if those instructions make it mandatory or the change is clearly broken.`,
  };
}

// The `name` in the file's front matter, if it has one, and the text after it; a string = front
// matter with anything but a name.
function readFrontMatter(text: string): string | { name: string | null; body: string } {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!front) return { name: null, body: text };
  let name: string | null = null;
  const lines = (front[1] ?? '').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = /^(\w+):(.*)$/.exec(line);
    if (m?.[1] !== 'name')
      return `unsupported front matter "${line.trim()}" (only "name"; set model, timeout and commands in .pr-review/config.json)`;
    name = unquote((m[2] ?? '').trim());
  }
  return { name, body: text.slice(front[0].length) };
}

// The front matter's name, else the first heading's, else the key.
function nameOf(frontName: string | null, body: string, key: string): string {
  if (frontName !== null && frontName !== '') return frontName;
  return /^#\s+(\S.*)$/m.exec(body)?.[1]?.trim() ?? key;
}

function unquote(value: string): string {
  const quoted = value.length >= 2 && /^["']/.test(value) && value.endsWith(value.charAt(0));
  return quoted ? value.slice(1, -1) : value;
}
