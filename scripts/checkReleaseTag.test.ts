import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runGit } from '../server/testing/fixtures';

// scripts/checkReleaseTag.sh, run as a subprocess in a throwaway repo whose `origin` is a local
// bare repo: main is pushed there, so origin/main exists as it does in the release workflow's
// full-depth checkout.

const script = fileURLToPath(new URL('checkReleaseTag.sh', import.meta.url));

let tmp: string;
let repo: string;

// Commits package.json at `version` and tags the commit `tag` (annotated, as `npm version` does).
async function release(version: string, tag = `v${version}`) {
  writeFileSync(join(repo, 'package.json'), `{ "name": "review-boss", "version": "${version}" }\n`);
  await runGit(repo, 'add', '-A');
  await runGit(repo, 'commit', '--quiet', '-m', version);
  await runGit(repo, 'tag', '-a', tag, '-m', tag);
}

const pushMain = () => runGit(repo, 'push', '--quiet', 'origin', 'main');

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-release-tag-'));
  repo = join(tmp, 'repo');
  await runGit(tmp, 'init', '--quiet', '--bare', '-b', 'main', join(tmp, 'origin.git'));
  await runGit(tmp, 'init', '--quiet', '-b', 'main', repo);
  await runGit(repo, 'remote', 'add', 'origin', join(tmp, 'origin.git'));
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function check(tag: string) {
  const res = spawnSync(script, [tag], { cwd: repo, encoding: 'utf8' });
  return { status: res.status, output: res.stdout + res.stderr };
}

describe('checkReleaseTag.sh', () => {
  it('accepts vX.Y.Z matching package.json at the tag, on main, after main has moved on', async () => {
    await release('1.2.3');
    await release('1.2.4');
    await pushMain();

    const { status, output } = check('v1.2.3');

    expect(output).toContain('v1.2.3');
    expect(status).toBe(0);
  });

  it("refuses a tag that isn't v + the package.json version at the tag, naming both", async () => {
    await release('1.2.3', 'v1.2.4');
    await pushMain();

    const { status, output } = check('v1.2.4');

    expect(output).toContain('error: tag v1.2.4 does not match the package.json version 1.2.3');
    expect(status).not.toBe(0);
  });

  it.each(['1.2.3-rc.1', '1.2'])(
    'refuses version %s even when the tag matches: a release is vX.Y.Z, no prerelease suffix',
    async (version) => {
      await release(version);
      await pushMain();

      const { status, output } = check(`v${version}`);

      expect(output).toContain(`error: v${version} is not a release tag (vX.Y.Z)`);
      expect(status).not.toBe(0);
    },
  );

  it("refuses a tag whose commit isn't on origin/main", async () => {
    await release('1.2.3');
    await pushMain();
    await runGit(repo, 'checkout', '--quiet', '-b', 'side');
    await release('1.3.0');

    const { status, output } = check('v1.3.0');

    expect(output).toContain('error: v1.3.0 is not on origin/main');
    expect(status).not.toBe(0);
  });

  it('refuses a tag that does not exist', async () => {
    await release('1.2.3');
    await pushMain();

    const { status, output } = check('v9.9.9');

    expect(output).toContain('error: no such tag: v9.9.9');
    expect(status).not.toBe(0);
  });

  it("says so when origin/main hasn't been fetched", async () => {
    await release('1.2.3');

    const { status, output } = check('v1.2.3');

    expect(output).toContain("error: origin/main hasn't been fetched");
    expect(status).not.toBe(0);
  });
});
