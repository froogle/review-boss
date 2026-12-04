import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppOptions, buildApp } from './app';
import { type FakeGitHub, fakeGitHub } from './testing/fakeGitHub';
import { UpdateCheck, type UpdateStatus } from './update';

// GET /api/update through buildApp: the update check asks GitHub (a FakeGitHub: never the
// network) for the latest release, and `now` (a clock the tests move) drives its 24-hour cache.

let tmp: string;
let home: string;
let appDir: string;
let github: FakeGitHub;
let clock: Date;

const DAY_MS = 24 * 60 * 60 * 1000;
const release = (version: string) => ({
  version,
  url: `https://github.com/froogle/review-boss/releases/tag/v${version}`,
});

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-update-'));
  home = join(tmp, 'home');
  appDir = join(tmp, 'review-boss');
  mkdirSync(appDir);
  setCurrent('1.2.0');
  github = fakeGitHub();
  clock = new Date('2026-12-01T09:00:00.000Z');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const setCurrent = (version: string) =>
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'review-boss', version }));

const app = (over: Partial<AppOptions> = {}) =>
  buildApp({ home, roots: [], appDir, github, now: () => clock, ...over });

const getUpdate = async (a: ReturnType<typeof buildApp>) =>
  (await a.inject({ method: 'GET', url: '/api/update' })).json<UpdateStatus>();

const checks = () => github.calls.filter((c) => c.op === 'latestRelease').length;
const putSettings = (a: ReturnType<typeof buildApp>, payload: object) =>
  a.inject({ method: 'PUT', url: '/api/settings', payload });
const skip = (a: ReturnType<typeof buildApp>, payload: object) =>
  a.inject({ method: 'POST', url: '/api/update/skip', payload });

describe('GET /api/update', () => {
  it('reports a newer release as available', async () => {
    github.release = release('1.3.0');
    const a = app();

    expect(await getUpdate(a)).toEqual({
      current: '1.2.0',
      latest: release('1.3.0'),
      available: true,
      lastResult: null,
    });
    await a.close();
  });

  it('reports no update when there is no release', async () => {
    const a = app();

    expect(await getUpdate(a)).toEqual({
      current: '1.2.0',
      latest: null,
      available: false,
      lastResult: null,
    });
    await a.close();
  });

  it.each(['1.1.9', '1.2.0'])('reports no update when the latest release is %s', async (v) => {
    github.release = release(v);
    const a = app();

    expect(await getUpdate(a)).toEqual({
      current: '1.2.0',
      latest: release(v),
      available: false,
      lastResult: null,
    });
    await a.close();
  });

  it("reports no update when the running version isn't MAJOR.MINOR.PATCH", async () => {
    setCurrent('1.2.0-dev');
    github.release = release('9.0.0');
    const a = app();

    expect(await getUpdate(a)).toMatchObject({ current: '1.2.0-dev', available: false });
    await a.close();
  });

  it('ignores a failed check: logged once, no update reported', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    github.fail.latestRelease = new Error('gh: HTTP 401: Bad credentials');
    const a = app();

    const res = await a.inject({ method: 'GET', url: '/api/update' });

    expect(res.statusCode).toBe(200);
    expect(res.json<UpdateStatus>()).toEqual({
      current: '1.2.0',
      latest: null,
      available: false,
      lastResult: null,
    });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0])).toContain('Bad credentials');
    await a.close();
  });

  it('checks again only once the last check is 24 hours old', async () => {
    github.release = release('1.3.0');
    const a = app();
    await getUpdate(a);

    github.release = release('1.4.0');
    clock = new Date(clock.getTime() + DAY_MS - 60_000);
    expect((await getUpdate(a)).latest).toEqual(release('1.3.0'));
    expect(checks()).toBe(1);

    clock = new Date(clock.getTime() + 60_000);
    expect((await getUpdate(a)).latest).toEqual(release('1.4.0'));
    expect(checks()).toBe(2);
    await a.close();
  });

  it('keeps the last good result through a failed check, and retries on the next request', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    github.release = release('1.3.0');
    const a = app();
    await getUpdate(a);

    clock = new Date(clock.getTime() + DAY_MS);
    github.fail.latestRelease = new Error('gh: could not resolve host');
    expect(await getUpdate(a)).toMatchObject({ latest: release('1.3.0'), available: true });
    expect(checks()).toBe(2);

    delete github.fail.latestRelease;
    github.release = release('1.4.0');
    expect((await getUpdate(a)).latest).toEqual(release('1.4.0'));
    expect(checks()).toBe(3);
    await a.close();
  });

  it('runs one check at a time: a request during a check waits for it', async () => {
    const entered = vi.spyOn(UpdateCheck.prototype, 'status');
    // Hold the check open until both requests are in.
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    const fakeLatest = github.latestRelease.bind(github);
    github.latestRelease = async () => {
      const latest = await fakeLatest();
      await gate;
      return latest;
    };
    github.release = release('1.3.0');
    const a = app();

    const both = Promise.all([getUpdate(a), getUpdate(a)]);
    await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(2));
    expect(checks()).toBe(1);
    open();

    expect((await both).map((s) => s.available)).toEqual([true, true]);
    expect(checks()).toBe(1);
    await a.close();
  });

  it('counts the 24 hours from when a check started, however long it took', async () => {
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    const fakeLatest = github.latestRelease.bind(github);
    github.latestRelease = async () => {
      const latest = await fakeLatest();
      await gate;
      return latest;
    };
    github.release = release('1.3.0');
    const started = clock;
    const a = app();

    const first = getUpdate(a);
    await vi.waitFor(() => expect(checks()).toBe(1));
    clock = new Date(started.getTime() + 60 * 60_000); // the check takes an hour
    open();
    await first;

    clock = new Date(started.getTime() + DAY_MS);
    await getUpdate(a);
    expect(checks()).toBe(2);
    await a.close();
  });
});

