import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type { Db } from './db';
import { pathExists } from './files';

export interface Repo {
  path: string;
  name: string;
  lastOpened: string | null;
}

const SKIP = new Set(['node_modules']);

// A directory is a repo if it contains `.git` (a dir, or a file for worktrees/submodules).
// We don't descend into repos, hidden dirs, or node_modules.
async function discoverRepos(roots: string[], maxDepth = 3): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number) => {
    if (await pathExists(join(dir, '.git'))) {
      found.push(dir);
      return;
    }
    if (depth >= maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)) {
        await walk(join(dir, e.name), depth + 1);
      }
    }
  };
  for (const root of roots) await walk(root, 0);
  return found;
}

// Recently opened first (newest first), then the rest by path.
export async function listRepos(db: Db, roots: string[], maxDepth?: number): Promise<Repo[]> {
  const opened = new Map(
    db
      .prepare<[], { path: string; last_opened: string | null }>(
        'SELECT path, last_opened FROM repos',
      )
      .all()
      .map((r) => [r.path, r.last_opened]),
  );
  const repos = (await discoverRepos(roots, maxDepth)).map((path) => ({
    path,
    name: basename(path),
    lastOpened: opened.get(path) ?? null,
  }));
  // lastOpened is an ISO timestamp or null (never opened).
  return repos.toSorted((a, b) => {
    if (a.lastOpened !== null && b.lastOpened !== null)
      return b.lastOpened.localeCompare(a.lastOpened);
    if (a.lastOpened !== null) return -1;
    if (b.lastOpened !== null) return 1;
    return a.path.localeCompare(b.path);
  });
}

// Returns false if `path` isn't a repo under the configured roots.
export async function openRepo(
  db: Db,
  roots: string[],
  path: string,
  now: Date,
  maxDepth?: number,
): Promise<boolean> {
  if (!(await discoverRepos(roots, maxDepth)).includes(path)) return false;
  db.prepare(
    `INSERT INTO repos (path, name, last_opened) VALUES (?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET last_opened = excluded.last_opened`,
  ).run(path, basename(path), now.toISOString());
  return true;
}
