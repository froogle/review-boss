import { spawn, spawnSync } from 'node:child_process';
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

// bin/review-boss, run as a subprocess in a throwaway clone of a local "origin" with release
// tags v0.1.0 and v0.2.0 (the clone starts at v0.1.0). Both tags hold this tree's launcher and
// update.sh, so the clone runs the working-tree scripts, never the real checkout. The server is
// a stub tsx at <clone>/node_modules/.bin/tsx (the launcher calls it by path) that exits
// STUB_FIRST_EXIT (default 75: "apply the update") the first time and 0 after; vite is a stub
// there too; npm and gh are stubs on PATH. All stub state lives in tmp: anything in the clone
// would make update.sh refuse the tree as dirty.

const launcher = fileURLToPath(new URL('../bin/review-boss', import.meta.url));
const updateScript = fileURLToPath(new URL('update.sh', import.meta.url));

let tmp: string;
let clone: string;
let rbHome: string;
let stubLog: string;

const executable = (path: string, body: string) => {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
};

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-launcher-'));
  const origin = join(tmp, 'origin.git');
  const seed = join(tmp, 'seed');
  clone = join(tmp, 'clone');
  // A quote in the home path: every result assertion also checks the JSON escaping.
  rbHome = join(tmp, 'rb "home"');
  stubLog = join(tmp, 'stub.log');

  await runGit(tmp, 'init', '--quiet', '--bare', '-b', 'main', origin);
  for (const dir of ['bin', 'scripts', 'web', 'shared'])
    mkdirSync(join(seed, dir), { recursive: true });
  await runGit(seed, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(seed, '.gitignore'), 'node_modules/\nweb/dist/\n');
  writeFileSync(join(seed, 'package.json'), '{ "name": "review-boss" }\n');
  // Real paths for the launcher's rebuild check (`find web shared vite.config.ts package-lock.json`).
  for (const file of ['web/.keep', 'shared/.keep', 'vite.config.ts', 'package-lock.json'])
    writeFileSync(join(seed, file), '');
  copyFileSync(launcher, join(seed, 'bin', 'review-boss'));
  chmodSync(join(seed, 'bin', 'review-boss'), 0o755);
  copyFileSync(updateScript, join(seed, 'scripts', 'update.sh'));
  chmodSync(join(seed, 'scripts', 'update.sh'), 0o755);
  for (const version of ['v0.1.0', 'v0.2.0']) {
    writeFileSync(join(seed, 'VERSION'), `${version}\n`);
    await runGit(seed, 'add', '-A');
    await runGit(seed, 'commit', '-m', version);
    await runGit(seed, 'tag', version);
  }
  await runGit(seed, 'push', '--quiet', origin, 'main', '--tags');
  await runGit(tmp, 'clone', '--quiet', origin, clone);
  await runGit(clone, 'checkout', '--quiet', '--detach', 'v0.1.0');

  const stubs = join(tmp, 'stubs');
  mkdirSync(stubs);
  // Each stub counts its calls in tmp, logs them, and fails or sleeps as the test asks.
  const count = (name: string) => {
    const file = join(tmp, name + '.count');
    return `n=$(cat "${file}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${file}"\n`;
  };
  executable(join(stubs, 'gh'), '#!/bin/sh\necho "gh $*" >> "$STUB_LOG"\nexit 1\n');
  // Like the real npm ci: it empties node_modules first, then installs (a copy of the template in
  // tmp, with a marker naming the call) or fails, leaving node_modules empty.
  const modules = join(tmp, 'modules');
  executable(
    join(stubs, 'npm'),
    `#!/bin/sh\necho "npm $*" >> "$STUB_LOG"\n${count('npm')}` +
      'rm -rf node_modules && mkdir node_modules\n' +
      '[ "$n" = 1 ] && [ -n "$STUB_NPM_SLEEP" ] && sleep "$STUB_NPM_SLEEP"\n' +
      'if [ "$n" -le "${STUB_NPM_FAILS:-0}" ]; then echo "npm ERR! stub failure" >&2; exit 1; fi\n' +
      'echo "added 0 packages"\n' +
      `cp -R "${modules}/." node_modules/ && echo "npm ci #$n" > node_modules/.marker\n`,
  );
  const bin = join(modules, '.bin');
  mkdirSync(bin, { recursive: true });
  executable(
    join(bin, 'tsx'),
    `#!/bin/sh\necho "tsx $* launcher=$REVIEW_BOSS_LAUNCHER" >> "$STUB_LOG"\n${count('tsx')}` +
      // On call STUB_SIG_CALL the server is a Node process, like the real one: a Node signal
      // handler works even though bash starts a background job with SIGINT ignored.
      '[ "$n" = "${STUB_SIG_CALL:-0}" ] && exec node "$STUB_SERVER_JS"\n' +
      // STUB_FIRST_RM_MODULES: the install was already broken, so there is nothing to set aside.
      '[ "$n" = 1 ] && [ -n "$STUB_FIRST_RM_MODULES" ] && rm -rf node_modules\n' +
      'if [ "$n" = 1 ]; then exit "${STUB_FIRST_EXIT:-75}"; fi\n',
  );
  // That server logs each INT/TERM, exits STUB_SIG_EXIT after STUB_SIG_DELAY s, and exits 1 on
  // a second signal.
  writeFileSync(
    join(tmp, 'server.js'),
    `const fs = require('node:fs'); const log = (s) => fs.appendFileSync(process.env.STUB_LOG, s + '\\n');
let got = 0;
const on = (sig) => { got++; log('server got ' + sig + ' #' + got); if (got >= 2) process.exit(1);
  setTimeout(() => process.exit(Number(process.env.STUB_SIG_EXIT ?? 0)), Number(process.env.STUB_SIG_DELAY ?? 0.6) * 1000); };
process.on('SIGINT', () => on('INT')); process.on('SIGTERM', () => on('TERM'));
log('server started'); setInterval(() => {}, 1000);\n`,
  );
  executable(
    join(bin, 'vite'),
    `#!/bin/sh\necho "vite $*" >> "$STUB_LOG"\n${count('vite')}` +
      'if [ "$n" = "${STUB_VITE_FAIL_AT:-0}" ]; then echo "vite stub failure" >&2; exit 1; fi\n' +
      'mkdir -p web/dist && echo built > web/dist/index.html\n',
  );
  cpSync(modules, join(clone, 'node_modules'), { recursive: true });
  writeFileSync(join(clone, 'node_modules', '.marker'), 'original\n');
  writeFileSync(join(tmp, 'gitconfig'), '');
  writeFileSync(stubLog, '');
  mkdirSync(rbHome);
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const env = (over: Record<string, string> = {}) => ({
  PATH: `${join(tmp, 'stubs')}:${process.env['PATH'] ?? ''}`,
  HOME: join(tmp, 'home'),
  REVIEW_BOSS_HOME: rbHome,
  GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  STUB_LOG: stubLog,
  STUB_SERVER_JS: join(tmp, 'server.js'),
  ...over,
});

