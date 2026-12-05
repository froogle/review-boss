# ADR 0006: Self-update via the launcher

- Status: accepted
- Date: 2026-12-04
- Ticket: #11 (spec #3; with #6, #7, #8, #9, #10)

## Context

review-boss runs from a git checkout (`git clone`, then `scripts/install.sh`), not from a package. Updating meant stopping it, running `scripts/update.sh`, and starting it again. The banner (#7) already says when a newer release exists; the user wants one click to update.

An update replaces the code that is running: it checks out a new tag, runs `npm ci` and rebuilds the UI. The server can't safely do that to itself. `npm ci` deletes `node_modules` under the running process, and a failed build would leave nothing to serve. Something outside the server has to apply the update and start the new version.

## Decision

**Release installs.** Only a **Release install** updates itself: a clean checkout with HEAD detached exactly at the tag of its own version (`v<package.json version>`). Releases are `vX.Y.Z` tags on `main` (CONTRIBUTING "Cutting a release"). A branch, a local commit or uncommitted changes mean someone is developing in the checkout, so the update is left to them: the banner keeps its notify-only form and names the first reason.

**The launcher applies updates; the server never runs `npm ci` on itself.** `bin/review-boss` (the launcher) runs the server in a loop with `REVIEW_BOSS_LAUNCHER=1`.

1. **Update & restart** posts `POST /api/update/apply`. The server refuses with 409 when agents are running, the install isn't eligible, or the version isn't the latest release. Otherwise it fetches the tags, checks the tag is there, answers 202 and only then asks for the restart.
2. The server writes the tag to `<home>/update-target`, stops as it does on SIGTERM (agents cancelled, hc terminals and folder trust cleaned up), and exits **75**.
3. The launcher reads and deletes `update-target`, runs `scripts/update.sh <tag>` (checkout, `npm ci`, build, all logged to `<home>/update.log`), writes `<home>/update-result.json` and starts the server again with `--no-open`.
4. The new server reads and deletes the result and reports it once (#10). The browser's "Updating…" overlay reloads when the server reports the new version, or when it answers again after being seen down.

Any other exit code ends the launcher with that code. Without the launcher (`npm run dev`, a server started by hand) Update & restart is never offered.

**Rollback only before the new server starts** (amended below). If `update.sh` fails after moving HEAD, the launcher checks out the previous commit, runs `npm ci` and builds again, then starts the old version and reports the failure. Once a new server has started, its migrations may have run, and migrations only go forward. Older code silently ignores newer schema (it selects the columns it knows, and skips migrations past its own list), so going back by hand with `scripts/update.sh v<older>` still works, but nothing does it automatically.

**Trust model.**

- The version comes from GitHub's latest release of froogle/review-boss, and the code from that tag, fetched over git from the checkout's `origin` (github.com/froogle/review-boss for a normal install). Tags are not signed and not verified: whoever can publish a release or a tag there can ship code to every install that updates.
- The server is unauthenticated (README "Security model"). When it is bound to every interface, anyone on the network who can reach it can trigger an update to the latest release. They can't choose the code: only the latest release's tag is accepted.
- `POST /api/update/apply` accepts JSON only. A cross-site "simple" form post can't send `application/json` without a CORS preflight, which the server doesn't answer, so a web page the user visits can't trigger an update. This must not be relaxed to accept form posts.

**Signals** (bin/review-boss header comment). Ctrl-C reaches the server directly; during an update it aborts it, rolls back if needed and restarts the server. SIGTERM to the launcher is forwarded to the server. Accepted limitations:

- A SIGTERM to the whole process group reaches the server twice, which makes it skip its cleanup.
- A SIGTERM during an update stops the launcher without restarting the server, and `update.sh` may run on.

## Alternatives considered

- **The server updates itself in place.** `npm ci` would delete the `node_modules` it is running from, and a failed build would leave a server with nothing to serve and no way back.
- **A separate updater daemon or system service.** More moving parts and per-platform setup (systemd, launchd) for a single-user tool that already has a launcher script.
- **Packages (npm, Homebrew) instead of a checkout.** A different install story, with its own release pipeline; out of scope for #3.
- **Verifying signed tags.** It needs key distribution and a policy for rotating keys; recorded as a known gap rather than half-done.

## Consequences

- Only launcher-started Release installs get one-click updates; everyone else uses `scripts/update.sh`, as before.
- The launcher's loop and rollback are a second program to keep correct, tested as a subprocess (`scripts/launcher.test.ts`). An update replaces the launcher file too, so its body runs from functions bash has already read; the new launcher takes over at the next manual start.
- A failed update is reported, with its log, by the restarted old version. An update that never comes back (the launcher killed mid-update) leaves the overlay pointing at `update.log` after 10 minutes.
- The trust model above is in SECURITY.md.

## Amendment: going back without the network

**Context.** Found while checking #12 on macOS: with the registry unreachable and an empty npm cache, the update's `npm ci` fails after it has already emptied `node_modules`. The rollback's own `npm ci` then fails the same way. The launcher stops with "going back to vX failed", and the install is left without dependencies.

**Decision.**

- `scripts/update.sh` moves `node_modules` to `.update-backup/node_modules` right after its checkout, and only if the checkout moved HEAD. The launcher goes back only in that case, so a copy is never made that it would not restore.
- On success, update.sh renames `.update-backup` to `.update-trash` and deletes it. Because of the rename first, a run stopped mid-delete never leaves half a copy to restore. A failed delete is only a warning.
- When an update fails after moving HEAD, the launcher checks out the previous commit, puts the set-aside `node_modules` back and rebuilds `web/dist` from it. None of this needs the network. If there is no copy (there was no `node_modules` to set aside), it runs `npm ci` as before.
- `web/dist` is not set aside. The update's build may already have emptied it, and the rebuild works offline from the restored dependencies.
- **Cleanup, not recovery.** A copy left by a run that didn't finish (a crash, a SIGTERM, a failed manual `scripts/update.sh`) is deleted at the start of the next update.sh run and never restored. Nothing records which commit it belongs to. The launcher does not restore anything at startup either.
- A directory holding only `node_modules` is hidden from `git status` by the `node_modules/` rule in every release's `.gitignore`. So a leftover copy doesn't block update.sh's clean-tree check or make the install ineligible.

**The contract between releases.** The launcher is read once, at manual start, while update.sh is read from the checkout at each update. So in one session the launcher can be older than update.sh. Later releases must keep these names and rules, or handle both the old and the new ones:

- the names `.update-backup/node_modules` and `.update-trash/`;
- update.sh deletes stale copies before its checkout, makes the copy after it and removes it on success;
- the launcher restores the copy only while going back from the run that made it.

Going back without the network needs a launcher from a release after v0.1.1. A launcher started from v0.1.1 or earlier still goes back with `npm ci` and needs the network. That includes later updates in the same session, because the launcher stays the one that was started. Such a launcher leaves the copy behind, and the next update deletes it.

**Accepted limitations.**

- During an update the copy takes about as much disk as `node_modules` (about 0.5 GB).
- An interrupt can leave nothing to restore at four points:
  - between `mkdir .update-backup` and the move;
  - after the success rename to `.update-trash`;
  - while the launcher restores, between deleting `node_modules` and moving the copy back;
  - before the copy is made, when update.sh fails between its checkout and the set-aside.

  The rollback then falls back to `npm ci`, or fails and points at the log. The next update cleans up.

- A failed manual `scripts/update.sh` leaves HEAD at the new tag and the previous dependencies in `.update-backup`. It does not restore them itself; that would need a trap inside its `| tee` pipeline, which loses its output on Ctrl-C. An offline retry such as `scripts/update.sh <previous tag>` deletes that copy, the only good one, before its own `npm ci` fails. A manual update therefore can't be undone offline: no worse than before, when there was no copy at all.
