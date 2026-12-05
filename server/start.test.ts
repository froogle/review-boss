import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { startServer } from './start';
import { testAppDir } from './testing/fixtures';

let tmp: string;
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('startServer', () => {
  it('listens on the given host and serves the built UI alongside the API', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'review-boss-test-'));
    const webDir = join(tmp, 'dist');
    mkdirSync(webDir);
    writeFileSync(join(webDir, 'index.html'), '<title>review-boss</title>');

    const { app, port } = await startServer({
      appDir: testAppDir,
      home: join(tmp, 'home'),
      roots: [],
      webDir,
      host: '127.0.0.1',
      port: 0,
    });

    const address = app.server.address();
    expect(typeof address === 'object' && address?.address).toBe('127.0.0.1');
    const url = `http://127.0.0.1:${port}/`;
    expect(await (await fetch(url)).text()).toContain('<title>review-boss</title>');
    expect(await (await fetch(url + 'api/repos')).json()).toEqual([]);
    await app.close();
  });

  it('binds every interface with host 0.0.0.0', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'review-boss-test-'));
    const { app, port } = await startServer({
      appDir: testAppDir,
      home: join(tmp, 'home'),
      roots: [],
      webDir: tmp,
      host: '0.0.0.0',
      port: 0,
    });

    const address = app.server.address();
    expect(typeof address === 'object' && address?.address).toBe('0.0.0.0');
    expect(await (await fetch(`http://127.0.0.1:${port}/api/repos`)).json()).toEqual([]);
    await app.close();
  });
});