function launch({
  args = ['--port', '4567'],
  env: over = {},
}: { args?: string[]; env?: Record<string, string> } = {}) {
  const res = spawnSync(join(clone, 'bin', 'review-boss'), args, {
    cwd: tmp,
    encoding: 'utf8',
    env: env(over),
    timeout: 20_000, // a looping launcher fails the test instead of hanging the suite
  });
  expect(res.error).toBeUndefined();
  return { status: res.status, output: `${res.stdout}${res.stderr}` };
}

const setTarget = (target: string) => writeFileSync(join(rbHome, 'update-target'), `${target}\n`);
const stubCalls = () => readFileSync(stubLog, 'utf8').trim().split('\n').filter(Boolean);
const headTag = () => runGit(clone, 'describe', '--exact-match', '--tags', 'HEAD');
const result = (): unknown => JSON.parse(readFileSync(join(rbHome, 'update-result.json'), 'utf8'));
const updateLog = () => readFileSync(join(rbHome, 'update.log'), 'utf8');
// Which install node_modules came from (see the npm stub), or null when there is none.
const marker = () => {
  const file = join(clone, 'node_modules', '.marker');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
};
const leftovers = () =>
  ['.update-backup', '.update-trash'].filter((d) => existsSync(join(clone, d)));
const porcelain = () => runGit(clone, 'status', '--porcelain');

