import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Exec } from '../exec';
import { parseJsonObject } from '../json';
import { trustLedger } from './claudeTrust';

// `git rev-parse --git-common-dir` in any worktree: the main repo /repo.
const exec: Exec = async () => ({ stdout: '/repo/.git\n', stderr: '' });

function claudeJson(projects: object) {
  const path = join(mkdtempSync(join(tmpdir(), 'rb-trust-')), '.claude.json');
  writeFileSync(path, JSON.stringify({ projects }));
  const read = () => parseJsonObject(readFileSync(path, 'utf8'));
  // What claude does on "Yes, I trust this folder".
  const trust = () =>
    writeFileSync(
      path,
      JSON.stringify({ projects: { '/repo': { hasTrustDialogAccepted: true } } }),
    );
  return { path, read, trust };
}

describe('trustLedger', () => {
  it('takes a snapshot only after the previous give-back has finished writing', async () => {
    const config = claudeJson({});
    const ledger = trustLedger(exec, config.path);
    const first = await ledger.acquire('/work/pr-1');
    config.trust();

    // Not awaited: the next acquire must not see the trust the first run is giving back.
    const released = first.release();
    const second = await ledger.acquire('/work/pr-2');
    await released;

    expect(second.record.before).toEqual({ existed: false, trusted: false });
    expect(config.read()).toEqual({ projects: {} });
  });

  it('shares one snapshot between runs in the same repo and gives the trust back after the last', async () => {
    const config = claudeJson({});
    const ledger = trustLedger(exec, config.path);
    const [a, b] = await Promise.all([ledger.acquire('/work/pr-1'), ledger.acquire('/work/pr-2')]);
    config.trust();

    await a.release();
    expect(config.read()).toEqual({ projects: { '/repo': { hasTrustDialogAccepted: true } } });
    await b.release();
    expect(config.read()).toEqual({ projects: {} });
  });
});
