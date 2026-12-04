import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppOptions, buildApp } from './app';
import { type FakeGitHub, fakeGitHub } from './testing/fakeGitHub';
import type { UpdateStatus } from './update';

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

describe('GET /api/update', () => {
  it('reports a newer release as available', async () => {
    github.release = release('1.3.0');
    const a = app();

    expect(await getUpdate(a)).toEqual({
      current: '1.2.0',
      latest: release('1.3.0'),
      available: true,
    });
    await a.close();
  });

  it('reports no update when there is no release', async () => {
    const a = app();

    expect(await getUpdate(a)).toEqual({ current: '1.2.0', latest: null, available: false });
    await a.close();
  });

  it.each(['1.1.9', '1.2.0'])('reports no update when the latest release is %s', async (v) => {
    github.release = release(v);
    const a = app();

    expect(await getUpdate(a)).toEqual({ current: '1.2.0', latest: release(v), available: false });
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
    expect(res.json<UpdateStatus>()).toEqual({ current: '1.2.0', latest: null, available: false });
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
    await vi.waitFor(() => expect(checks()).toBe(1));
    open();

    expect((await both).map((s) => s.available)).toEqual([true, true]);
    expect(checks()).toBe(1);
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