// The launcher started from Node, so it begins with SIGINT at its default (a bash `&` would start
// it with SIGINT ignored, and its trap would prove nothing). `detached` makes it lead its own
// process group, as a terminal's foreground job does.
function launchAsync(over: Record<string, string> = {}) {
  const child = spawn(join(clone, 'bin', 'review-boss'), ['--port', '4567'], {
    cwd: tmp,
    env: env(over),
    detached: true,
    stdio: 'ignore',
  });
  const done = new Promise<{ code: number | null; signal: string | null }>((res) =>
    child.on('exit', (code, signal) => res({ code, signal })),
  );
  return { child, done };
}
async function until(pred: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timeout; log:\n' + stubCalls().join('\n'));
    await new Promise((r) => setTimeout(r, 25));
  }
}
const has = (s: string) => () => stubCalls().some((l) => l.includes(s));
const gotCount = (sig: string) =>
  stubCalls().filter((l) => l.startsWith(`server got ${sig}`)).length;

describe('bin/review-boss: the update loop', () => {
  it('on exit 75 applies the update, records success and restarts with --no-open', async () => {
    setTarget('v0.2.0');

    const { status } = launch();

    expect(status).toBe(0);
    expect(await headTag()).toBe('v0.2.0');
    expect(result()).toEqual({ status: 'succeeded', version: '0.2.0' });
    expect(existsSync(join(rbHome, 'update-target'))).toBe(false);
    expect(stubCalls()).toEqual([
      'vite build --logLevel warn',
      'tsx server/main.ts --port 4567 launcher=1',
      'npm ci --no-audit --no-fund',
      'vite build --logLevel warn',
      'tsx server/main.ts --port 4567 --no-open launcher=1',
    ]);
    expect(marker()).toBe('npm ci #1');
    expect(leftovers()).toEqual([]);
    expect(await porcelain()).toBe('');
  });

  it('rolls back to the previous release when update.sh fails after moving HEAD', async () => {
    setTarget('v0.2.0');

    const { status } = launch({ env: { STUB_NPM_FAILS: '1' } });

    expect(status).toBe(0);
    expect(await headTag()).toBe('v0.1.0');
    expect(result()).toEqual({
      status: 'failed',
      version: '0.2.0',
      log: join(rbHome, 'update.log'),
    });
    // update.sh's own output, then the rollback's, in the one log.
    expect(updateLog()).toMatch(
      /Updating to v0\.2\.0[\s\S]*npm ERR! stub failure[\s\S]*Restoring the previous dependencies/,
    );
    // One npm call, and it failed (offline, cold cache): going back needs no network. The
    // restarted server runs from the dependencies update.sh set aside, not from a reinstall.
    expect(stubCalls()).toEqual([
      'vite build --logLevel warn',
      'tsx server/main.ts --port 4567 launcher=1',
      'npm ci --no-audit --no-fund',
      'vite build --logLevel warn',
      'tsx server/main.ts --port 4567 --no-open launcher=1',
    ]);
    expect(marker()).toBe('original');
    expect(leftovers()).toEqual([]);
    expect(await porcelain()).toBe('');
  });

  it('goes back without npm when the build fails after a successful install', async () => {
    setTarget('v0.2.0');

    // vite call 1 is the startup build, call 2 update.sh's.
    const { status } = launch({ env: { STUB_VITE_FAIL_AT: '2' } });

    expect(status).toBe(0);
    expect(await headTag()).toBe('v0.1.0');
    expect(result()).toMatchObject({ status: 'failed', version: '0.2.0' });
    expect(stubCalls().filter((c) => c.startsWith('npm '))).toHaveLength(1);
    expect(marker()).toBe('original');
    expect(stubCalls().at(-1)).toBe('tsx server/main.ts --port 4567 --no-open launcher=1');
    expect(leftovers()).toEqual([]);
  });

  it('falls back to npm ci when there was nothing to set aside', async () => {
    setTarget('v0.2.0');

    const { status } = launch({ env: { STUB_FIRST_RM_MODULES: '1', STUB_NPM_FAILS: '1' } });

    expect(status).toBe(0);
    expect(await headTag()).toBe('v0.1.0');
    expect(result()).toMatchObject({ status: 'failed', version: '0.2.0' });
    expect(stubCalls().filter((c) => c.startsWith('npm '))).toEqual([
      'npm ci --no-audit --no-fund',
      'npm ci --no-audit --no-fund',
    ]);
    expect(marker()).toBe('npm ci #2');
    expect(stubCalls().at(-1)).toBe('tsx server/main.ts --port 4567 --no-open launcher=1');
  });

  it('never restores a copy left by an earlier update', async () => {
    setTarget('v0.2.0');
    mkdirSync(join(clone, '.update-backup', 'node_modules'), { recursive: true });
    writeFileSync(join(clone, '.update-backup', 'node_modules', '.marker'), 'stale\n');

    const { status } = launch({ env: { STUB_NPM_FAILS: '1' } });

    expect(status).toBe(0);
    expect(await headTag()).toBe('v0.1.0');
    expect(marker()).toBe('original');
    expect(leftovers()).toEqual([]);
  });

  it("doesn't reinstall when update.sh failed before moving HEAD", async () => {
    setTarget('v9.9.9'); // a release tag in form, but no such tag

    const { status } = launch();

    expect(status).toBe(0);
    expect(await headTag()).toBe('v0.1.0');
    expect(result()).toEqual({
      status: 'failed',
      version: '9.9.9',
      log: join(rbHome, 'update.log'),
    });
    expect(updateLog()).toContain('no such tag: v9.9.9');
    expect(stubCalls()).toEqual([
      'vite build --logLevel warn',
      'tsx server/main.ts --port 4567 launcher=1',
      'tsx server/main.ts --port 4567 --no-open launcher=1',
    ]);
    expect(marker()).toBe('original');
  });

  it('stops, pointing at the log, when going back fails too', () => {
    setTarget('v0.2.0');

    // update.sh's install fails, then the rollback's build (vite call 1 is the startup build).
    const { status, output } = launch({ env: { STUB_NPM_FAILS: '1', STUB_VITE_FAIL_AT: '2' } });

    expect(status).not.toBe(0);
    expect(output).toContain(`see ${join(rbHome, 'update.log')}`);
    expect(stubCalls().filter((c) => c.startsWith('tsx'))).toHaveLength(1);
    expect(existsSync(join(rbHome, 'update-result.json'))).toBe(false);
  });

  it.each([
    ['missing', null],
    ['not a release tag', 'main'],
  ])('records a failure and restarts as it was when update-target is %s', async (_, target) => {
    if (target !== null) setTarget(target);

    const { status } = launch();

    expect(status).toBe(0);
    expect(await headTag()).toBe('v0.1.0');
    expect(result()).toEqual({ status: 'failed', version: '', log: join(rbHome, 'update.log') });
    expect(updateLog()).toContain('invalid update target');
    expect(existsSync(join(rbHome, 'update-target'))).toBe(false);
    expect(stubCalls()).toEqual([
      'vite build --logLevel warn',
      'tsx server/main.ts --port 4567 launcher=1',
      'tsx server/main.ts --port 4567 --no-open launcher=1',
    ]);
  });

  it('passes any other exit code straight through', async () => {
    setTarget('v0.2.0');

    const { status } = launch({ env: { STUB_FIRST_EXIT: '3' } });

    expect(status).toBe(3);
    expect(await headTag()).toBe('v0.1.0');
    expect(stubCalls()).toEqual([
      'vite build --logLevel warn',
      'tsx server/main.ts --port 4567 launcher=1',
    ]);
    expect(existsSync(join(rbHome, 'update-result.json'))).toBe(false);
  });
});

