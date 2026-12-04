import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from './app';
import type { Repo } from './repos';
import type { SettingsResponse } from './settings';

let tmp: string;
let home: string;
let root: string;
let appDir: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'review-boss-settings-'));
  home = join(tmp, 'home', '.review-boss');
  root = join(tmp, 'develops');
  mkdirSync(root, { recursive: true });
  // The review-boss checkout the server runs from: its package.json holds the version.
  appDir = join(tmp, 'review-boss');
  mkdirSync(appDir);
  writePackageJson({ name: 'review-boss', version: '1.2.3' });
});

const writePackageJson = (json: object) =>
  writeFileSync(join(appDir, 'package.json'), JSON.stringify(json));

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const makeRepo = (path: string) => mkdirSync(join(path, '.git'), { recursive: true });

type App = ReturnType<typeof buildApp>;
const getSettings = async (app: App) =>
  (await app.inject({ method: 'GET', url: '/api/settings' })).json<SettingsResponse>();
const put = (app: App, payload: object) =>
  app.inject({ method: 'PUT', url: '/api/settings', payload });
const repoPaths = async (app: App) =>
  (await app.inject({ method: 'GET', url: '/api/repos' })).json<Repo[]>().map((r) => r.path);

describe('GET /api/settings', () => {
  it('starts from the defaults, with roots from the server options (REVIEW_BOSS_ROOTS)', async () => {
    const app = buildApp({ home, roots: [root], appDir });
    expect(await getSettings(app)).toEqual({
      theme: 'navy',
      fontScale: 1,
      roots: [root],
      scanDepth: 3,
      checkForUpdates: true,
      version: '1.2.3',
    });
    await app.close();
  });

  it.each([
    ['no version', { name: 'review-boss' }],
    ['a version that is not a string', { name: 'review-boss', version: 1 }],
    ['not an object', ['1.2.3']],
  ])('fails when package.json has %s', async (_, json) => {
    writePackageJson(json);
    const app = buildApp({ home, roots: [root], appDir });
    const res = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(res.statusCode).toBe(500);
    expect(res.json<{ message: string }>().message).toBe(
      `No version in ${join(appDir, 'package.json')}`,
    );
    await app.close();
  });
});

describe('PUT /api/settings', () => {
  it('saves a partial update and keeps it across restarts', async () => {
    const app = buildApp({ home, roots: [root], appDir });
    const res = await put(app, { theme: 'paper', fontScale: 1.2 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      theme: 'paper',
      fontScale: 1.2,
      roots: [root],
      scanDepth: 3,
      checkForUpdates: true,
      version: '1.2.3',
    });
    await app.close();

    const restarted = buildApp({ home, roots: [root], appDir });
    expect(await getSettings(restarted)).toMatchObject({ theme: 'paper', fontScale: 1.2 });
    await restarted.close();
  });

  it('turns update checks off and keeps it across restarts', async () => {
    const app = buildApp({ home, roots: [root], appDir });
    const res = await put(app, { checkForUpdates: false });
    expect(res.json()).toMatchObject({ checkForUpdates: false, theme: 'navy' });
    await app.close();

    const restarted = buildApp({ home, roots: [root], appDir });
    expect(await getSettings(restarted)).toMatchObject({ checkForUpdates: false });
    await put(restarted, { theme: 'paper' });
    expect(await getSettings(restarted)).toMatchObject({ checkForUpdates: false, theme: 'paper' });
    await restarted.close();
  });

  it('a saved root wins over the server default roots', async () => {
    const other = join(tmp, 'work');
    mkdirSync(other);
    const app = buildApp({ home, roots: [root], appDir });
    await put(app, { roots: [other] });
    await app.close();

    const restarted = buildApp({ home, roots: [root], appDir });
    expect((await getSettings(restarted)).roots).toEqual([other]);
    await restarted.close();
  });

  it.each([
    ['a relative path', 'develops', 'must be an absolute path'],
    ['a missing directory', '/no/such/dir/anywhere', 'does not exist'],
    ['a file', 'FILE', 'is not a directory'],
  ])('rejects %s as a root', async (_, given, message) => {
    const file = join(tmp, 'file.txt');
    writeFileSync(file, '');
    const path = given === 'FILE' ? file : given;
    const app = buildApp({ home, roots: [root], appDir });

    const res = await put(app, { roots: [root, path] });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ field: 'roots', error: `${path} ${message}` });
    expect((await getSettings(app)).roots).toEqual([root]);
    await app.close();
  });

  it.each([
    [{ roots: [] }, 'roots'],
    [{ theme: 'neon' }, 'theme'],
    [{ fontScale: 3 }, 'fontScale'],
    [{ fontScale: 0.5 }, 'fontScale'],
    [{ scanDepth: 0 }, 'scanDepth'],
    [{ scanDepth: 2.5 }, 'scanDepth'],
    [{ checkForUpdates: 'false' }, 'checkForUpdates'],
    [{ checkForUpdates: 0 }, 'checkForUpdates'],
    [{ checkForUpdates: null }, 'checkForUpdates'],
    [{ colour: 'red' }, undefined],
  ])('rejects %j', async (payload, field) => {
    const app = buildApp({ home, roots: [root], appDir });
    const res = await put(app, payload);
    expect(res.statusCode).toBe(400);
    expect(res.json<unknown>()).toMatchObject(field === undefined ? {} : { field });
    await app.close();
  });
});

describe('repo discovery follows the settings', () => {
  it('scans the saved roots straight away, to the saved depth', async () => {
    makeRepo(join(root, 'alpha'));
    const work = join(tmp, 'work');
    makeRepo(join(work, 'one'));
    makeRepo(join(work, 'a', 'b', 'deep'));
    const app = buildApp({ home, roots: [root], appDir });
    expect(await repoPaths(app)).toEqual([join(root, 'alpha')]);

    await put(app, { roots: [work], scanDepth: 1 });
    expect(await repoPaths(app)).toEqual([join(work, 'one')]);

    await put(app, { scanDepth: 3 });
    expect(await repoPaths(app)).toEqual([join(work, 'a', 'b', 'deep'), join(work, 'one')]);

    const open = await app.inject({
      method: 'POST',
      url: '/api/repos/open',
      payload: { path: join(root, 'alpha') },
    });
    expect(open.statusCode).toBe(404);
    await app.close();
  });
});
