import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { errorCode, errorMessage } from '../shared/errors';
import { compareVersions } from '../shared/version';
import type { Db } from './db';
import type { GitHub, Release } from './github';
import { isJsonObject, parseJson } from './json';
import { getUpdatePrefs, skipVersion } from './settings';
import { readVersion } from './version';

export interface UpdateStatus {
  current: string; // the running version, bare ("1.2.0")
  latest: Release | null;
  available: boolean; // latest is newer than current and than the skipped version
  lastResult: UpdateResult | null; // how the update before this start went
}

// What the launcher reports after applying an update (bin/review-boss write_result). Version is
// bare; "" when the launcher had no valid target. Log is the update log, on failure only.
export interface UpdateResult {
  status: 'succeeded' | 'failed';
  version: string;
  log: string | null;
}

const RESULT_FILE = 'update-result.json';
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

// Exactly what the launcher writes, or null.
function narrowResult(value: unknown): UpdateResult | null {
  if (!isJsonObject(value)) return null;
  const { status, version, log } = value;
  if (typeof version !== 'string') return null;
  if (status === 'succeeded' && log === undefined && RELEASE_VERSION.test(version))
    return { status, version, log: null };
  if (
    status === 'failed' &&
    typeof log === 'string' &&
    log !== '' &&
    (version === '' || RELEASE_VERSION.test(version))
  )
    return { status, version, log };
  return null;
}

// Reads and deletes <home>/update-result.json (once, at startup). The file comes from outside the
// server: anything wrong with it is logged and ignored, never fatal.
async function readUpdateResult(home: string): Promise<UpdateResult | null> {
  const file = join(home, RESULT_FILE);
  try {
    const text = await readFile(file, 'utf8');
    await rm(file, { force: true });
    const result = narrowResult(parseJson(text));
    if (result === null) console.error(`Ignoring ${file}: not an update result`);
    return result;
  } catch (e) {
    if (errorCode(e) !== 'ENOENT') console.error(`Ignoring ${file}: ${errorMessage(e)}`);
    return null;
  }
}

const newer = (a: string, b: string) => (compareVersions(a, b) ?? 0) > 0;

// How long a successful check's answer is used before status() asks GitHub again.
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

// The update check (glossary): asks GitHub for the latest release, lazily. A failure (offline,
// gh not logged in) is logged and otherwise ignored: the last good result stays, and the next
// status() tries again. With Check for updates off it makes no call and reports nothing.
export class UpdateCheck {
  private latest: Release | null = null;
  private checkedAt: Date | null = null; // when the last successful check started
  private inFlight: Promise<void> | null = null;
  private lastResult: UpdateResult | null = null;

  constructor(
    private readonly deps: {
      github: GitHub;
      appDir: string;
      home: string;
      now: () => Date;
      db: Db;
    },
  ) {}

  // One check at a time: a caller during a check waits for that one.
  private check(): Promise<void> {
    this.inFlight ??= this.run().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async run(): Promise<void> {
    const started = this.deps.now();
    try {
      this.latest = await this.deps.github.latestRelease();
      this.checkedAt = started;
    } catch (e) {
      console.error(`Update check failed: ${errorMessage(e)}`);
    }
  }

  // The latest release, checking first when the last check is 24 hours old.
  private async latestFresh(): Promise<Release | null> {
    const { checkedAt } = this;
    if (checkedAt === null || this.deps.now().getTime() - checkedAt.getTime() >= CHECK_INTERVAL_MS)
      await this.check();
    return this.latest;
  }

  async status(): Promise<UpdateStatus> {
    const { checkForUpdates, skippedVersion } = getUpdatePrefs(this.deps.db);
    const latest = checkForUpdates ? await this.latestFresh() : null;
    const current = await readVersion(this.deps.appDir);
    const available =
      latest !== null &&
      newer(latest.version, current) &&
      (skippedVersion === null || newer(latest.version, skippedVersion));
    return { current, latest, available, lastResult: this.lastResult };
  }

  // At startup: the launcher's report of the update it just applied, kept for the process's life.
  async loadResult(): Promise<void> {
    this.lastResult = await readUpdateResult(this.deps.home);
  }

  // Starts a check in the background (at startup): nothing waits for it.
  start(): void {
    if (getUpdatePrefs(this.deps.db).checkForUpdates) void this.check();
  }

  // Skip this version: hides it, and anything older, until a newer release appears.
  skip(version: string): void {
    skipVersion(this.deps.db, version);
  }
}
