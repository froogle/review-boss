import { matchesGlob } from 'node:path';

import { type ChangedFile, type DiffRange, listChangedFiles } from '../diff';

// Large-PR handling (spec §6.5). #10 passes these from .pr-review/config.json.
export interface LargePrOptions {
  threshold: number; // changed lines (additions + deletions); above it agents get stats only
  exclusions: string[]; // globs matched against repo-relative paths; never sent to agents or counted
}

export const DEFAULT_LARGE_PR: LargePrOptions = {
  threshold: 3000,
  exclusions: [
    // lockfiles
    '**/package-lock.json',
    '**/npm-shrinkwrap.json',
    '**/yarn.lock',
    '**/pnpm-lock.yaml',
    '**/bun.lock',
    '**/bun.lockb',
    '**/Gemfile.lock',
    '**/Cargo.lock',
    '**/poetry.lock',
    '**/Pipfile.lock',
    '**/uv.lock',
    '**/composer.lock',
    '**/go.sum',
    '**/mix.lock',
    '**/Podfile.lock',
    // generated
    '**/*.min.js',
    '**/*.min.css',
    '**/*.map',
    '**/*.generated.*',
    '**/__generated__/**',
    '**/*.pb.go',
    '**/*_pb2.py',
    '**/dist/**',
    // vendored
    '**/vendor/**',
    '**/node_modules/**',
    '**/third_party/**',
  ],
};

export interface DiffSize {
  changedLines: number; // excluding excluded files
  threshold: number;
  large: boolean;
  excluded: string[]; // head-side paths of excluded files
}

export interface ReviewDiff {
  size: DiffSize;
  files: ChangedFile[]; // changed files minus exclusions
  diff: string | null; // full diff of `files`; null for a large PR (agents read hunks themselves)
}

const isExcluded = (f: ChangedFile, globs: string[]) =>
  globs.some((g) => matchesGlob(f.path, g) || (f.oldPath !== null && matchesGlob(f.oldPath, g)));

async function measure(range: DiffRange, opts: LargePrOptions) {
  const all = await listChangedFiles(range);
  const files = all.filter((f) => !isExcluded(f, opts.exclusions));
  const excludedFiles = all.filter((f) => isExcluded(f, opts.exclusions));
  const changedLines = files.reduce((n, f) => n + f.additions + f.deletions, 0);
  const size: DiffSize = {
    changedLines,
    threshold: opts.threshold,
    large: changedLines > opts.threshold,
    excluded: excludedFiles.map((f) => f.path),
  };
  return { size, files, excludedFiles };
}

export async function getDiffSize(
  range: DiffRange,
  opts: LargePrOptions = DEFAULT_LARGE_PR,
): Promise<DiffSize> {
  return (await measure(range, opts)).size;
}

export async function reviewDiff(
  range: DiffRange,
  opts: LargePrOptions = DEFAULT_LARGE_PR,
): Promise<ReviewDiff> {
  const { size, files, excludedFiles } = await measure(range, opts);
  if (size.large) return { size, files, diff: null };

  // Excluded files are dropped by literal pathspec, so git never has to agree with our glob matching.
  const skip = excludedFiles
    .flatMap((f) => [f.path, ...(f.oldPath === null || f.oldPath === '' ? [] : [f.oldPath])])
    .map((p) => `:(exclude,literal)${p}`);
  const { stdout } = await range.exec(
    'git',
    ['diff', '-M', '--no-color', '--no-ext-diff', range.baseSha, range.headSha, '--', '.', ...skip],
    {
      cwd: range.cwd,
    },
  );
  return { size, files, diff: stdout };
}

const LETTER: Record<ChangedFile['status'], string> = {
  added: 'A',
  deleted: 'D',
  modified: 'M',
  renamed: 'R',
};

// The "Changed files" + "Diff" part of a reviewer prompt (goes inside the untrusted fence).
export function renderReviewDiff(
  d: ReviewDiff,
  range: { baseSha: string; headSha: string },
): string {
  const list = d.files
    .map((f) => {
      const name = f.oldPath === null || f.oldPath === '' ? f.path : `${f.oldPath} -> ${f.path}`;
      const counts = f.binary ? 'binary' : `+${f.additions} -${f.deletions}`;
      return `${LETTER[f.status]}\t${name}\t${counts}`;
    })
    .join('\n');
  const excluded =
    d.size.excluded.length > 0
      ? `\n\n### Excluded from review (lockfiles, generated, vendored)\n${d.size.excluded.join('\n')}`
      : '';
  const diff =
    d.diff === null
      ? `Not included: this is a large PR (${d.size.changedLines} changed lines, over the ${d.size.threshold}-line threshold). ` +
        `Read the hunks you need with \`git diff ${range.baseSha} ${range.headSha} -- <path>\`.`
      : `\`\`\`diff\n${d.diff.trimEnd()}\n\`\`\``;
  return `### Changed files (status, path, lines added/removed)
${list || '(none)'}${excluded}

### Diff
${diff}`;
}