describe('bin/review-boss: behaviour without an update', () => {
  // The UI is built and newer than its sources, as after a first start.
  const built = () => {
    mkdirSync(join(clone, 'web', 'dist'), { recursive: true });
    writeFileSync(join(clone, 'web', 'dist', 'index.html'), 'built\n');
  };

  it('passes --help to the server without building', () => {
    const { status } = launch({ args: ['--help'], env: { STUB_FIRST_EXIT: '0' } });

    expect(status).toBe(0);
    expect(stubCalls()).toEqual(['tsx server/main.ts --help launcher=1']);
  });

  it('skips the build when the UI is up to date, and --rebuild forces it without passing it on', () => {
    built();
    launch({ env: { STUB_FIRST_EXIT: '0' } });
    expect(stubCalls()).toEqual(['tsx server/main.ts --port 4567 launcher=1']);

    writeFileSync(stubLog, '');
    launch({ args: ['--rebuild', '--port', '4567'], env: { STUB_FIRST_EXIT: '0' } });
    expect(stubCalls()).toEqual([
      'vite build --logLevel warn',
      'tsx server/main.ts --port 4567 launcher=1',
    ]);
  });

  it('stops with the install hint when dependencies are missing', () => {
    rmSync(join(clone, 'node_modules', '.bin', 'tsx'));

    const { status, output } = launch();

    expect(status).toBe(1);
    expect(output).toContain('dependencies missing');
    expect(output).toContain('run scripts/install.sh');
  });
});

