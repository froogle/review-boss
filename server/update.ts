import { errorMessage } from '../shared/errors';
import { compareVersions } from '../shared/version';
import type { GitHub, Release } from './github';
import { readVersion } from './version';

export interface UpdateStatus {
  current: string; // the running version, bare ("1.2.0")
  latest: Release | null;
  available: boolean; // latest is newer than current
}

// How long a successful check's answer is used before status() asks GitHub again.
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

// The update check (glossary): asks GitHub for the latest release, lazily. A failure (offline,
// gh not logged in) is logged and otherwise ignored: the last good result stays, and the next
// status() tries again.
export class UpdateCheck {
  private latest: Release | null = null;
  private checkedAt: Date | null = null; // when the last successful check started
  private inFlight: Promise<void> | null = null;

  constructor(private readonly deps: { github: GitHub; appDir: string; now: () => Date }) {}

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

  async status(): Promise<UpdateStatus> {
    const { checkedAt } = this;
    if (checkedAt === null || this.deps.now().getTime() - checkedAt.getTime() >= CHECK_INTERVAL_MS)
      await this.check();
    const current = await readVersion(this.deps.appDir);
    const { latest } = this;
    const available = latest !== null && (compareVersions(latest.version, current) ?? 0) > 0;
    return { current, latest, available };
  }

  // Starts a check in the background (at startup): nothing waits for it.
  start(): void {
    void this.check();
  }
}
