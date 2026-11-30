import type { Db } from './db';
import { type ChangedFile, listChangedFiles } from './diff';
import { type Draft, isOnDiff, listDrafts } from './drafts';
import type { Exec } from './exec';
import type { RebaseResult, Session } from './session';

// Rebasing a session onto the PR's new head (spec §11), started by the user from the
// "PR has new commits" banner. A local session's Refresh snapshot (#32) is the same with a
// fresh snapshot of the working tree as the new head. SessionStore.rebase runs it; this is
// where the drafts go and which agents to offer re-running.
export class RebaseConflict extends Error {}

// Where the drafts go (`moves`), how many could not be placed, and what changed since the old head.
export interface Reanchor {
  moves: Move[];
  flagged: number;
  changedFiles: string[];
  prTouched: boolean;
}

// Re-run offer (spec §11): reviewers (built-in and extra) only see the PR's diff, so they are
// offered when a changed file is in it (before or after the rebase); the Cartographer maps
// the code around it, so any changed file counts. `latest`: the latest run per agent.
export function rebaseResult(
  { moves, flagged, changedFiles, prTouched }: Reanchor,
  headSha: string,
  latest: { agentKey: string; name: string; status: string }[],
): RebaseResult {
  const inputsChanged = (key: string) =>
    key === 'cartographer' ? changedFiles.length > 0 : prTouched;
  const rerun = latest
    .filter((r) => r.status === 'done' && inputsChanged(r.agentKey))
    .map((r) => ({ key: r.agentKey, name: r.name }));
  return { toHead: headSha, reanchored: moves.length, flagged, changedFiles, rerun };
}

export function moveDrafts(db: Db, moves: Move[], headSha: string): void {
  const update = db.prepare(
    'UPDATE drafts SET file = ?, line = ?, end_line = ?, on_diff = ?, anchored_sha = ? WHERE id = ?',
  );
  for (const m of moves) update.run(m.file, m.line, m.endLine, m.onDiff ? 1 : 0, headSha, m.id);
}

interface Move {
  id: number;
  file: string;
  line: number;
  endLine: number;
  onDiff: boolean;
}

// Where each draft's lines are at the new head. A draft keeps its place when the exact lines it
// was written on (at its own anchoredSha, which may predate an earlier rebase) are found there:
// nearest to where the diff between the two commits says they moved. Drafts not found are left out.
export async function planReanchor(
  db: Db,
  exec: Exec,
  cwd: string,
  session: Session,
  baseSha: string,
  headSha: string,
): Promise<Reanchor> {
  const show = async (sha: string, path: string) => {
    try {
      return (await exec('git', ['show', `${sha}:${path}`], { cwd })).stdout.split('\n');
    } catch {
      return null; // not in that commit
    }
  };
  const between = new Map<string, ChangedFile[]>();
  const changes = async (from: string) => {
    const known = between.get(from);
    if (known) return known;
    const files = await listChangedFiles({ exec, cwd, baseSha: from, headSha });
    between.set(from, files);
    return files;
  };
  const prFiles = await listChangedFiles({ exec, cwd, baseSha, headSha });
  const changedFiles = (await changes(session.headSha)).map((f) => f.path);
  const oldPrFiles = await listChangedFiles({
    exec,
    cwd,
    baseSha: session.baseSha,
    headSha: session.headSha,
  });
  const both = (fs: ChangedFile[]) =>
    fs.flatMap((f) => [f.path, ...(f.oldPath === null ? [] : [f.oldPath])]);
  const prPaths = new Set([...both(prFiles), ...both(oldPrFiles)]);
  const prTouched = (await changes(session.headSha)).some((f) =>
    both([f]).some((p) => prPaths.has(p)),
  );

  // A follow-up isn't tied to a diff line (#23): never moved, never flagged.
  const drafts = listDrafts(db, session.id).filter((d) => d.followUp === null);
  const moves: Move[] = [];
  for (const d of drafts) {
    const move = await relocate(d, await changes(d.anchoredSha), show, headSha);
    if (!move) continue;
    const hunks = prFiles.find((f) => f.path === move.file)?.hunks ?? [];
    moves.push({ id: d.id, ...move, onDiff: isOnDiff(hunks, move.line, move.endLine) });
  }
  return { moves, flagged: drafts.length - moves.length, changedFiles, prTouched };
}

type Show = (sha: string, path: string) => Promise<string[] | null>;

async function relocate(d: Draft, changed: ChangedFile[], show: Show, headSha: string) {
  const change = changed.find((f) => (f.oldPath ?? f.path) === d.file);
  if (!change) return { file: d.file, line: d.line, endLine: d.endLine }; // file untouched since its anchor
  if (change.status === 'deleted') return null;
  const span = d.endLine - d.line;
  const [before, after] = await Promise.all([
    show(d.anchoredSha, d.file),
    show(headSha, change.path),
  ]);
  const block = before?.slice(d.line - 1, d.endLine);
  if (!block || !after || block.length !== span + 1) return null;
  const line = findBlock(block, after, expectedLine(change, d.line));
  return line === null ? null : { file: change.path, line, endLine: line + span };
}

// Where `line` (old side) should be on the new side: shifted by every hunk that ends before it.
function expectedLine(change: ChangedFile, line: number): number {
  let shift = 0;
  for (const h of change.hunks)
    if (h.oldStart + h.oldLines <= line) shift += h.newLines - h.oldLines;
  return line + shift;
}

// 1-based start of the occurrence of `block` in `lines` nearest to `expected`, or null.
function findBlock(block: string[], lines: string[], expected: number): number | null {
  if (block.length === 0) return null;
  let best: number | null = null;
  for (let start = 1; start + block.length - 1 <= lines.length; start++) {
    if (block.some((b, k) => lines[start - 1 + k] !== b)) continue;
    if (best === null || Math.abs(start - expected) < Math.abs(best - expected)) best = start;
  }
  return best;
}
