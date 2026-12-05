import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runGit } from '../server/testing/fixtures';

// scripts/update.sh, run as a subprocess in a throwaway clone of a local "origin" with release
// tags. gh and npm are stubs on PATH, vite a stub at node_modules/.bin/vite (the script calls it
// by path, as install.sh does). The script acts on its own checkout, so each tag commits a copy
// of this tree's update.sh and the test runs the clone's copy: never the real checkout.

const script = fileURLToPath(new URL('update.sh', import.meta.url));

let tmp: string;
let origin: string;
let seed: string;
let clone: string;
let rbHome: string;
let stubLog: string;

const executable = (path: string, body: string) => {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
};

async function tag(version: string) {
  writeFileSync(join(seed, 'VERSION'), `${version}\n`);
  await runGit(seed, 'add', '-A');
  await runGit(seed, 'commit', '-m', version);
  await runGit(seed, 'tag', version);
  await runGit(seed, 'push', '--quiet', origin, 'main', '--tags');
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-update-'));
  origin = join(tmp, 'origin.git');
  seed = join(tmp, 'seed');
  clone = join(tmp, 'clone');
  rbHome = join(tmp, 'rb-home');
  stubLog = join(tmp, 'stub.log');

  await runGit(tmp, 'init', '--quiet', '--bare', '-b', 'main', origin);
  mkdirSync(join(seed, 'scripts'), { recursive: true });
  await runGit(seed, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(seed, '.gitignore'), 'node_modules/\nweb/dist/\n');
  writeFileSync(join(seed, 'package.json'), '{ "name": "review-boss" }\n');
  copyFileSync(script, join(seed, 'scripts', 'update.sh'));
  chmodSync(join(seed, 'scripts', 'update.sh'), 0o755);
  await tag('v0.1.0');
  await tag('v0.2.0');
  await runGit(tmp, 'clone', '--quiet', origin, clone);
  await runGit(clone, 'checkout', '--quiet', '--detach', 'v0.1.0');
  // A tag the clone hasn't fetched yet, with no release.
  await tag('v0.3.0');

  const stubs = join(tmp, 'stubs');
  mkdirSync(stubs);
  const modules = join(tmp, 'modules'); // what the npm stub installs
  // Each stub counts its calls in tmp: anything in the clone would make the tree dirty.
  const count = (name: string) => {
    const file = join(tmp, name + '.count');
    return `n=$(cat "${file}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${file}"\n`;
  };
  executable(
    join(stubs, 'gh'),
    '#!/bin/sh\necho "gh $*" >> "$STUB_LOG"\n[ -n "$STUB_RELEASE" ] || { echo "release not found" >&2; exit 1; }\necho "$STUB_RELEASE"\n',
  );
  // Like the real npm ci: it empties node_modules first, then installs (a copy of the template in
  // tmp, with a marker naming the call) or fails, leaving node_modules empty.
  executable(
    join(stubs, 'npm'),
    `#!/bin/sh\necho "npm $*" >> "$STUB_LOG"\n${count('npm')}` +
      'rm -rf node_modules && mkdir node_modules\necho "added 0 packages"\n' +
      '[ "${STUB_NPM_EXIT:-0}" = 0 ] || exit "$STUB_NPM_EXIT"\n' +
      `cp -R "${modules}/." node_modules/ && echo "npm ci #$n" > node_modules/.marker\n`,
  );
  mkdirSync(join(modules, '.bin'), { recursive: true });
  executable(
    join(modules, '.bin', 'vite'),
    `#!/bin/sh\necho "vite $*" >> "$STUB_LOG"\n${count('vite')}` +
      'if [ "$n" = "${STUB_VITE_FAIL_AT:-0}" ]; then echo "vite stub failure" >&2; exit 1; fi\n' +
      'mkdir -p web/dist && echo built > web/dist/index.html\n',
  );
  cpSync(modules, join(clone, 'node_modules'), { recursive: true });
  writeFileSync(join(clone, 'node_modules', '.marker'), 'original\n');
  writeFileSync(join(tmp, 'gitconfig'), '');
  writeFileSync(stubLog, '');
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function update({ args = [], env = {} }: { args?: string[]; env?: Record<string, string> } = {}) {
  const res = spawnSync(join(clone, 'scripts', 'update.sh'), args, {
    cwd: tmp,
    encoding: 'utf8',
    env: {
      PATH: `${join(tmp, 'stubs')}:${process.env['PATH'] ?? ''}`,
      HOME: join(tmp, 'home'),
      REVIEW_BOSS_HOME: rbHome,
      GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      STUB_LOG: stubLog,
      STUB_RELEASE: 'v0.2.0',
      ...env,
    },
  });
  return { status: res.status, output: `${res.stdout}${res.stderr}` };
}

const stubCalls = () => readFileSync(stubLog, 'utf8').trim().split('\n').filter(Boolean);
const headTag = () => runGit(clone, 'describe', '--exact-match', '--tags', 'HEAD');
const updateLog = () => readFileSync(join(rbHome, 'update.log'), 'utf8');
// Which install a node_modules came from (see the npm stub), or null when there is none.
const marker = (dir = 'node_modules') => {
  const file = join(clone, dir, '.marker');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
};
const leftovers = () =>
  ['.update-backup', '.update-trash'].filter((d) => existsSync(join(clone, d)));
const porcelain = () => runGit(clone, 'status', '--porcelain');

describe('scripts/update.sh', () => {
  it('moves to the latest release from gh, not the newest tag, then installs and builds', async () => {
    const { status } = update();

    expect(status).toBe(0);
    expect(await headTag()).toBe('v0.2.0');
    expect(stubCalls()).toEqual([
      'gh release view --repo github.com/froogle/review-boss --json tagName --jq .tagName',
      'npm ci --no-audit --no-fund',
      'vite build --logLevel warn',
    ]);
    expect(marker()).toBe('npm ci #1');
    expect(leftovers()).toEqual([]);
    expect(await porcelain()).toBe('');
  });

  it('asks github.com for the latest release even when GH_HOST names another host', async () => {
    const { status } = update({ env: { GH_HOST: 'ghe.example.invalid' } });

    expect(status).toBe(0);
    expect(stubCalls()[0]).toBe(
      'gh release view --repo github.com/froogle/review-boss --json tagName --jq .tagName',
    );
  });

  it('honours an explicit tag, fetching it first, without asking gh', async () => {
    const { status } = update({ args: ['v0.3.0'] });

    expect(status).toBe(0);
    expect(await headTag()).toBe('v0.3.0');
    expect(stubCalls().some((c) => c.startsWith('gh '))).toBe(false);
  });

  it('refuses a dirty checkout, untracked files included, before changing anything', async () => {
    writeFileSync(join(clone, 'notes.txt'), 'mine\n');

    const { status, output } = update();

    expect(status).not.toBe(0);
    expect(output).toContain('has uncommitted or untracked changes');
    expect(await headTag()).toBe('v0.1.0');
    expect(stubCalls()).toEqual([]);
  });

  it('exits non-zero when npm ci fails, without building', async () => {
    const { status } = update({ env: { STUB_NPM_EXIT: '1' } });

    expect(status).not.toBe(0);
    expect(stubCalls().some((c) => c.startsWith('vite '))).toBe(false);
  });

  it('a failed install leaves the previous dependencies set aside, and the tree clean', async () => {
    const { status } = update({ env: { STUB_NPM_EXIT: '1' } });

    expect(status).not.toBe(0);
    expect(await headTag()).toBe('v0.2.0'); // going back is the launcher's job
    expect(marker('.update-backup/node_modules')).toBe('original');
    expect(await porcelain()).toBe('');
  });

  it('a failed build also leaves the previous dependencies set aside', async () => {
    const { status } = update({ env: { STUB_VITE_FAIL_AT: '1' } });

    expect(status).not.toBe(0);
    expect(await headTag()).toBe('v0.2.0');
    expect(marker()).toBe('npm ci #1');
    expect(marker('.update-backup/node_modules')).toBe('original');
    expect(await porcelain()).toBe('');
  });

  it('the next update clears what an unfinished one left behind', async () => {
    update({ env: { STUB_NPM_EXIT: '1' } }); // leaves .update-backup
    mkdirSync(join(clone, '.update-trash', 'node_modules'), { recursive: true });
    writeFileSync(join(clone, '.update-trash', 'node_modules', 'x'), '');

    const { status } = update({ args: ['v0.3.0'] });

    expect(status).toBe(0);
    expect(await headTag()).toBe('v0.3.0');
    expect(marker()).toBe('npm ci #2');
    expect(leftovers()).toEqual([]);
  });

  // The launcher goes back (and restores) only when HEAD moved, so a copy made without moving
  // it would never be put back.
  it('sets nothing aside when the release is already checked out', async () => {
    const { status } = update({ args: ['v0.1.0'], env: { STUB_NPM_EXIT: '1' } });

    expect(status).not.toBe(0);
    expect(await headTag()).toBe('v0.1.0');
    expect(leftovers()).toEqual([]);
  });

  it('exits non-zero when gh has no latest release', async () => {
    const { status, output } = update({ env: { STUB_RELEASE: '' } });

    expect(status).not.toBe(0);
    expect(output).toContain('release not found');
    expect(await headTag()).toBe('v0.1.0');
  });

  it.each([['--force'], ['v1.2'], ['main']])('refuses %s as a tag', async (arg) => {
    const { status, output } = update({ args: [arg] });

    expect(status).not.toBe(0);
    expect(output).toContain(`not a release tag: ${arg}`);
    expect(await headTag()).toBe('v0.1.0');
  });

  it('exits non-zero for a tag that does not exist', async () => {
    const { status, output } = update({ args: ['v9.9.9'] });

    expect(status).not.toBe(0);
    expect(output).toContain('no such tag: v9.9.9');
    expect(await headTag()).toBe('v0.1.0');
  });

  it('writes its output to update.log in the review-boss home, this run only', async () => {
    update({ args: ['v0.3.0'] });
    const { output } = update({ args: ['v0.2.0'] });

    const log = updateLog();
    expect(log).toBe(output);
    expect(log).toContain('v0.2.0');
    expect(log).toContain('added 0 packages');
    expect(log).not.toContain('v0.3.0');
  });
});