describe('the update check at startup', () => {
  it('checks once the app is ready, before any request, when checkUpdatesOnStart is set', async () => {
    github.release = release('1.3.0');
    const a = app({ checkUpdatesOnStart: true });

    await a.ready();

    expect(checks()).toBe(1);
    expect((await getUpdate(a)).available).toBe(true);
    expect(checks()).toBe(1);
    await a.close();
  });

  it('makes no call at startup without it', async () => {
    const a = app();

    await a.ready();

    expect(checks()).toBe(0);
    await a.close();
  });
});

describe('turning update checks off', () => {
  it('hides a known release and asks GitHub no more', async () => {
    github.release = release('1.3.0');
    const a = app();
    expect((await getUpdate(a)).available).toBe(true); // a result is cached
    expect(checks()).toBe(1);

    await putSettings(a, { checkForUpdates: false });
    clock = new Date(clock.getTime() + DAY_MS); // the cache is stale: on, this would check

    expect(await getUpdate(a)).toEqual({
      current: '1.2.0',
      latest: null,
      available: false,
      lastResult: null,
    });
    expect(checks()).toBe(1);
    await a.close();
  });

  it('makes no call at startup', async () => {
    const before = app();
    await putSettings(before, { checkForUpdates: false });
    await before.close();
    const a = app({ checkUpdatesOnStart: true });

    await a.ready();

    expect(checks()).toBe(0);
    await a.close();
  });
});

describe('POST /api/update/skip', () => {
  it('hides that version, also on later requests', async () => {
    github.release = release('1.3.0');
    const a = app();
    await getUpdate(a);

    const res = await skip(a, { version: '1.3.0' });

    expect(res.statusCode).toBe(200);
    expect(res.json<UpdateStatus>()).toEqual({
      current: '1.2.0',
      latest: release('1.3.0'),
      available: false,
      lastResult: null,
    });
    expect((await getUpdate(a)).available).toBe(false);
    await a.close();
  });

  it('shows a newer release than the skipped one', async () => {
    github.release = release('1.3.0');
    const a = app();
    await skip(a, { version: '1.3.0' });

    github.release = release('1.4.0');
    clock = new Date(clock.getTime() + DAY_MS);

    expect(await getUpdate(a)).toMatchObject({ latest: release('1.4.0'), available: true });
    await a.close();
  });

  it('keeps the skip through a settings save and a restart', async () => {
    github.release = release('1.3.0');
    const a = app();
    await skip(a, { version: '1.3.0' });
    await putSettings(a, { theme: 'paper', checkForUpdates: true });
    await a.close();

    const restarted = app();
    expect((await getUpdate(restarted)).available).toBe(false);
    await restarted.close();
  });

  it.each([{}, { version: 'v1.3.0' }, { version: '1.3' }, { version: 130 }])(
    'rejects %j',
    async (payload) => {
      const a = app();

      expect((await skip(a, payload)).statusCode).toBe(400);
      await a.close();
    },
  );
});