describe('bin/review-boss: signals', () => {
  it('forwards SIGTERM to the server and returns its exit code', async () => {
    const l = launchAsync({ STUB_SIG_CALL: '1' });
    await until(has('server started'));

    process.kill(l.child.pid ?? 0, 'SIGTERM');

    expect((await l.done).code).toBe(0);
    expect(gotCount('TERM')).toBe(1);
  });

  it('on Ctrl-C during an update, goes back to the previous release and restarts', async () => {
    setTarget('v0.2.0');
    const l = launchAsync({ STUB_NPM_SLEEP: '3' });
    await until(has('npm ci --no-audit --no-fund')); // update.sh's install, after its checkout

    process.kill(-(l.child.pid ?? 0), 'SIGINT'); // the whole process group, as a terminal sends it

    expect((await l.done).code).toBe(0);
    expect(await headTag()).toBe('v0.1.0');
    expect(result()).toMatchObject({ status: 'failed', version: '0.2.0' });
    expect(stubCalls().at(-1)).toBe('tsx server/main.ts --port 4567 --no-open launcher=1');
    expect(marker()).toBe('original');
  });

  it("on Ctrl-C while the server runs, the server gets it once and its exit code is the launcher's", async () => {
    const l = launchAsync({ STUB_SIG_CALL: '1' });
    await until(has('server started'));
    process.kill(-(l.child.pid ?? 0), 'SIGINT');
    const r = await l.done;
    expect(gotCount('INT')).toBe(1);
    expect(r).toEqual({ code: 0, signal: null });
  }, 20_000);

  it('keeps waiting for the server through a second signal while it shuts down', async () => {
    const l = launchAsync({ STUB_SIG_CALL: '1', STUB_SIG_EXIT: '7', STUB_SIG_DELAY: '2' });
    await until(has('server started'));
    process.kill(l.child.pid ?? 0, 'SIGTERM');
    await until(has('server got TERM'));
    await new Promise((r) => setTimeout(r, 400));
    process.kill(l.child.pid ?? 0, 'SIGINT'); // launcher only: trapped no-op, not forwarded
    const r = await l.done;
    expect(r.code).toBe(7);
    expect(gotCount('INT')).toBe(0);
  }, 30_000);
});
