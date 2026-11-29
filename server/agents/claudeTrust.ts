import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { Exec } from '../exec';
import { isJsonObject, type JsonObject, parseJsonObject } from '../json';
import { serialQueue } from './serialQueue';

// Interactive claude asks to trust each new folder and records the answer in ~/.claude.json
// under projects[<main repo root>].hasTrustDialogAccepted (for a worktree, the root of the repo
// it belongs to). The hc runner says yes for PR worktrees, so it takes that trust back when the
// last run in that repo ends, unless the user had trusted the repo already (ADR 0002).

interface Before {
  existed: boolean;
  trusted: boolean;
}

// What a run needs to give the trust back, saved in its run dir so a restart can do it (ADR 0002).
export interface TrustRecord {
  key: string;
  before: Before;
}

export interface TrustLedger {
  acquire(cwd: string): Promise<{ release: () => Promise<void>; record: TrustRecord }>;
}

export function trustLedger(exec: Exec, configPath: string): TrustLedger {
  const held = new Map<string, { count: number; before: Promise<Before> }>();
  // ~/.claude.json is read and rewritten one step at a time, in call order: a snapshot never sees
  // a give-back half done, and two give-backs never share the temp file.
  const serially = serialQueue();
  return {
    async acquire(cwd) {
      const key = await repoRoot(exec, cwd);
      const h = held.get(key) ?? { count: 0, before: serially(() => snapshot(configPath, key)) };
      h.count++;
      held.set(key, h);
      const before = await h.before;
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        if (--h.count > 0) return;
        held.delete(key);
        await serially(() => restoreTrust(configPath, { key, before }));
      };
      return { release, record: { key, before } };
    },
  };
}

export async function restoreTrust(
  configPath: string,
  { key, before }: TrustRecord,
): Promise<void> {
  if (!before.trusted) await forget(configPath, key, before);
}

async function repoRoot(exec: Exec, cwd: string) {
  try {
    const { stdout } = await exec(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd },
    );
    return dirname(stdout.trim());
  } catch {
    return cwd;
  }
}

// ~/.claude.json, or undefined when it is missing, unreadable or not a JSON object.
async function read(configPath: string): Promise<JsonObject | undefined> {
  try {
    return parseJsonObject(await readFile(configPath, 'utf8'));
  } catch {
    return undefined;
  }
}

function projectsOf(config: JsonObject | undefined): JsonObject | undefined {
  const projects = config?.['projects'];
  return isJsonObject(projects) ? projects : undefined;
}

async function snapshot(configPath: string, key: string): Promise<Before> {
  const entry = projectsOf(await read(configPath))?.[key];
  return {
    existed: Boolean(entry),
    trusted: isJsonObject(entry) && entry['hasTrustDialogAccepted'] === true,
  };
}

// Re-reads the file and changes only projects[key]: the whole entry if the run created it,
// else just its trust flag. Written to a temp file and renamed over, keeping the file's mode.
async function forget(configPath: string, key: string, before: Before) {
  const config = await read(configPath);
  const projects = projectsOf(config);
  const entry = projects?.[key];
  const present = Boolean(entry);
  if (!config || !projects || !present) return;
  if (before.existed) {
    if (!isJsonObject(entry) || !('hasTrustDialogAccepted' in entry)) return;
    delete entry['hasTrustDialogAccepted'];
  } else Reflect.deleteProperty(projects, key);
  const tmp = `${configPath}.review-boss-${process.pid}.tmp`;
  const { mode } = await stat(configPath);
  await writeFile(tmp, JSON.stringify(config, null, 2), { mode: mode & 0o777 });
  await rename(tmp, configPath);
}