describe('the last update result', () => {
  const resultFile = () => join(home, 'update-result.json');
  const writeResult = (text: string) => {
    mkdirSync(home, { recursive: true });
    writeFileSync(resultFile(), text);
  };
  // The launcher's own write_result function, run as the launcher runs it after an update.
  const writeResultFn = /^write_result\(\) \{\n[\s\S]*?^\}$/m.exec(
    readFileSync(fileURLToPath(new URL('../bin/review-boss', import.meta.url)), 'utf8'),
  )?.[0];
  const launcherWrites = (...args: string[]) => {
    mkdirSync(home, { recursive: true });
    const res = spawnSync('bash', [
      '-c',
      `${writeResultFn}\nwrite_result "$@"`,
      'bash',
      resultFile(),
      ...args,
    ]);
    expect(res.status).toBe(0);
  };
  const log = '/home/me/.review-boss "x"/update.log'; // a quote: the launcher's JSON escaping too

  it.each([
    ['a success', ['succeeded', '0.2.0'], { status: 'succeeded', version: '0.2.0', log: null }],
    [
      'a failure, with its log',
      ['failed', '0.2.0', log],
      { status: 'failed', version: '0.2.0', log },
    ],
    [
      'a failure with no target version',
      ['failed', '', log],
      { status: 'failed', version: '', log },
    ],
  ])('reports %s, as the launcher writes it, and deletes the file', async (_, args, expected) => {
    expect(writeResultFn).toBeDefined();
    launcherWrites(...args);
    const a = app();

    expect((await getUpdate(a)).lastResult).toEqual(expected);
    expect(existsSync(resultFile())).toBe(false);
    await a.close();
  });

  it('keeps it for the life of the process', async () => {
    writeResult('{"status":"succeeded","version":"0.2.0"}');
    const a = app();
    await getUpdate(a);

    expect((await getUpdate(a)).lastResult).toMatchObject({ status: 'succeeded' });
    await a.close();

    const restarted = app();
    expect((await getUpdate(restarted)).lastResult).toBeNull();
    await restarted.close();
  });

  it('is null, and nothing is logged, when there is no file', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const a = app();

    expect((await getUpdate(a)).lastResult).toBeNull();
    expect(logged).not.toHaveBeenCalled();
    await a.close();
  });

  it.each([
    'not json',
    '[]',
    '{"status":"ok","version":"0.2.0"}',
    '{"status":"succeeded","version":"v0.2.0"}',
    '{"status":"succeeded","version":""}',
    JSON.stringify({ status: 'succeeded', version: '0.2.0', log }),
    '{"status":"failed","version":"0.2.0"}',
    '{"status":"failed","version":"0.2.0","log":""}',
    JSON.stringify({ status: 'failed', version: 1, log }),
  ])('ignores, deletes and logs a malformed file: %s', async (text) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeResult(text);
    const a = app();

    const res = await a.inject({ method: 'GET', url: '/api/update' });

    expect(res.statusCode).toBe(200);
    expect(res.json<UpdateStatus>().lastResult).toBeNull();
    expect(existsSync(resultFile())).toBe(false);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0])).toContain('update-result.json');
    await a.close();
  });

  it('is reported with update checks off', async () => {
    writeResult('{"status":"succeeded","version":"0.2.0"}');
    const a = app();
    await putSettings(a, { checkForUpdates: false });

    expect(await getUpdate(a)).toMatchObject({ latest: null, lastResult: { status: 'succeeded' } });
    expect(checks()).toBe(0);
    await a.close();
  });
});
