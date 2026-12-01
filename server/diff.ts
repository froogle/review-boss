import type { Exec } from './exec';

// A hunk header from `git diff` with GitHub's 3 lines of context. Lines inside a hunk
// (new side: newStart..newStart+newLines-1) are the ones GitHub accepts inline comments on.
export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
}

export interface ChangedFile {
  path: string; // head-side path
  oldPath: string | null; // base-side path, set only for renames
  status: 'added' | 'deleted' | 'modified' | 'renamed';
  additions: number;
  deletions: number;
  binary: boolean;
  hunks: Hunk[];
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  base: string | null; // null when the file doesn't exist at base, or is binary
  head: string | null; // null when the file doesn't exist at head, or is binary
  binary: boolean;
}

export interface DiffRange {
  exec: Exec;
  cwd: string; // any checkout sharing the repo's objects
  baseSha: string;
  headSha: string;
}

const STATUS: Record<string, ChangedFile['status']> = { A: 'added', D: 'deleted', R: 'renamed' };

// Takes the next field of git's -z output; running out means the outputs don't match up.
function take(fields: string[]): string {
  const field = fields.shift();
  if (field === undefined) throw new Error('Unexpected git diff output');
  return field;
}

// A hunk header's "start[,lines]" (lines defaults to 1).
function hunkRange(spec: string): [number, number] {
  const [start, lines] = spec.split(',', 2);
  return [Number(start), lines === undefined ? 1 : Number(lines)];
}

// Files changed between baseSha and headSha, in git's (path) order.
export async function listChangedFiles({
  exec,
  cwd,
  baseSha,
  headSha,
}: DiffRange): Promise<ChangedFile[]> {
  const git = async (...args: string[]) =>
    (
      await exec('git', ['diff', '-M', '--no-color', '--no-ext-diff', ...args, baseSha, headSha], {
        cwd,
      })
    ).stdout;
  const [nameStatus, numstat, patch] = await Promise.all([
    git('--name-status', '-z'),
    git('--numstat', '-z'),
    git('--unified=3'),
  ]);

  const files = readNameStatus(nameStatus);
  addLineCounts(files, numstat);
  addHunks(files, patch);
  return files;
}

// The changed files in `git diff --name-status -z`, with no counts or hunks yet.
function readNameStatus(nameStatus: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  const ns = nameStatus.split('\0');
  while (ns.length > 1) {
    const letter = take(ns).charAt(0);
    const renamed = letter === 'R';
    const oldPath = renamed ? take(ns) : null;
    const path = take(ns);
    files.push({
      path,
      oldPath,
      status: STATUS[letter] ?? 'modified',
      additions: 0,
      deletions: 0,
      binary: false,
      hunks: [],
    });
  }
  return files;
}

// numstat -z: "add\tdel\tpath\0", or "add\tdel\t\0old\0new\0" for renames. Same order as name-status.
function addLineCounts(files: ChangedFile[], numstat: string) {
  const nums = numstat.split('\0');
  for (const file of files) {
    const [add, del, path] = take(nums).split('\t', 3);
    if (path === '') nums.splice(0, 2); // a rename: its old and new paths follow
    file.binary = add === '-';
    file.additions = file.binary ? 0 : Number(add);
    file.deletions = file.binary ? 0 : Number(del);
  }
}

// The patch has one "diff --git" section per file, in the same order.
function addHunks(files: ChangedFile[], patch: string) {
  let f = -1;
  let current: ChangedFile | undefined;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) current = files[++f];
    const m = /^@@ -([\d,]+) \+([\d,]+) @@/.exec(line);
    if (!current || m?.[1] === undefined || m[2] === undefined) continue;
    const [oldStart, oldLines] = hunkRange(m[1]);
    const [newStart, newLines] = hunkRange(m[2]);
    current.hunks.push({ oldStart, oldLines, newStart, newLines });
  }
}

export interface HeadFile {
  path: string;
  content: string | null; // null when binary
  binary: boolean;
}

// A repo-relative path that can't climb out of the tree or be read as a git revision.
export function isSafeRepoPath(path: string): boolean {
  return (
    path !== '' && !path.startsWith('/') && !path.startsWith(':') && !path.split('/').includes('..')
  );
}

// The number of lines in a text file's content (a final newline ends the last line).
export const lineCount = (content: string): number =>
  content.split('\n').length - (content.endsWith('\n') ? 1 : 0);

// Any file as it is at the PR head, changed or not (spec §8 read-only view). Read from git
// objects, never the filesystem. Undefined if it isn't a file at head.
export async function readHeadFile(range: DiffRange, path: string): Promise<HeadFile | undefined> {
  const spec = `${range.headSha}:${path}`;
  try {
    const type = (
      await range.exec('git', ['cat-file', '-t', spec], { cwd: range.cwd })
    ).stdout.trim();
    if (type !== 'blob') return undefined;
  } catch {
    return undefined;
  }
  const content = (await range.exec('git', ['cat-file', 'blob', spec], { cwd: range.cwd })).stdout;
  // git's own heuristic: a NUL byte means binary.
  return content.includes('\0')
    ? { path, content: null, binary: true }
    : { path, content, binary: false };
}

// Base and head contents of one changed file, or undefined if `path` isn't in the diff.
export async function getFileDiff(range: DiffRange, path: string): Promise<FileDiff | undefined> {
  const file = (await listChangedFiles(range)).find((f) => f.path === path);
  if (!file) return undefined;
  const show = async (sha: string, p: string) =>
    (await range.exec('git', ['cat-file', 'blob', `${sha}:${p}`], { cwd: range.cwd })).stdout;
  const text = !file.binary;
  return {
    path,
    oldPath: file.oldPath,
    base: text && file.status !== 'added' ? await show(range.baseSha, file.oldPath ?? path) : null,
    head: text && file.status !== 'deleted' ? await show(range.headSha, path) : null,
    binary: file.binary,
  };
}
