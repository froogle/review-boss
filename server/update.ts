import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { errorCode, errorMessage } from '../shared/errors';
import { compareVersions } from '../shared/version';
import type { Db } from './db';
import type { Exec } from './exec';
import type { GitHub, Release } from './github';
import { isJsonObject, parseJson } from './json';
import { getUpdatePrefs, skipVersion } from './settings';
import { readVersion } from './version';

export interface UpdateStatus {
  current: string; // the running version, bare ("1.2.0")
  latest: Release | null;
  available: boolean; // latest is newer than current and than the skipped version
  canApply: boolean; // available, and this install can apply it (Update & restart)
  reason: string | null; // why the available update can't be applied here, or null
  agentsRunning: boolean; // an update waits until no agent run is queued or working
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

// The fields the launcher writes, checked; extra keys are ignored. Anything else is null.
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

// Started by bin/review-boss (REVIEW_BOSS_LAUNCHER=1): the launcher applies an update when the
// server asks it to restart. Absent: Update & restart is never offered.
export interface Launcher {
  requestRestart: (tag: string) => void;
}

// Why POST /api/update/apply won't apply (409, with the message as the reason).
export class ApplyRefused extends Error {}
// The fetch of the release tags failed (offline, auth): 502.
export class ApplyFetchFailed extends Error {}

const FETCH_TIMEOUT_MS = 60_000;
const PEEL_TO_COMMIT = '^{commit}'; // git rev-parse: the commit a tag points at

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
  private applying = false; // set by the first apply that passes; the process then exits

  constructor(
    private readonly deps: {
      github: GitHub;
      appDir: string;
      home: string;
      now: () => Date;
      db: Db;
      exec: Exec;
      launcher: Launcher | undefined;
      agentsRunning: () => boolean;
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

  private git(...args: string[]) {
    return this.deps.exec('git', args, { cwd: this.deps.appDir });
  }

  // The first reason this install can't apply an update itself, or null: a Release install
  // (HEAD detached exactly at v<current>, clean tree) started by the launcher (spec #3).
  private async ineligibility(current: string): Promise<string | null> {
    if (this.deps.launcher === undefined) return 'not started by the launcher';
    let head: string;
    try {
      head = (await this.git('rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim();
    } catch {
      return 'not a git checkout';
    }
    if (head !== 'HEAD') return `on branch ${head}, not a release`;
    const tags = (await this.git('tag', '--points-at', 'HEAD')).stdout.split('\n');
    if (!tags.includes(`v${current}`)) return `not at the v${current} release tag`;
    if ((await this.git('status', '--porcelain')).stdout.trim() !== '')
      return 'uncommitted changes';
    return null;
  }

  async status(): Promise<UpdateStatus> {
    const { checkForUpdates, skippedVersion } = getUpdatePrefs(this.deps.db);
    const latest = checkForUpdates ? await this.latestFresh() : null;
    const current = await readVersion(this.deps.appDir);
    const available =
      latest !== null &&
      newer(latest.version, current) &&
      (skippedVersion === null || newer(latest.version, skippedVersion));
    // Only an available update is worth the git calls: reason says why *it* can't be applied.
    const reason = available ? await this.ineligibility(current) : null;
    return {
      current,
      latest,
      available,
      canApply: available && reason === null,
      reason,
      agentsRunning: this.deps.agentsRunning(),
      lastResult: this.lastResult,
    };
  }

  // At startup: the launcher's report of the update it just applied, kept for the process's life.
  async loadResult(): Promise<void> {
    this.lastResult = await readUpdateResult(this.deps.home);
  }

  // Starts a check in the background (at startup): nothing waits for it.
  start(): void {
    if (getUpdatePrefs(this.deps.db).checkForUpdates) void this.check();
  }

  // Where the launcher logs the update it applies (bin/review-boss: <home>/update.log).
  updateLog(): string {
    return join(this.deps.home, 'update.log');
  }

  // Checks everything Update & restart needs, fetches the tags and confirms the release's tag is
  // there. Returns the tag to restart onto; throws ApplyRefused (409) or ApplyFetchFailed (502).
  // One apply at a time, and once one passes there is no second: the process is about to exit.
  async prepareApply(version: string): Promise<string> {
    if (this.applying) throw new ApplyRefused('an update is already in progress');
    this.applying = true;
    try {
      if (this.deps.agentsRunning()) throw new ApplyRefused('agents are running');
      const status = await this.status();
      if (status.reason !== null) throw new ApplyRefused(status.reason);
      if (!status.available || status.latest?.version !== version)
        throw new ApplyRefused(`v${version} is not the latest release`);
      const tag = `v${version}`;
      try {
        await this.deps.exec('git', ['fetch', '--quiet', '--tags', 'origin'], {
          cwd: this.deps.appDir,
          timeoutMs: FETCH_TIMEOUT_MS,
        });
      } catch (e) {
        throw new ApplyFetchFailed(`Could not fetch the release tags: ${errorMessage(e)}`);
      }
      try {
        await this.git('rev-parse', '--verify', '--quiet', `refs/tags/${tag}${PEEL_TO_COMMIT}`);
      } catch {
        throw new ApplyRefused(`no tag ${tag} in the checkout`);
      }
      return tag;
    } catch (e) {
      this.applying = false;
      throw e;
    }
  }

  // Skip this version: hides it, and anything older, until a newer release appears.
  skip(version: string): void {
    skipVersion(this.deps.db, version);
  }
}
